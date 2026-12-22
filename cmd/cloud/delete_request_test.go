package main

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/hkdf"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

var (
	delCreated   = time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	delRequested = time.Date(2026, 12, 22, 9, 30, 0, 0, time.UTC)
	delDue       = cloudstore.DeleteRequestDue(delRequested)
)

// captureOutput runs f and returns what it printed to stdout and stderr.
func captureOutput(t *testing.T, f func() int) (int, string) {
	t.Helper()
	file, err := os.Create(filepath.Join(t.TempDir(), "out"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	stdout, stderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = file, file
	defer func() { os.Stdout, os.Stderr = stdout, stderr }()
	code := f()
	out, err := os.ReadFile(file.Name())
	if err != nil {
		t.Fatal(err)
	}
	return code, string(out)
}

func runDeleteRequest(t *testing.T, r *cloudstore.Repo, cfg config, now time.Time, args ...string) (int, string) {
	t.Helper()
	return captureOutput(t, func() int { return adminDeleteRequest(context.Background(), r, cfg, args, now) })
}

func deleteDue(t *testing.T, r *cloudstore.Repo, now time.Time) string {
	t.Helper()
	_, out := captureOutput(t, func() int { return adminDeleteDue(context.Background(), r, now) })
	return out
}

func mustHave(t *testing.T, out string, wants ...string) {
	t.Helper()
	for _, want := range wants {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in:\n%s", want, out)
		}
	}
}

func addPasskey(t *testing.T, r *cloudstore.Repo, id, account string, created time.Time) {
	t.Helper()
	if err := r.AddCredential(context.Background(), cloudstore.Credential{ID: []byte(id), AccountID: account, PublicKey: []byte("pk"), CreatedAt: created}); err != nil {
		t.Fatal(err)
	}
}

func signIn(t *testing.T, r *cloudstore.Repo, id string, at time.Time) {
	t.Helper()
	if err := r.TouchCredential(context.Background(), []byte(id), 1, at); err != nil {
		t.Fatal(err)
	}
}

func TestDeleteRequest_DateIsSetOnceAndCancelClearsIt(t *testing.T) {
	r := newGraphStore(t)
	mkAccount(t, r, "a1", "acme", true, delCreated, "")
	addPasskey(t, r, "k1", "a1", delCreated)

	if out := deleteDue(t, r, delRequested); out != "no delete requests\n" {
		t.Errorf("empty delete-due = %q", out)
	}
	line := "delete requested " + delRequested.Format(time.RFC3339) + ", due " + delDue.Format(time.RFC3339) + ", signed in since: no"
	code, out := runDeleteRequest(t, r, config{}, delRequested, "acme")
	if code != 0 || strings.Contains(out, "already requested") {
		t.Errorf("first run: code %d, %s", code, out)
	}
	mustHave(t, out, line, "no Telegram linked", "date for the mail reply: "+writtenDate(delDue))

	// A later run keeps the first date: the window never restarts.
	later := delRequested.Add(100 * 24 * time.Hour)
	_, out = runDeleteRequest(t, r, config{}, later, "acme")
	mustHave(t, out, "already requested, dates unchanged", line)

	_, out = runDeleteRequest(t, r, config{}, delDue, "acme")
	mustHave(t, out, "warning not sent: the window is over")

	for _, args := range [][]string{{}, {"acme", "--cancel"}, {"--cancel"}, {"--cancle", "acme"}, {"--cancel", "acme", "x"}, {""}} {
		if code, out := runDeleteRequest(t, r, config{}, later, args...); code != 1 || !strings.Contains(out, deleteRequestUsage) {
			t.Errorf("args %q: code %d, %s", args, code, out)
		}
	}

	code, out = runDeleteRequest(t, r, config{}, later, "--cancel", "acme")
	if code != 0 || !strings.Contains(out, "cancelled the delete request for acme") {
		t.Errorf("cancel: code %d, %s", code, out)
	}
	if out := deleteDue(t, r, delDue); out != "no delete requests\n" {
		t.Errorf("after cancel: %s", out)
	}
	_, out = runDeleteRequest(t, r, config{}, later, "--cancel", "acme")
	mustHave(t, out, "no delete request for acme")

	// After a cancel a new request starts its own window.
	_, out = runDeleteRequest(t, r, config{}, later, "acme")
	mustHave(t, out, "delete requested "+later.Format(time.RFC3339))

	// Unknown address: the same error as the other commands, and the same date
	// for the reply as for a known one.
	code, out = runDeleteRequest(t, r, config{}, delRequested, "nobody")
	if code != 1 {
		t.Errorf("unknown subdomain: code %d", code)
	}
	mustHave(t, out, "no such subdomain: nobody", "NOTHING WAS RECORDED. Check the spelling", "date for the mail reply: "+writtenDate(delDue))
	if code, out := runDeleteRequest(t, r, config{}, delRequested, "--cancel", "nobody"); code != 1 || !strings.Contains(out, "no such subdomain: nobody") {
		t.Errorf("cancel unknown: code %d, %s", code, out)
	}
}

// The operator replies with the printed date and then deletes the mail, so a date
// without a stored request is allowed only for an address with no account.
func TestDeleteRequest_NoReplyDateUnlessHandled(t *testing.T) {
	cfg := config{baseDomain: "example.invalid"}
	for _, in := range []string{"sub-1", "Sub-1", " sub-1 ", "sub-1.example.invalid", "SUB-1.Example.Invalid", "https://sub-1.example.invalid", "https://sub-1.example.invalid/unlock?x=1#y", "http://sub-1.example.invalid:8443/"} {
		r := newGraphStore(t)
		mkAccount(t, r, "a1", "sub-1", true, delCreated, "")
		code, out := runDeleteRequest(t, r, cfg, delRequested, in)
		if code != 0 {
			t.Errorf("%q: code %d", in, code)
		}
		mustHave(t, out, "date for the mail reply: ", "delete requested ")
		mustHave(t, deleteDue(t, r, delRequested), "sub-1")
		_, out = runDeleteRequest(t, r, cfg, delRequested, "--cancel", in)
		mustHave(t, out, "cancelled the delete request for sub-1")
	}

	r := newGraphStore(t)
	mkAccount(t, r, "a1", "sub-1", true, delCreated, "")
	for _, in := range []string{" ", "sub_1", "sub 1", "sub-1.", "sub-1/", "https://sub-1", "sub-1.example.com", "sub-1.example.invalid.example.com", "sub-1example.invalid", "x.sub-1.example.invalid", "example.invalid", "https://example.invalid/sub-1", "me@sub-1.example.invalid", "mailto:me@sub-1.example.invalid", "ftp://sub-1.example.invalid"} {
		code, out := runDeleteRequest(t, r, cfg, delRequested, in)
		if code != 1 || strings.Contains(out, "mail reply") {
			t.Errorf("%q: code %d, %s", in, code, out)
		}
		mustHave(t, out, "not an account address on example.invalid", "Nothing was changed")
	}

	broken, cancel := context.WithCancel(t.Context())
	cancel()
	code, out := captureOutput(t, func() int { return adminDeleteRequest(broken, r, cfg, []string{"sub-1"}, delRequested) })
	if code != 1 || strings.Contains(out, "mail reply") {
		t.Errorf("database error: code %d, %s", code, out)
	}
	mustHave(t, out, "The request is NOT recorded: run the command again before you reply")
	if out := deleteDue(t, r, delRequested); out != "no delete requests\n" {
		t.Errorf("recorded something: %s", out)
	}
}

// One row per fact delete-due rests on. Nothing but a clear "no" and a finished
// window may read as due.
func TestDeleteDue_SignInAndDueDate(t *testing.T) {
	zero := time.Unix(0, 0)
	before, after := delRequested.Add(-time.Second), delRequested.Add(time.Second)
	for _, tc := range []struct {
		name      string
		unclaimed bool
		requested time.Time
		now       time.Time
		setup     func(t *testing.T, r *cloudstore.Repo)
		signedIn  string
		due       bool
	}{
		{name: "never signed in", signedIn: "no", due: true},
		{name: "last second of the window", now: delDue.Add(-time.Second), signedIn: "no"},
		{name: "signed in just before", setup: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", before) }, signedIn: "no", due: true},
		{name: "signed in the same second", setup: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", delRequested) }, signedIn: "yes"},
		{name: "signed in after", setup: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", after) }, signedIn: "yes"},
		{name: "passkey created the same second", setup: func(t *testing.T, r *cloudstore.Repo) { addPasskey(t, r, "k2", "a1", delRequested) }, signedIn: "yes"},
		{name: "passkey created after", setup: func(t *testing.T, r *cloudstore.Repo) { addPasskey(t, r, "k2", "a1", after) }, signedIn: "yes"},
		{name: "zero sign-in date", setup: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", zero) }, signedIn: "unclear (a passkey has no valid last sign-in date)"},
		{name: "zero creation date", setup: func(t *testing.T, r *cloudstore.Repo) { addPasskey(t, r, "k2", "a1", zero) }, signedIn: "unclear (a passkey has no creation date)"},
		{name: "zero date, but another passkey signed in", setup: func(t *testing.T, r *cloudstore.Repo) {
			addPasskey(t, r, "k2", "a1", zero)
			signIn(t, r, "k1", after)
		}, signedIn: "yes"},
		// "no" only because a removal cancels: TestDeleteRequest_RemovedPasskey.
		{name: "claimed, no passkey left", setup: func(t *testing.T, r *cloudstore.Repo) { removeLastPasskey(t, r, "k1") }, signedIn: "no", due: true},
		{name: "invite never claimed", unclaimed: true, signedIn: "no", due: true},
		{name: "clock behind the request", now: before, signedIn: "unclear (this server's clock is behind the request date)"},
		{name: "zero request date", requested: zero, signedIn: "unclear (the request date is not a real date)"},
		{name: "request before the account", requested: delCreated.Add(-time.Hour), signedIn: "unclear (the request date is before the account was created)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newGraphStore(t)
			mkAccount(t, r, "a1", "acme", !tc.unclaimed, delCreated, "")
			if !tc.unclaimed {
				addPasskey(t, r, "k1", "a1", delCreated)
			}
			if tc.setup != nil {
				tc.setup(t, r)
			}
			requested, now := tc.requested, tc.now
			if requested.IsZero() {
				requested = delRequested
			}
			if now.IsZero() {
				now = delDue
			}
			if _, err := r.SetDeleteRequest(t.Context(), "acme", requested); err != nil {
				t.Fatal(err)
			}
			out := deleteDue(t, r, now)
			_, row, _ := strings.Cut(out, "\n")
			due := "no"
			if tc.due {
				due = "yes"
			}
			if strings.Contains(out, "cloud admin delete --requested <subdomain>") != tc.due {
				t.Errorf("want the delete command only when one is due:\n%s", out)
			}
			if f := strings.Fields(row); len(f) < 5 || f[0] != "acme" || f[3] != due || !strings.HasPrefix(strings.Join(f[4:], " "), tc.signedIn) {
				t.Errorf("want due %s, signed in %q, got:\n%s", due, tc.signedIn, out)
			}
			for _, id := range []string{"a1", "k1"} {
				if strings.Contains(out, id) {
					t.Errorf("prints an id %q:\n%s", id, out)
				}
			}
		})
	}
}

func removePasskey(t *testing.T, r *cloudstore.Repo, id string) {
	t.Helper()
	if err := r.DeleteCredentialWithEnvelope(t.Context(), "a1", []byte(id)); err != nil {
		t.Fatal(err)
	}
}

// removeLastPasskey sets up recovery first: without it the last one can't go.
func removeLastPasskey(t *testing.T, r *cloudstore.Repo, id string) {
	t.Helper()
	if err := r.SetRecoveryMaterial(t.Context(), "a1", cloudstore.Envelope{Nonce: []byte("n"), CT: []byte("c")}, []byte("v")); err != nil {
		t.Fatal(err)
	}
	removePasskey(t, r, id)
}

// Removing a passkey takes its sign-in dates along, so removing one that signed
// in since the request cancels the request. Nothing else about a removal does.
func TestDeleteRequest_RemovedPasskey(t *testing.T) {
	before, after := delRequested.Add(-time.Second), delRequested.Add(time.Second)
	for _, tc := range []struct {
		name      string
		created   time.Time
		signedIn  time.Time // zero = never
		cancelled bool
	}{
		{"signed in after", delCreated, after, true},
		{"signed in the same second", delCreated, delRequested, true},
		{"created after", after, time.Time{}, true},
		{"last used before", delCreated, before, false},
		{"never used", delCreated, time.Time{}, false},
		{"zero dates", time.Unix(0, 0), time.Unix(0, 0), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newGraphStore(t)
			mkAccount(t, r, "a1", "acme", true, delCreated, "")
			mkAccount(t, r, "a2", "other", true, delCreated, "")
			addPasskey(t, r, "kB", "a1", delCreated)
			for _, sub := range []string{"acme", "other"} {
				if _, err := r.SetDeleteRequest(t.Context(), sub, delRequested); err != nil {
					t.Fatal(err)
				}
			}
			addPasskey(t, r, "kA", "a1", tc.created)
			if !tc.signedIn.IsZero() {
				signIn(t, r, "kA", tc.signedIn)
			}
			removePasskey(t, r, "kA")
			out := deleteDue(t, r, delDue)
			if got := !strings.Contains(out, "acme"); got != tc.cancelled {
				t.Errorf("cancelled = %v, want %v:\n%s", got, tc.cancelled, out)
			}
			mustHave(t, out, "other")
		})
	}

	t.Run("a refused removal keeps the date", func(t *testing.T) {
		r := newGraphStore(t)
		mkAccount(t, r, "a1", "acme", true, delCreated, "")
		addPasskey(t, r, "kA", "a1", delCreated)
		if _, err := r.SetDeleteRequest(t.Context(), "acme", delRequested); err != nil {
			t.Fatal(err)
		}
		signIn(t, r, "kA", after)
		if err := r.DeleteCredentialWithEnvelope(t.Context(), "a1", []byte("kA")); !errors.Is(err, cloudstore.ErrLastCredential) {
			t.Fatalf("err = %v, want ErrLastCredential", err)
		}
		mustHave(t, deleteDue(t, r, delDue), "acme", "yes")
	})
}

// The owner removes the passkey that signed in while the operator lists: the
// list shows "yes" or no request, never the request without its proof.
func TestDeleteDue_RemovalWhileReading(t *testing.T) {
	r := newGraphStore(t)
	mkAccount(t, r, "a1", "acme", true, delCreated, "")
	addPasskey(t, r, "kB", "a1", delCreated)
	for i := range 300 {
		addPasskey(t, r, "kA", "a1", delCreated)
		if _, err := r.SetDeleteRequest(t.Context(), "acme", delRequested); err != nil {
			t.Fatal(err)
		}
		signIn(t, r, "kA", delRequested)
		removed := make(chan error, 1)
		go func() { removed <- r.DeleteCredentialWithEnvelope(context.Background(), "a1", []byte("kA")) }()
		reqs, err := r.DeleteRequests(t.Context(), delDue)
		if err != nil {
			t.Fatal(err)
		}
		if err := <-removed; err != nil {
			t.Fatal(err)
		}
		if len(reqs) > 0 && reqs[0].SignedIn != cloudstore.SignedInYes {
			t.Fatalf("round %d: signed in since: %s, due %v", i, reqs[0].SignedIn, reqs[0].Due)
		}
	}
}

func TestInspect_DeleteRequestLine(t *testing.T) {
	r := newGraphStore(t)
	now := time.Now().UTC()
	mkAccount(t, r, "a1", "acme", true, now.Add(-time.Hour), "")
	addPasskey(t, r, "k1", "a1", now.Add(-time.Hour))
	inspect := func() string {
		_, out := captureOutput(t, func() int { return adminInspect(context.Background(), r, "acme") })
		return out
	}
	if out := inspect(); strings.Contains(out, "delete requested") || !strings.Contains(out, "  claimed: true\n\ndevices:") {
		t.Errorf("no request set:\n%s", out)
	}
	requested := now.Add(-time.Minute).Truncate(time.Second)
	if _, err := r.SetDeleteRequest(t.Context(), "acme", requested); err != nil {
		t.Fatal(err)
	}
	line := "delete requested " + requested.Format(time.RFC3339) + ", due " + cloudstore.DeleteRequestDue(requested).Format(time.RFC3339) + ", signed in since: "
	mustHave(t, inspect(), line+"no\n")
	signIn(t, r, "k1", now)
	mustHave(t, inspect(), line+"yes\n")
}

// sealToken mirrors sealTGToken (internal/cloudserver/tg_token.go:34): AES-GCM
// under HKDF-SHA256(SESSION_SECRET, info "mt/tg-token/v1"), nonce stored beside.
func sealToken(t *testing.T, secret, token string) (ct, nonce []byte) {
	t.Helper()
	key := make([]byte, 32)
	if _, err := io.ReadFull(hkdf.New(sha256.New, []byte(secret), nil, []byte("mt/tg-token/v1")), key); err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	nonce = make([]byte, gcm.NonceSize())
	return gcm.Seal(nil, nonce, []byte(token), nil), nonce
}

func TestDeleteRequest_TelegramWarning(t *testing.T) {
	const secret, token, chat = "test-session-secret", "555:CHILD", int64(424242)
	t.Setenv("PRIVACY_NAME", "Acme Health")
	type call struct {
		path string
		body map[string]any
	}
	var calls []call
	fails := false
	// Fake of the Bot API's sendMessage (core.telegram.org/bots/api#sendmessage):
	// POST /bot<token>/sendMessage with chat_id and text; success is the sent
	// Message in {ok, result}, a user who blocked the bot is HTTP 403 with
	// {ok:false, error_code, description}.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		c := call{path: req.URL.Path}
		if err := json.NewDecoder(req.Body).Decode(&c.body); err != nil {
			t.Errorf("sendMessage body: %v", err)
		}
		calls = append(calls, c)
		w.Header().Set("Content-Type", "application/json")
		if fails {
			w.WriteHeader(http.StatusForbidden)
			io.WriteString(w, `{"ok":false,"error_code":403,"description":"Forbidden: bot was blocked by the user"}`)
			return
		}
		io.WriteString(w, `{"ok":true,"result":{"message_id":1001}}`)
	}))
	defer srv.Close()
	cfg := config{sessionSecret: secret, tgAPIBaseURL: srv.URL}

	r := newGraphStore(t)
	mkAccount(t, r, "a1", "acme", true, delCreated, "")
	addPasskey(t, r, "k1", "a1", delCreated)
	ct, nonce := sealToken(t, secret, token)
	if err := r.UpsertBot(t.Context(), cloudstore.TGBot{AccountID: "a1", BotID: 555, BotUsername: "acme_test_bot", TokenCT: ct, TokenNonce: nonce, Kind: "byo", WebhookSecret: "hook", CreatedAt: delCreated}); err != nil {
		t.Fatal(err)
	}

	// A bot nobody pressed /start in has no chat.
	_, out := runDeleteRequest(t, r, cfg, delRequested, "acme")
	mustHave(t, out, "no Telegram linked")
	if len(calls) != 0 {
		t.Fatalf("sent without a linked chat: %+v", calls)
	}

	if err := r.LinkChat(t.Context(), "a1", "hook", chat, delCreated); err != nil {
		t.Fatal(err)
	}
	fails = true
	code, out := runDeleteRequest(t, r, cfg, delRequested, "acme")
	if code != 1 || strings.Contains(out, token) {
		t.Errorf("failed send: code %d, %s", code, out)
	}
	mustHave(t, out, "Telegram send failed")
	mustHave(t, deleteDue(t, r, delRequested), "acme", delRequested.Format(time.RFC3339))

	fails, calls = false, nil
	code, out = runDeleteRequest(t, r, cfg, delRequested, "acme")
	if code != 0 || len(calls) != 1 {
		t.Fatalf("code %d, %d messages, want one\n%s", code, len(calls), out)
	}
	mustHave(t, out, "warning sent")
	want := "Someone asked us to delete your Acme Health account. If it was you, do nothing: the account and its data are deleted on or after " +
		delDue.Format("2 January 2006") + " (UTC).\n\nIf it wasn't you, sign in with your passkey before that date and the request is cancelled. Opening the app where you're already signed in doesn't count. " +
		"To be sure, open Settings → Devices & connectors → Add a device in the app and tap \"Unlock with passkey\". When a code appears, you're done: go back without using it, and never send it to anyone. No device is added."
	if got := calls[0]; got.path != "/bot"+token+"/sendMessage" || got.body["chat_id"] != float64(chat) || got.body["text"] != want {
		t.Errorf("sent %+v\nwant text %q", got, want)
	}
	for _, id := range []string{"424242", "acme_test_bot", "555"} {
		if strings.Contains(out+deleteDue(t, r, delDue), id) {
			t.Errorf("prints the Telegram id %q:\n%s", id, out)
		}
	}

	// Unclear, whatever the reason: the account must not be deleted, so the
	// warning would be wrong.
	calls = nil
	code, out = runDeleteRequest(t, r, cfg, delRequested.Add(-time.Hour), "acme")
	if code != 1 {
		t.Errorf("clock behind: code %d", code)
	}
	mustHave(t, out, "warning not sent: this server's clock is behind the request date")
	signIn(t, r, "k1", time.Unix(0, 0))
	code, out = runDeleteRequest(t, r, cfg, delRequested, "acme")
	if code != 1 {
		t.Errorf("zero sign-in date: code %d", code)
	}
	mustHave(t, out, "warning not sent: a passkey has no valid last sign-in date")
	signIn(t, r, "k1", delCreated)
	addPasskey(t, r, "k0", "a1", time.Unix(0, 0))
	_, out = runDeleteRequest(t, r, cfg, delRequested, "acme")
	mustHave(t, out, "warning not sent: a passkey has no creation date")
	if len(calls) != 0 {
		t.Errorf("warned while unclear: %+v", calls)
	}

	// A sign-in already cancelled the request, so the warning would be wrong.
	signIn(t, r, "k1", delRequested.Add(time.Hour))
	_, out = runDeleteRequest(t, r, cfg, delRequested.Add(2*time.Hour), "acme")
	mustHave(t, out, "warning not sent: someone signed in")
	if len(calls) != 0 {
		t.Errorf("warned after a sign-in: %+v", calls)
	}

	// Cancelled and started again, for example after a rollback: the chat gets a
	// new warning with the new date.
	removePasskey(t, r, "k0") // its zero creation date would keep it unclear
	restarted := delRequested.Add(30 * 24 * time.Hour)
	runDeleteRequest(t, r, cfg, restarted, "--cancel", "acme")
	_, out = runDeleteRequest(t, r, cfg, restarted, "acme")
	mustHave(t, out, "warning sent")
	if want := deleteWarning("Acme Health", cloudstore.DeleteRequestDue(restarted)); len(calls) != 1 || calls[0].body["text"] != want {
		t.Errorf("after a restart sent %+v\nwant one, text %q", calls, want)
	}
}

// The column is named only in the store file. That file's functions are called
// only from the CLI, except the one that cancels when a passkey is removed; and
// no other code removes a passkey (repo.go's account delete builds its statement
// from a table list, and the date goes with the account).
func TestDeleteRequest_OnlyTheCLITouchesTheDate(t *testing.T) {
	const storeFile = "internal/cloudstore/delete_request.go"
	allowed := map[string][]string{
		"delete_requested_unix":    {storeFile},
		"SetDeleteRequest":         {storeFile, "cmd/cloud/delete_request.go"},
		"ClearDeleteRequest":       {storeFile, "cmd/cloud/delete_request.go"},
		"DeleteRequests(":          {storeFile, "cmd/cloud/delete_request.go"},
		"DeleteRequestBySubdomain": {storeFile, "cmd/cloud/delete_request.go", "cmd/cloud/admin.go"},

		"DeleteAccountUnlessRequested":    {storeFile, "cmd/cloud/admin.go"},
		"cancelDeleteRequestSignedInWith": {storeFile, "internal/cloudstore/repo.go"},
		"DELETE FROM credentials":         {"internal/cloudstore/repo.go"},
	}
	repoSrc, err := os.ReadFile(filepath.Join("..", "..", "internal", "cloudstore", "repo.go"))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"cancelDeleteRequestSignedInWith(", "DELETE FROM credentials"} {
		if n := strings.Count(string(repoSrc), name); n != 1 {
			t.Errorf("repo.go has %q %d times, want once: every passkey removal must cancel first", name, n)
		}
	}
	root := filepath.Join("..", "..")
	seen := map[string]bool{}
	for _, dir := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return err
			}
			src, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			rel, err := filepath.Rel(root, path)
			if err != nil {
				return err
			}
			for name, files := range allowed {
				if !strings.Contains(string(src), name) {
					continue
				}
				seen[name] = true
				ok := false
				for _, f := range files {
					ok = ok || f == filepath.ToSlash(rel)
				}
				if !ok {
					t.Errorf("%s uses %s: only the operator's CLI may touch the request date", rel, name)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	for name := range allowed {
		if !seen[name] {
			t.Errorf("%s not found: renamed? update this test", name)
		}
	}
}

// readerFunc is the operator's terminal: Read runs while the prompt is open.
type readerFunc func(p []byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

func TestDelete_HoldsToTheOpenRequest(t *testing.T) {
	after := delRequested.Add(time.Hour)
	const wayOut = "To delete anyway: cloud admin delete-request --cancel acme, then cloud admin delete acme"
	for _, tc := range []struct {
		name      string
		requested bool // delete --requested
		noRequest bool
		now       time.Time
		before    func(t *testing.T, r *cloudstore.Repo)
		prompt    func(t *testing.T, r *cloudstore.Repo) // while the prompt is open
		refused   []string                               // nil: deleted
	}{
		{name: "due", now: delDue},
		{name: "no request", noRequest: true, now: delRequested},
		{name: "not due", now: delDue.Add(-time.Second), refused: []string{"it is not due yet", wayOut}},
		{name: "signed in since", now: delDue, before: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", after) },
			refused: []string{"signed in since: yes", "someone signed in since the request", wayOut}},
		{name: "unclear", now: delDue, before: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", time.Unix(0, 0)) },
			refused: []string{"it is unclear whether someone signed in since the request: a passkey has no valid last sign-in date", wayOut}},
		{name: "sign-in during the prompt", now: delDue, prompt: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", delDue) },
			refused: []string{"signed in since: no", "someone signed in since the request", wayOut}},
		{name: "sign-in and device removal during the prompt", now: delDue, prompt: func(t *testing.T, r *cloudstore.Repo) {
			signIn(t, r, "k1", delDue)
			removeLastPasskey(t, r, "k1")
		}, refused: []string{"was cancelled while you confirmed"}},
		{name: "request during the prompt", noRequest: true, now: delRequested, prompt: func(t *testing.T, r *cloudstore.Repo) {
			if _, err := r.SetDeleteRequest(t.Context(), "acme", delRequested.Add(time.Second)); err != nil {
				t.Fatal(err)
			}
		}, refused: []string{"it is not due yet", wayOut}},

		{name: "requested, due", requested: true, now: delDue},
		{name: "requested, no request", requested: true, noRequest: true, now: delDue, refused: []string{"no open delete request for acme", "refused, nothing deleted"}},
		{name: "requested, not due", requested: true, now: delDue.Add(-time.Second), refused: []string{"it is not due yet"}},
		{name: "requested, signed in since", requested: true, now: delDue, before: func(t *testing.T, r *cloudstore.Repo) { signIn(t, r, "k1", after) },
			refused: []string{"someone signed in since the request"}},
		{name: "requested, sign-in and device removal during the prompt", requested: true, now: delDue, prompt: func(t *testing.T, r *cloudstore.Repo) {
			signIn(t, r, "k1", delDue)
			removeLastPasskey(t, r, "k1")
		}, refused: []string{"was cancelled while you confirmed"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newGraphStore(t)
			mkAccount(t, r, "a1", "acme", true, delCreated, "")
			addPasskey(t, r, "k1", "a1", delCreated)
			if !tc.noRequest {
				if _, err := r.SetDeleteRequest(t.Context(), "acme", delRequested); err != nil {
					t.Fatal(err)
				}
			}
			if tc.before != nil {
				tc.before(t, r)
			}
			prompted, clock := false, tc.now
			stdin := readerFunc(func(p []byte) (int, error) {
				prompted, clock = true, clock.Add(time.Second)
				if tc.prompt != nil {
					tc.prompt(t, r)
				}
				return copy(p, "acme\n"), nil
			})
			args := []string{"acme"}
			if tc.requested {
				args = []string{"--requested", "acme"}
			}
			code, out := captureOutput(t, func() int {
				return adminDelete(context.Background(), r, args, stdin, func() time.Time { return clock })
			})
			mustHave(t, out, tc.refused...)
			above := "delete requested "
			if tc.noRequest {
				above = "no open delete request for acme\n"
			}
			if !strings.HasPrefix(out, above) {
				t.Errorf("want %q above the prompt:\n%s", above, out)
			}
			if tc.requested && strings.Contains(out, "To delete anyway") {
				t.Errorf("--requested prints a way round the request:\n%s", out)
			}
			_, err := r.AccountBySubdomain(t.Context(), "acme")
			if tc.refused == nil {
				if code != 0 || !errors.Is(err, sql.ErrNoRows) {
					t.Errorf("code %d, account lookup %v, want it deleted\n%s", code, err, out)
				}
				return
			}
			if code != 1 || err != nil || prompted != (tc.prompt != nil) {
				t.Errorf("code %d, account lookup %v, prompted %v\n%s", code, err, prompted, out)
			}
		})
	}
}

// The operator works from a list that is no longer true: the owner signed in with
// A, then removed A from B, which cleared the request.
func TestDelete_RequestedFromAStaleList(t *testing.T) {
	r := newGraphStore(t)
	mkAccount(t, r, "a1", "acme", true, delCreated, "")
	addPasskey(t, r, "kA", "a1", delCreated)
	addPasskey(t, r, "kB", "a1", delCreated)
	if _, err := r.SetDeleteRequest(t.Context(), "acme", delRequested); err != nil {
		t.Fatal(err)
	}
	mustHave(t, deleteDue(t, r, delDue), "yes", "cloud admin delete --requested <subdomain>")
	signIn(t, r, "kA", delDue.Add(time.Minute))
	removePasskey(t, r, "kA")

	run := func(args ...string) (int, string) {
		return captureOutput(t, func() int {
			return adminDelete(context.Background(), r, args, strings.NewReader("acme\n"), func() time.Time { return delDue.Add(time.Hour) })
		})
	}
	code, out := run("--requested", "acme")
	if code != 1 || strings.Contains(out, "Type the subdomain") {
		t.Errorf("code %d, %s", code, out)
	}
	mustHave(t, out, "no open delete request for acme", "refused, nothing deleted: the account stays", "the owner has signed in since")

	// Plain delete says so too, above its prompt.
	_, out = captureOutput(t, func() int {
		return adminDelete(context.Background(), r, []string{"acme"}, strings.NewReader("\n"), func() time.Time { return delDue })
	})
	mustHave(t, out, "no open delete request for acme\nThis permanently deletes", "aborted")

	// A misplaced or misspelled flag must not fall back to a plain delete.
	for _, args := range [][]string{{}, {"acme", "--requested"}, {"--requested"}, {"--request", "acme"}, {"--requested", "acme", "x"}} {
		code, out := run(args...)
		if code != 1 {
			t.Errorf("args %q: code %d", args, code)
		}
		mustHave(t, out, "usage: cloud admin delete [--requested] <subdomain>")
	}
	if _, err := r.AccountBySubdomain(t.Context(), "acme"); err != nil {
		t.Errorf("account lookup: %v, want it intact", err)
	}
}

func TestDeleteRequest_GoesWithTheAccount(t *testing.T) {
	r := newGraphStore(t)
	mkAccount(t, r, "a1", "acme", true, delCreated, "")
	if _, err := r.SetDeleteRequest(t.Context(), "acme", delRequested); err != nil {
		t.Fatal(err)
	}
	if err := r.DeleteAccount(t.Context(), "acme"); err != nil {
		t.Fatal(err)
	}
	mkAccount(t, r, "a2", "acme", true, delCreated, "")
	if _, err := r.DeleteRequestBySubdomain(t.Context(), "acme", delDue); !errors.Is(err, sql.ErrNoRows) {
		t.Errorf("a new account at the address inherits the request: %v", err)
	}
}
