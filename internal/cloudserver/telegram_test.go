package cloudserver

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/tgclient"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// fakeTG is an httptest stand-in for api.telegram.org for the provisioning
// state-machine test: it scripts the {ok,result} envelope per Bot API method
// and defaults unknown methods to a bare success (setWebhook et al).
func fakeTG(t *testing.T, responses map[string]string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")
		method := parts[len(parts)-1]
		// Mirror the real API: getManagedBotToken rejects a call that omits a
		// non-zero user_id ("400: invalid user_id specified"). user_id is the
		// managed bot's own id (bots are users); guards that we send it.
		if method == "getManagedBotToken" {
			var req struct {
				UserID int64 `json:"user_id"`
			}
			body, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(body, &req)
			if req.UserID == 0 {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: invalid user_id specified"}`)
				return
			}
		}
		env, ok := responses[method]
		if !ok {
			env = `{"ok":true,"result":{}}`
		}
		w.Header().Set("Content-Type", "application/json")
		// The real API pairs an ok:false envelope with a matching HTTP status,
		// and tgclient.IsClientError classifies on that status — so a fake that
		// always answered 200 could never exercise the permanent-vs-transient
		// split. Mirror error_code onto the status line.
		var probe struct {
			OK        bool `json:"ok"`
			ErrorCode int  `json:"error_code"`
		}
		_ = json.Unmarshal([]byte(env), &probe)
		if !probe.OK && probe.ErrorCode != 0 {
			w.WriteHeader(probe.ErrorCode)
		}
		io.WriteString(w, env)
	}))
	t.Cleanup(srv.Close)
	return srv
}

const tgTestSecret = "test-session-secret-at-least-32-bytes-long"

// countingGetMe serves getMe: the first failUntil calls answer 502 (the startup
// race where the local Bot API proxy hasn't bound its port yet), then success.
// Returns the server and a pointer to the live hit counter.
func countingGetMe(t *testing.T, failUntil int64) (*httptest.Server, *int64) {
	t.Helper()
	var hits int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := atomic.AddInt64(&hits, 1)
		if strings.HasSuffix(r.URL.Path, "/getMe") && n <= failUntil {
			w.WriteHeader(http.StatusBadGateway)
			io.WriteString(w, `{"ok":false,"error_code":502,"description":"Bad Gateway"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"ok":true,"result":{"id":7,"is_bot":true,"username":"mt_manager_bot"}}`)
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

// TestBootstrapGetMeRetry proves the getMe retry rides out a proxy that isn't up
// yet (bd med-eas.42): failing twice then succeeding still resolves the username,
// while a URL that never answers gives up after the budget instead of hanging.
func TestBootstrapGetMeRetry(t *testing.T) {
	t.Run("succeeds after transient failures", func(t *testing.T) {
		srv, hits := countingGetMe(t, 2)
		tgAPI := NewTelegramAPI(nil, tgTestSecret, "MANAGER:TOKEN", "localhost", srv.URL, "", time.Hour)
		me, err := tgAPI.getMeWithRetry(t.Context(), time.Second, 5*time.Millisecond)
		if err != nil {
			t.Fatalf("getMeWithRetry after transient failures: %v", err)
		}
		if me.Username != "mt_manager_bot" {
			t.Fatalf("username = %q, want mt_manager_bot", me.Username)
		}
		if got := atomic.LoadInt64(hits); got != 3 {
			t.Fatalf("getMe hits = %d, want 3 (2 failures + 1 success)", got)
		}
	})

	t.Run("gives up after budget", func(t *testing.T) {
		srv, hits := countingGetMe(t, 1<<30) // never succeeds
		tgAPI := NewTelegramAPI(nil, tgTestSecret, "MANAGER:TOKEN", "localhost", srv.URL, "", time.Hour)
		me, err := tgAPI.getMeWithRetry(t.Context(), 30*time.Millisecond, 5*time.Millisecond)
		if err == nil {
			t.Fatalf("getMeWithRetry over budget: want error, got username %q", me.Username)
		}
		if atomic.LoadInt64(hits) < 2 {
			t.Fatalf("getMe hits = %d, want at least 2 (retried before giving up)", atomic.LoadInt64(hits))
		}
	})

	t.Run("context cancellation stops retrying", func(t *testing.T) {
		srv, _ := countingGetMe(t, 1<<30) // never succeeds
		tgAPI := NewTelegramAPI(nil, tgTestSecret, "MANAGER:TOKEN", "localhost", srv.URL, "", time.Hour)
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if _, err := tgAPI.getMeWithRetry(ctx, time.Hour, time.Minute); err == nil {
			t.Fatal("getMeWithRetry with cancelled context: want error, got nil")
		}
	})
}

// TestTelegramProvisioningStateMachine guards the managed-bot binding flow end
// to end against a fake Telegram API: provision → status pending → managed_bot
// webhook → status bot_created with the token sealed at rest; a webhook whose
// username never matched a pending row (edited username) leaves status pending.
func TestTelegramProvisioningStateMachine(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	tgSrv := fakeTG(t, map[string]string{
		"getMe":              `{"ok":true,"result":{"id":7,"is_bot":true,"username":"mt_manager_bot","can_manage_bots":true}}`,
		"getManagedBotToken": `{"ok":true,"result":"555:CHILD"}`,
	})

	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tgSrv.URL, "", 14*24*time.Hour)
	if err := tgAPI.Bootstrap(t.Context()); err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	top.Handle("/", router)

	session := registerAndGetSession(t, top, host, claimToken)

	// provision → deep link + suggested username
	provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil)
	if provRec.Code != http.StatusOK {
		t.Fatalf("provision status = %d, body %q", provRec.Code, provRec.Body.String())
	}
	var prov struct {
		DeepLink  string `json:"deep_link"`
		Suggested string `json:"suggested_username"`
	}
	if err := json.Unmarshal(provRec.Body.Bytes(), &prov); err != nil {
		t.Fatalf("decode provision: %v", err)
	}
	if !strings.HasPrefix(prov.Suggested, "mt_") || !strings.HasSuffix(prov.Suggested, "_bot") {
		t.Fatalf("suggested username %q not mt_*_bot shaped", prov.Suggested)
	}
	if !strings.Contains(prov.DeepLink, "https://t.me/newbot/mt_manager_bot/"+prov.Suggested) {
		t.Fatalf("deep link %q missing manager/suggested path", prov.DeepLink)
	}

	if got := tgState(t, top, host, session); got != "pending" {
		t.Fatalf("status after provision = %q, want pending", got)
	}

	// managed_bot webhook with the matching suggested username → bot created
	managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
	update := `{"update_id":1,"message":{"message_id":1,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":909,"username":"` + prov.Suggested + `"}}}}`
	whRec := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, update)
	if whRec.Code != http.StatusOK {
		t.Fatalf("manager webhook status = %d, body %q", whRec.Code, whRec.Body.String())
	}

	if got := tgState(t, top, host, session); got != "bot_created" {
		t.Fatalf("status after managed_bot = %q, want bot_created", got)
	}

	// token sealed at rest, decrypts to the fetched child token
	bot, err := store.BotByAccount(t.Context(), account.ID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	if bot.BotUsername != prov.Suggested || bot.Kind != "managed" {
		t.Fatalf("bot = %+v, want managed %q", bot, prov.Suggested)
	}
	if bytes.Contains(bot.TokenCT, []byte("555:CHILD")) {
		t.Fatal("stored ciphertext contains plaintext token")
	}
	opened, err := openTGToken(tgTestSecret, bot.TokenCT, bot.TokenNonce)
	if err != nil || opened != "555:CHILD" {
		t.Fatalf("openTGToken = (%q, %v), want 555:CHILD", opened, err)
	}

	// edited-username webhook (no pending match) on a second account leaves it pending
	account2, claim2 := setupInvite(t, store)
	host2 := account2.Subdomain + ".localhost"
	session2 := registerAndGetSession(t, top, host2, claim2)
	provRec2 := doReq(t, top, http.MethodPost, "http://"+host2+"/api/telegram/provision", host2, session2, nil)
	if provRec2.Code != http.StatusOK {
		t.Fatalf("provision 2 status = %d", provRec2.Code)
	}
	var prov2 struct {
		Suggested string `json:"suggested_username"`
	}
	if err := json.Unmarshal(provRec2.Body.Bytes(), &prov2); err != nil {
		t.Fatalf("decode provision 2: %v", err)
	}
	edited := `{"update_id":2,"message":{"message_id":2,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":42,"username":"mt_edited_by_user_bot"}}}}`
	if whRec2 := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, edited); whRec2.Code != http.StatusOK {
		t.Fatalf("edited-username webhook status = %d (must drop with 200)", whRec2.Code)
	}
	if got := tgState(t, top, host2, session2); got != "pending" {
		t.Fatalf("status after edited-username webhook = %q, want pending (unmatched drop)", got)
	}

	// reset clears the stuck pending row → status back to none, no TTL wait
	if resetRec := doReq(t, top, http.MethodPost, "http://"+host2+"/api/telegram/reset", host2, session2, nil); resetRec.Code != http.StatusOK {
		t.Fatalf("reset status = %d, body %q", resetRec.Code, resetRec.Body.String())
	}
	if got := tgState(t, top, host2, session2); got != "none" {
		t.Fatalf("status after reset = %q, want none", got)
	}
	// reset must not touch account 1's bound bot
	if got := tgState(t, top, host, session); got != "bot_created" {
		t.Fatalf("status of account 1 after account 2 reset = %q, want bot_created", got)
	}

	// A managed_bot webhook that arrives after reset deleted the pending row
	// (the "start over" race) must NOT bind a bot — the atomic pending gate in
	// UpsertManagedBotIfPending drops it with 200 and status stays none.
	rc := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret,
		`{"update_id":3,"message":{"message_id":3,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":911,"username":"`+prov2.Suggested+`"}}}}`)
	if rc.Code != http.StatusOK {
		t.Fatalf("post-reset webhook status = %d, want 200 drop", rc.Code)
	}
	if got := tgState(t, top, host2, session2); got != "none" {
		t.Fatalf("status after post-reset webhook = %q, want none (no bind after reset)", got)
	}

	// wrong secret → 403
	if whRec3 := postWebhook(t, top, "/tg/manager/deadbeef", "deadbeef", update); whRec3.Code != http.StatusForbidden {
		t.Fatalf("wrong-secret webhook status = %d, want 403", whRec3.Code)
	}
}

// fakePhotoBytes is what the fake file endpoint streams for a getFile download,
// standing in for JPEG bytes the relay proxy forwards without inspecting.
const fakePhotoBytes = "\xff\xd8\xffFAKEJPEG"

// recordingTG is a fake api.telegram.org that records sendMessage payloads and
// rejects getMe for a sentinel bad token — enough to exercise the linking +
// BYO-validation contract of Task 4.
type recordingTG struct {
	srv *httptest.Server
	mu  *recordMu
	url string
}

type recordMu struct {
	sync.Mutex
	sent     []string
	answered []string
	commands []string
	edits    []string
	deletes  []string
	copies   []string
	// sendFails / copyFails make sendMessage / copyMessage record the attempt and
	// then answer Telegram's 403 (the admin never pressed /start, or the message
	// can't be copied), standing in for a relay that must degrade to a log line
	// rather than an error.
	sendFails bool
	copyFails bool
	// deleteFails makes deleteMessage return Telegram's 400 (message can't be
	// deleted — already gone or >48h old), standing in for the best-effort path.
	deleteFails bool
	// editFails makes editMessageText record the attempt and answer a 400.
	editFails bool
	// fileBody overrides what the /file download endpoint streams; nil serves
	// fakePhotoBytes. The NXK document test points this at real .nxk bytes.
	fileBody []byte
	// getFileTooBig makes getFile return Telegram's ">20 MB" rejection, standing
	// in for a large Mi Band backup the public Bot API refuses to resolve.
	getFileTooBig bool
	// getFiles counts getFile calls, the first step of any download.
	getFiles int
}

func newRecordingTG(t *testing.T) *recordingTG {
	t.Helper()
	rec := &recordingTG{mu: &recordMu{}}
	rec.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")
		// The file-download endpoint (/file/bot<token>/<path>) streams raw bytes,
		// not the {ok,result} envelope — handle it before the JSON content type.
		if len(parts) > 0 && parts[0] == "file" {
			rec.mu.Lock()
			body := rec.mu.fileBody
			rec.mu.Unlock()
			if body != nil {
				w.Header().Set("Content-Type", "application/octet-stream")
				w.Write(body)
				return
			}
			w.Header().Set("Content-Type", "image/jpeg")
			io.WriteString(w, fakePhotoBytes)
			return
		}
		method := parts[len(parts)-1]
		w.Header().Set("Content-Type", "application/json")
		switch method {
		case "getFile":
			rec.mu.Lock()
			rec.mu.getFiles++
			tooBig := rec.mu.getFileTooBig
			rec.mu.Unlock()
			if tooBig {
				io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: file is too big"}`)
				return
			}
			io.WriteString(w, `{"ok":true,"result":{"file_id":"AgACPHOTO","file_path":"photos/food_0.jpg","file_size":`+strconv.Itoa(len(fakePhotoBytes))+`}}`)
		case "getMe":
			if strings.Contains(parts[0], "BAD:TOKEN") {
				io.WriteString(w, `{"ok":false,"error_code":401,"description":"Unauthorized"}`)
				return
			}
			io.WriteString(w, `{"ok":true,"result":{"id":7,"is_bot":true,"username":"mt_manager_bot","can_manage_bots":true}}`)
		case "getManagedBotToken":
			io.WriteString(w, `{"ok":true,"result":"555:CHILD"}`)
		case "copyMessage":
			b, _ := io.ReadAll(r.Body)
			rec.mu.Lock()
			rec.mu.copies = append(rec.mu.copies, string(b))
			n := len(rec.mu.copies)
			fails := rec.mu.copyFails
			rec.mu.Unlock()
			if fails {
				io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: message can't be copied"}`)
				return
			}
			fmt.Fprintf(w, `{"ok":true,"result":{"message_id":%d}}`, 2000+n)
		case "sendMessage":
			b, _ := io.ReadAll(r.Body)
			rec.mu.Lock()
			rec.mu.sent = append(rec.mu.sent, string(b))
			n := len(rec.mu.sent)
			fails := rec.mu.sendFails
			rec.mu.Unlock()
			if fails {
				io.WriteString(w, `{"ok":false,"error_code":403,"description":"Forbidden: bot was blocked by the user"}`)
				return
			}
			// Real Telegram returns the sent Message; the seal path reads its
			// message_id so a client can later edit that exact message.
			fmt.Fprintf(w, `{"ok":true,"result":{"message_id":%d}}`, 1000+n)
		case "editMessageText":
			b, _ := io.ReadAll(r.Body)
			rec.mu.Lock()
			rec.mu.edits = append(rec.mu.edits, string(b))
			editFails := rec.mu.editFails
			rec.mu.Unlock()
			if editFails {
				io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: message can't be edited"}`)
				return
			}
			io.WriteString(w, `{"ok":true,"result":{}}`)
		case "deleteMessage":
			b, _ := io.ReadAll(r.Body)
			rec.mu.Lock()
			rec.mu.deletes = append(rec.mu.deletes, string(b))
			fails := rec.mu.deleteFails
			rec.mu.Unlock()
			if fails {
				io.WriteString(w, `{"ok":false,"error_code":400,"description":"Bad Request: message can't be deleted"}`)
				return
			}
			io.WriteString(w, `{"ok":true,"result":true}`)
		case "setMyCommands":
			b, _ := io.ReadAll(r.Body)
			rec.mu.Lock()
			rec.mu.commands = append(rec.mu.commands, string(b))
			rec.mu.Unlock()
			io.WriteString(w, `{"ok":true,"result":true}`)
		case "answerCallbackQuery":
			b, _ := io.ReadAll(r.Body)
			rec.mu.Lock()
			rec.mu.answered = append(rec.mu.answered, string(b))
			rec.mu.Unlock()
			io.WriteString(w, `{"ok":true,"result":true}`)
		default:
			io.WriteString(w, `{"ok":true,"result":{}}`)
		}
	}))
	t.Cleanup(rec.srv.Close)
	rec.url = rec.srv.URL
	return rec
}

// med-jjd: Telegram never re-sends managed_bot_created on demand, so a dropped
// event strands the account unbound with no recovery path. A 429 on
// getManagedBotToken is transient — the handler must answer non-2xx so Telegram
// redelivers, NOT 200 (which reads as "handled, stop retrying"). The pending row
// is a plain lookup, not consumed here, so the redelivery still binds inside its
// TTL. A permanent 4xx (bot deleted) must still drop with 200.
func TestManagerWebhookRateLimitIsRedeliveredNotDropped(t *testing.T) {
	for _, tc := range []struct {
		name     string
		envelope string
		wantCode int
	}{
		{
			name:     "429 rate limit is transient, ask Telegram to redeliver",
			envelope: `{"ok":false,"error_code":429,"description":"Too Many Requests: retry after 30","parameters":{"retry_after":30}}`,
			wantCode: http.StatusInternalServerError,
		},
		{
			name:     "403 deactivated bot is permanent, drop it",
			envelope: `{"ok":false,"error_code":403,"description":"Forbidden: user is deactivated"}`,
			wantCode: http.StatusOK,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := setupStore(t)
			account, claimToken := setupInvite(t, store)
			host := account.Subdomain + ".localhost"

			tgSrv := fakeTG(t, map[string]string{
				"getMe":              `{"ok":true,"result":{"id":7,"is_bot":true,"username":"mt_manager_bot","can_manage_bots":true}}`,
				"getManagedBotToken": tc.envelope,
			})

			webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
			tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tgSrv.URL, "", 14*24*time.Hour)
			if err := tgAPI.Bootstrap(t.Context()); err != nil {
				t.Fatalf("Bootstrap: %v", err)
			}
			apiMux := http.NewServeMux()
			webauthnAPI.RegisterRoutes(apiMux)
			tgAPI.RegisterAPIRoutes(apiMux)
			router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
			top := http.NewServeMux()
			tgAPI.RegisterWebhookRoutes(top)
			top.Handle("/", router)

			session := registerAndGetSession(t, top, host, claimToken)
			provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil)
			if provRec.Code != http.StatusOK {
				t.Fatalf("provision status = %d", provRec.Code)
			}
			var prov struct {
				Suggested string `json:"suggested_username"`
			}
			if err := json.Unmarshal(provRec.Body.Bytes(), &prov); err != nil {
				t.Fatalf("decode provision: %v", err)
			}

			managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
			update := `{"update_id":1,"message":{"message_id":1,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":909,"username":"` + prov.Suggested + `"}}}}`
			rec := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, update)
			if rec.Code != tc.wantCode {
				t.Fatalf("manager webhook status = %d, want %d", rec.Code, tc.wantCode)
			}

			// Either way no bot was bound, and the pending row must survive so a
			// redelivery (429) or a fresh create (403) can still bind.
			if _, err := store.BotByAccount(t.Context(), account.ID); err == nil {
				t.Fatal("a bot was bound despite the token fetch failing")
			}
			if _, err := store.PendingAccountByUsername(t.Context(), prov.Suggested, time.Now()); err != nil {
				t.Fatalf("pending row gone, redelivery can never bind: %v", err)
			}
		})
	}
}

// TestTelegramLinkingAndBYO guards Task 4: /start links the chat and emits the
// welcome message; a wrong child-webhook secret 403s; a BYO token that getMe
// rejects returns 400; DELETE cascades the bot row away.
func TestTelegramLinkingAndBYO(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	tg := newRecordingTG(t)
	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tg.url, "", 14*24*time.Hour)
	if err := tgAPI.Bootstrap(t.Context()); err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	top.Handle("/", router)

	session := registerAndGetSession(t, top, host, claimToken)

	// provision + managed_bot webhook → a linked bot row exists (unlinked chat)
	provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil)
	if provRec.Code != http.StatusOK {
		t.Fatalf("provision status = %d", provRec.Code)
	}
	var prov struct {
		Suggested string `json:"suggested_username"`
	}
	json.Unmarshal(provRec.Body.Bytes(), &prov)
	managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
	update := `{"update_id":1,"message":{"message_id":1,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":909,"username":"` + prov.Suggested + `"}}}}`
	if whRec := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, update); whRec.Code != http.StatusOK {
		t.Fatalf("manager webhook status = %d", whRec.Code)
	}

	bot, err := store.BotByAccount(t.Context(), account.ID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	childPath := "/tg/bot/" + account.ID + "/" + bot.WebhookSecret

	// wrong child secret → 403
	startBody := `{"update_id":2,"message":{"message_id":1,"text":"/start","chat":{"id":12345,"type":"private"}}}`
	if wrong := postWebhook(t, top, "/tg/bot/"+account.ID+"/deadbeef", "deadbeef", startBody); wrong.Code != http.StatusForbidden {
		t.Fatalf("wrong child secret status = %d, want 403", wrong.Code)
	}

	// /start with the right secret → chat linked + welcome sent
	if ok := postWebhook(t, top, childPath, bot.WebhookSecret, startBody); ok.Code != http.StatusOK {
		t.Fatalf("/start webhook status = %d, body %q", ok.Code, ok.Body.String())
	}
	if got := tgState(t, top, host, session); got != "linked" {
		t.Fatalf("status after /start = %q, want linked", got)
	}
	if len(tg.mu.sent) != 1 || !strings.Contains(tg.mu.sent[0], welcomeMessage) || !strings.Contains(tg.mu.sent[0], "12345") {
		t.Fatalf("welcome not sent to chat 12345: %v", tg.mu.sent)
	}

	// BYO with a token getMe rejects → 400
	byoRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/byo", host, session, []byte(`{"token":"BAD:TOKEN"}`))
	if byoRec.Code != http.StatusBadRequest {
		t.Fatalf("BYO invalid token status = %d, want 400", byoRec.Code)
	}

	// test notification through the linked bot
	testRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/test", host, session, nil)
	if testRec.Code != http.StatusOK {
		t.Fatalf("test notification status = %d, body %q", testRec.Code, testRec.Body.String())
	}
	if len(tg.mu.sent) != 2 || !strings.Contains(tg.mu.sent[1], testMessage) {
		t.Fatalf("test message not sent: %v", tg.mu.sent)
	}

	// DELETE cascades the row away → status back to none
	if delRec := doReq(t, top, http.MethodDelete, "http://"+host+"/api/telegram", host, session, nil); delRec.Code != http.StatusOK {
		t.Fatalf("delete status = %d", delRec.Code)
	}
	if got := tgState(t, top, host, session); got != "none" {
		t.Fatalf("status after delete = %q, want none", got)
	}

	// BYO from the pending page clears the leftover pending row — a later
	// unlink must land on none, not resurrect the stale pending state.
	if provRec2 := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil); provRec2.Code != http.StatusOK {
		t.Fatalf("re-provision status = %d", provRec2.Code)
	}
	if got := tgState(t, top, host, session); got != "pending" {
		t.Fatalf("status after re-provision = %q, want pending", got)
	}
	if byoOK := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/byo", host, session, []byte(`{"token":"777:GOODTOKEN"}`)); byoOK.Code != http.StatusOK {
		t.Fatalf("BYO from pending status = %d, body %q", byoOK.Code, byoOK.Body.String())
	}
	if got := tgState(t, top, host, session); got != "bot_created" {
		t.Fatalf("status after BYO = %q, want bot_created", got)
	}
	if delRec2 := doReq(t, top, http.MethodDelete, "http://"+host+"/api/telegram", host, session, nil); delRec2.Code != http.StatusOK {
		t.Fatalf("delete after BYO status = %d", delRec2.Code)
	}
	if got := tgState(t, top, host, session); got != "none" {
		t.Fatalf("status after unlink of BYO bot = %q, want none (stale pending row resurrected)", got)
	}
}

// TestTelegramBYOWebhookFailureLeavesNoBot guards that a SetWebhook failure on
// the BYO path never commits a bot_created row whose webhook was never set: the
// bot row is the commit point (set webhook first). Because the pending row is
// deleted up front, a failed bind cleanly falls back to none so the user can
// retry — never a phantom bot_created that /start can't reach.
func TestTelegramBYOWebhookFailureLeavesNoBot(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	// getMe validates the token; setWebhook is scripted to fail.
	tgSrv := fakeTG(t, map[string]string{
		"getMe":      `{"ok":true,"result":{"id":7,"is_bot":true,"username":"byo_bot","can_manage_bots":false}}`,
		"setWebhook": `{"ok":false,"error_code":400,"description":"Bad Request: bad webhook"}`,
	})

	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	// No Bootstrap: it would call the (scripted-to-fail) manager setWebhook. BYO
	// doesn't need the resolved manager username.
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tgSrv.URL, "", 14*24*time.Hour)
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	top.Handle("/", router)

	session := registerAndGetSession(t, top, host, claimToken)

	// provision → pending, then BYO from the pending page with setWebhook failing
	if provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil); provRec.Code != http.StatusOK {
		t.Fatalf("provision status = %d", provRec.Code)
	}
	if got := tgState(t, top, host, session); got != "pending" {
		t.Fatalf("status after provision = %q, want pending", got)
	}

	byoRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/byo", host, session, []byte(`{"token":"888:BYOTOKEN"}`))
	if byoRec.Code != http.StatusInternalServerError {
		t.Fatalf("BYO with failing setWebhook status = %d, want 500", byoRec.Code)
	}
	// No bot row written (bot row is the commit point) and pending deleted → none.
	if _, err := store.BotByAccount(t.Context(), account.ID); err == nil {
		t.Fatal("bot row written despite setWebhook failure; want no row")
	}
	if got := tgState(t, top, host, session); got != "none" {
		t.Fatalf("status after failed BYO = %q, want none (no phantom bot_created)", got)
	}
}

// managerFixture wires just the manager webhook against a recording Telegram —
// the onboarding conversation needs no session, no subdomain routing, and no
// Bootstrap (it never builds a deep link).
func managerFixture(t *testing.T) (*cloudstore.Repo, *recordingTG, http.Handler, string) {
	t.Helper()
	store := setupStore(t)
	tg := newRecordingTG(t)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tg.url, "", 14*24*time.Hour)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	return store, tg, top, deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
}

// tgMessage posts a private-chat message from user 4242 to the manager webhook.
func tgMessage(t *testing.T, h http.Handler, secret, text string) *httptest.ResponseRecorder {
	t.Helper()
	body := `{"update_id":9,"message":{"message_id":1,"text":"` + text +
		`","from":{"id":4242,"is_bot":false},"chat":{"id":77,"type":"private"}}}`
	rec := postWebhook(t, h, "/tg/manager/"+secret, secret, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("manager message %q status = %d, want 200", text, rec.Code)
	}
	return rec
}

// mintedBy counts accounts attributed to creator, ever.
func mintedBy(t *testing.T, store *cloudstore.Repo, creator string) int {
	t.Helper()
	n, err := store.CountAccountsCreatedBy(t.Context(), creator, time.Unix(0, 0))
	if err != nil {
		t.Fatalf("CountAccountsCreatedBy: %v", err)
	}
	return n
}

const tgCreator = "tg:4242"

// seedLinkedBot provisions an account (attributed to nobody, i.e. the
// BYO/admin-CLI shape the "tg:" claimed check can't see) and links botUsername
// to chatID, exactly as a /start on the child bot would.
func seedLinkedBot(t *testing.T, store *cloudstore.Repo, botUsername string, chatID int64) {
	t.Helper()
	inv, err := Provision(t.Context(), store, 14*24*time.Hour, time.Now().UTC(), "")
	if err != nil {
		t.Fatalf("Provision: %v", err)
	}
	if err := store.UpsertBot(t.Context(), cloudstore.TGBot{
		AccountID:     inv.Account.ID,
		BotID:         909,
		BotUsername:   botUsername,
		TokenCT:       []byte("ct"),
		TokenNonce:    []byte("nonce"),
		Kind:          "managed",
		WebhookSecret: "secret",
		CreatedAt:     time.Now().UTC(),
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}
	if err := store.LinkChat(t.Context(), inv.Account.ID, "secret", chatID, time.Now().UTC()); err != nil {
		t.Fatalf("LinkChat: %v", err)
	}
}

// TestManagerOnboarding guards the managebot's private-chat conversation:
// /start explains without minting, "yes" mints an invite attributed to
// "tg:<uid>" and replies with its claim link, a 4th "yes" inside the window is
// refused, an already-claimed user is told to unlock instead, and non-private /
// bot-authored messages are ignored entirely.
func TestManagerOnboarding(t *testing.T) {
	t.Run("start explains and offers, mints nothing", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		tgMessage(t, top, secret, "/start")
		if len(tg.mu.sent) != 1 || !strings.Contains(tg.mu.sent[0], "personal health-tracking bot") {
			t.Fatalf("no offer reply sent: %v", tg.mu.sent)
		}
		if n := mintedBy(t, store, tgCreator); n != 0 {
			t.Fatalf("/start minted %d accounts, want 0", n)
		}
	})

	// bd med-eas.62: an unlinked sender's stray line is answered with the offer —
	// silence stranded people who tapped the manager bot by mistake.
	t.Run("unrecognized text from an unlinked sender gets the offer", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		tgMessage(t, top, secret, "what is this")
		if len(tg.mu.sent) != 1 || !strings.Contains(tg.mu.sent[0], "personal health-tracking bot") {
			t.Fatalf("stray chatter got no onboarding reply, sent: %v", tg.mu.sent)
		}
		if n := mintedBy(t, store, tgCreator); n != 0 {
			t.Fatalf("nudge minted %d accounts, want 0", n)
		}
	})

	// bd med-eas.62: the already-provisioned half — a user whose child bot is
	// linked to this chat gets pointed at that bot, never silence and never a
	// re-offer of onboarding.
	t.Run("linked sender is pointed at their own bot", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		seedLinkedBot(t, store, "mt_mine_bot", 77)

		tgMessage(t, top, secret, "what is this")
		if len(tg.mu.sent) != 1 {
			t.Fatalf("linked sender got %d replies, want exactly 1: %v", len(tg.mu.sent), tg.mu.sent)
		}
		sent := tg.mu.sent[0]
		if !strings.Contains(sent, "@mt_mine_bot") || !strings.Contains(sent, `https://t.me/mt_mine_bot`) {
			t.Fatalf("reply lacks the child-bot pointer + one-tap URL button: %s", sent)
		}
		if strings.Contains(sent, "Want an account") {
			t.Fatalf("re-offered onboarding to a provisioned user: %s", sent)
		}
		if n := mintedBy(t, store, tgCreator); n != 0 {
			t.Fatalf("minted %d accounts for a linked sender, want 0", n)
		}
	})

	// A "yes" from a linked sender must not mint either — the pointer wins over
	// the affirmative.
	t.Run("linked sender saying yes gets the pointer, not a new account", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		seedLinkedBot(t, store, "mt_mine_bot", 77)

		tgMessage(t, top, secret, "yes")
		if len(tg.mu.sent) != 1 || !strings.Contains(tg.mu.sent[0], "@mt_mine_bot") {
			t.Fatalf("reply is not the child-bot pointer: %v", tg.mu.sent)
		}
		if n := mintedBy(t, store, tgCreator); n != 0 {
			t.Fatalf("minted %d accounts for a linked sender, want 0", n)
		}
	})

	// Another account's linked chat must not answer for this sender.
	t.Run("a bot linked to a different chat does not shadow onboarding", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		seedLinkedBot(t, store, "mt_other_bot", 999)

		tgMessage(t, top, secret, "hi")
		if len(tg.mu.sent) != 1 || !strings.Contains(tg.mu.sent[0], "personal health-tracking bot") {
			t.Fatalf("want the onboarding offer, got: %v", tg.mu.sent)
		}
	})

	// bd med-ta2n.14: "yes" no longer mints — it files a request the admin
	// approves; the mint, its "tg:<uid>" provenance and the live-invite cap all
	// move to the Approve tap.
	t.Run("yes files one request and pings the admin, mints nothing", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		tgMessage(t, f.top, f.secret, "yes")
		if n := mintedBy(t, f.store, tgCreator); n != 0 {
			t.Fatalf("yes minted %d accounts, want 0 before approval", n)
		}
		req := f.request(t, 1)
		if req.Channel != "tg" || req.TGUserID != 4242 || req.TGChatID != 77 || req.Status != "pending" || req.AdminMessageID == 0 {
			t.Fatalf("row = %+v", req)
		}
		sent, _, _ := f.snapshot()
		if len(sent) != 2 || adminPings(sent) != 1 || !strings.Contains(sent[0], "(4242)") || !strings.Contains(sent[1], "asked the admin") {
			t.Fatalf("want the admin ping then the user's thanks, got %v", sent)
		}
	})

	t.Run("approve mints one invite and DMs its claim link", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		tgMessage(t, f.top, f.secret, "yes")
		f.tap(t, 1, "a", inviteAdmin, f.request(t, 1).AdminMessageID)
		if n := mintedBy(t, f.store, tgCreator); n != 1 {
			t.Fatalf("minted %d accounts, want exactly 1 attributed to %s", n, tgCreator)
		}
		accounts, err := f.store.ListAccounts(t.Context())
		if err != nil || len(accounts) != 1 {
			t.Fatalf("ListAccounts = (%d, %v), want 1", len(accounts), err)
		}
		want := "https://localhost/i/" + accounts[0].Subdomain + "#"
		sent, edits, _ := f.snapshot()
		if len(sent) != 3 || !strings.Contains(sent[2], `"chat_id":77`) || !strings.Contains(sent[2], want) {
			t.Fatalf("DM missing claim URL %q: %v", want, sent)
		}
		if len(edits) != 1 || !strings.Contains(edits[0], "link sent") || strings.Contains(edits[0], "localhost/i/") {
			t.Fatalf("admin edit = %v", edits)
		}
		if f.request(t, 1).Status != "done" {
			t.Fatal("row not settled done")
		}
	})

	t.Run("decline DMs one line and mints nothing", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		tgMessage(t, f.top, f.secret, "yes")
		f.tap(t, 1, "d", inviteAdmin, f.request(t, 1).AdminMessageID)
		sent, _, _ := f.snapshot()
		if mintedBy(t, f.store, tgCreator) != 0 || len(sent) != 3 || !strings.Contains(sent[2], "invites are closed") {
			t.Fatalf("decline: %v", sent)
		}
	})

	t.Run("a DM failure puts the link in the admin message", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		tgMessage(t, f.top, f.secret, "yes")
		f.tg.mu.Lock()
		f.tg.mu.sendFails = true
		f.tg.mu.Unlock()
		f.tap(t, 1, "a", inviteAdmin, f.request(t, 1).AdminMessageID)
		_, edits, _ := f.snapshot()
		if len(edits) != 1 || !strings.Contains(edits[0], "FAILED") || !strings.Contains(edits[0], "localhost/i/") {
			t.Fatalf("admin edit = %v", edits)
		}
	})

	t.Run("a retried yes files one request and one ping", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		tgMessage(t, f.top, f.secret, "yes")
		tgMessage(t, f.top, f.secret, "yes")
		sent, _, _ := f.snapshot()
		if adminPings(sent) != 1 || !strings.Contains(sent[len(sent)-1], "already asked recently") {
			t.Fatalf("retry pinged again or got the wrong reply: %v", sent)
		}
		if _, err := f.store.InviteRequestByID(t.Context(), 2); err == nil {
			t.Fatal("retry inserted a second row")
		}
	})

	// A decision does not reopen the door: a re-ask within the cooldown pings
	// nobody, whatever the admin decided.
	t.Run("a yes after a decline within the cooldown pings nobody", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		tgMessage(t, f.top, f.secret, "yes")
		f.tap(t, 1, "d", inviteAdmin, f.request(t, 1).AdminMessageID)
		tgMessage(t, f.top, f.secret, "yes")
		sent, _, _ := f.snapshot()
		if adminPings(sent) != 1 || !strings.Contains(sent[len(sent)-1], "already asked recently") {
			t.Fatalf("re-ask after decline: %v", sent)
		}
		if _, err := f.store.InviteRequestByID(t.Context(), 2); err == nil {
			t.Fatal("re-ask inserted a second row")
		}
	})

	t.Run("no admin chat: invites are closed, nothing is filed or minted", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		tgMessage(t, top, secret, "hi")
		tgMessage(t, top, secret, "yes")
		if len(tg.mu.sent) != 2 || !strings.Contains(tg.mu.sent[0], "Invites are closed") || !strings.Contains(tg.mu.sent[1], "Invites are closed") {
			t.Fatalf("closed copy: %v", tg.mu.sent)
		}
		if n := mintedBy(t, store, tgCreator); n != 0 {
			t.Fatalf("minted %d accounts, want 0 (never the unapproved mint)", n)
		}
		if _, err := store.InviteRequestByID(t.Context(), 1); err == nil {
			t.Fatal("filed a request nobody can approve")
		}
	})

	// approveAtCap files a "yes" and approves it with the creator already
	// holding managerInviteQuota invites minted at `at` under a 14d TTL.
	approveAtCap := func(t *testing.T, ttl time.Duration, at time.Time) *inviteFixture {
		f := newInviteFixture(t, inviteAdmin, ttl, false)
		for i := 0; i < managerInviteQuota; i++ {
			if _, err := Provision(t.Context(), f.store, 14*24*time.Hour, at, tgCreator); err != nil {
				t.Fatalf("seed mint %d: %v", i, err)
			}
		}
		tgMessage(t, f.top, f.secret, "yes")
		f.tap(t, 1, "a", inviteAdmin, f.request(t, 1).AdminMessageID)
		return f
	}
	refusedAtCap := func(t *testing.T, f *inviteFixture) {
		t.Helper()
		if n := mintedBy(t, f.store, tgCreator); n != managerInviteQuota {
			t.Fatalf("minted %d accounts, want the quota %d (no new mint)", n, managerInviteQuota)
		}
		sent, edits, _ := f.snapshot()
		if !strings.Contains(sent[len(sent)-1], "limit per person") || len(edits) != 1 || !strings.Contains(edits[0], "cap") {
			t.Fatalf("cap not explained: sent=%v edits=%v", sent, edits)
		}
		if f.request(t, 1).Status != "declined" {
			t.Fatal("capped request not declined")
		}
	}

	t.Run("approve while three invites are live is refused", func(t *testing.T) {
		refusedAtCap(t, approveAtCap(t, 14*24*time.Hour, time.Now().UTC()))
	})

	// The cap counts live invites over the whole claim TTL, not a rolling day.
	// Yesterday's unclaimed invites are still claimable, so they must still
	// occupy the quota — otherwise a user could stack quota × TTL/day claim
	// links by saying "yes" three times a day until the first batch expires.
	t.Run("day-old unclaimed invites still occupy the quota", func(t *testing.T) {
		refusedAtCap(t, approveAtCap(t, 14*24*time.Hour, time.Now().UTC().Add(-25*time.Hour)))
	})

	// Liveness comes from the row's own claim_expires_unix, not from a window
	// derived from the *current* CLOUD_CLAIM_TTL: shortening the TTL after a
	// batch was minted must not hand back quota while those links still work.
	t.Run("shortening the claim TTL does not free live invites", func(t *testing.T) {
		// Older than the new 1h TTL, but minted under the old 14d one, so still
		// claimable.
		refusedAtCap(t, approveAtCap(t, time.Hour, time.Now().UTC().Add(-25*time.Hour)))
	})

	// ...but once they expire the sweep frees the quota, so "I lost my link"
	// still recovers — just not before the old link is dead.
	t.Run("expired unclaimed invites free the quota", func(t *testing.T) {
		f := approveAtCap(t, 14*24*time.Hour, time.Now().UTC().Add(-15*24*time.Hour))
		if n := mintedBy(t, f.store, tgCreator); n != 1 {
			t.Fatalf("minted %d accounts, want 1 (expired invites swept, one fresh mint)", n)
		}
		sent, _, _ := f.snapshot()
		if !strings.Contains(sent[len(sent)-1], "localhost/i/") {
			t.Fatalf("DM missing a fresh claim URL: %v", sent)
		}
	})

	// Concurrent deliveries — of the "yes" (Telegram retries, a double send)
	// and of the Approve tap — must file one request and mint one invite: the
	// pending-row check and the pending → approved move are the guards.
	t.Run("concurrent yes and concurrent approve mint once", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		const racers = 8
		yes := `{"update_id":9,"message":{"message_id":1,"text":"yes",` +
			`"from":{"id":4242,"is_bot":false},"chat":{"id":77,"type":"private"}}}`
		race := func(body string) {
			var wg sync.WaitGroup
			for i := 0; i < racers; i++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					if code := postWebhook(t, f.top, "/tg/manager/"+f.secret, f.secret, body).Code; code != http.StatusOK {
						t.Errorf("racer status = %d, want 200", code)
					}
				}()
			}
			wg.Wait()
			f.api.inviteWork.Wait()
		}
		race(yes)
		if sent, _, _ := f.snapshot(); adminPings(sent) != 1 {
			t.Fatalf("concurrent yes pinged %d times, want 1", adminPings(sent))
		}
		race(fmt.Sprintf(`{"update_id":50,"callback_query":{"id":"c","data":"ir:1:a","from":{"id":555},"message":{"message_id":%d,"chat":{"id":555,"type":"private"}}}}`,
			f.request(t, 1).AdminMessageID))
		if n := mintedBy(t, f.store, tgCreator); n != 1 {
			t.Errorf("minted %d accounts, want 1 (concurrent approves overran the guard)", n)
		}
	})

	t.Run("already-claimed user is never handed a second account", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		now := time.Now().UTC()
		inv, err := Provision(t.Context(), store, 14*24*time.Hour, now, tgCreator)
		if err != nil {
			t.Fatalf("Provision: %v", err)
		}
		raw, err := hex.DecodeString(inv.Token)
		if err != nil {
			t.Fatalf("decode claim token: %v", err)
		}
		sum := sha256.Sum256(raw)
		if _, err := store.ConsumeClaimToken(t.Context(), inv.Account.Subdomain, sum[:], now); err != nil {
			t.Fatalf("ConsumeClaimToken: %v", err)
		}

		tgMessage(t, top, secret, "yes")
		if n := mintedBy(t, store, tgCreator); n != 1 {
			t.Fatalf("minted %d accounts, want 1 (the claimed one)", n)
		}
		if len(tg.mu.sent) != 1 || !strings.Contains(tg.mu.sent[0], "passkey") {
			t.Fatalf("reply does not tell the user to unlock with a passkey: %v", tg.mu.sent)
		}
	})

	// The "yes" gate ran when the request was filed; a claim of an earlier
	// invite while it waits must still stop the Approve from minting a second.
	t.Run("approve after the user claimed an earlier invite mints nothing", func(t *testing.T) {
		f := newInviteFixture(t, inviteAdmin, 14*24*time.Hour, false)
		tgMessage(t, f.top, f.secret, "yes")
		now := time.Now().UTC()
		inv, err := Provision(t.Context(), f.store, 14*24*time.Hour, now, tgCreator)
		if err != nil {
			t.Fatalf("Provision: %v", err)
		}
		raw, err := hex.DecodeString(inv.Token)
		if err != nil {
			t.Fatalf("decode claim token: %v", err)
		}
		sum := sha256.Sum256(raw)
		if _, err := f.store.ConsumeClaimToken(t.Context(), inv.Account.Subdomain, sum[:], now); err != nil {
			t.Fatalf("ConsumeClaimToken: %v", err)
		}

		f.tap(t, 1, "a", inviteAdmin, f.request(t, 1).AdminMessageID)
		if n := mintedBy(t, f.store, tgCreator); n != 1 {
			t.Fatalf("minted %d accounts, want 1 (the claimed one)", n)
		}
		sent, edits, _ := f.snapshot()
		if !strings.Contains(sent[len(sent)-1], `"chat_id":77`) || !strings.Contains(sent[len(sent)-1], "passkey") {
			t.Fatalf("user not told they already have an account: %v", sent)
		}
		if len(edits) != 1 || !strings.Contains(edits[0], "already have an account") || strings.Contains(edits[0], "localhost/i/") {
			t.Fatalf("admin edit = %v", edits)
		}
		if s := f.request(t, 1).Status; s != "declined" {
			t.Fatalf("status = %s, want declined", s)
		}
	})

	t.Run("group chats and bot senders are ignored", func(t *testing.T) {
		store, tg, top, secret := managerFixture(t)
		group := `{"update_id":9,"message":{"message_id":1,"text":"yes","from":{"id":4242,"is_bot":false},"chat":{"id":77,"type":"group"}}}`
		fromBot := `{"update_id":9,"message":{"message_id":1,"text":"yes","from":{"id":4242,"is_bot":true},"chat":{"id":77,"type":"private"}}}`
		noFrom := `{"update_id":9,"message":{"message_id":1,"text":"yes","chat":{"id":77,"type":"private"}}}`
		for _, body := range []string{group, fromBot, noFrom} {
			if rec := postWebhook(t, top, "/tg/manager/"+secret, secret, body); rec.Code != http.StatusOK {
				t.Fatalf("ignored update status = %d, want 200", rec.Code)
			}
		}
		if len(tg.mu.sent) != 0 {
			t.Fatalf("replied to a non-private or bot message: %v", tg.mu.sent)
		}
		if n := mintedBy(t, store, tgCreator); n != 0 {
			t.Fatalf("minted %d accounts from ignored updates, want 0", n)
		}
	})
}

func tgState(t *testing.T, h http.Handler, host string, session *http.Cookie) string {
	t.Helper()
	rec := doReq(t, h, http.MethodGet, "http://"+host+"/api/telegram/status", host, session, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status endpoint = %d, body %q", rec.Code, rec.Body.String())
	}
	var s struct {
		State string `json:"state"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &s); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	return s.State
}

func doReq(t *testing.T, h http.Handler, method, target, host string, session *http.Cookie, body []byte) *httptest.ResponseRecorder {
	t.Helper()
	var r *http.Request
	if body != nil {
		r = httptest.NewRequest(method, target, bytes.NewReader(body))
	} else {
		r = httptest.NewRequest(method, target, nil)
	}
	r.Host = host
	if session != nil {
		r.AddCookie(session)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func postWebhook(t *testing.T, h http.Handler, path, secretHeader, body string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "http://localhost"+path, strings.NewReader(body))
	r.Host = "localhost"
	r.Header.Set("X-Telegram-Bot-Api-Secret-Token", secretHeader)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

// TestChildWebhookRace guards against the race condition where Telegram delivers
// a deep-link auto-/start to the child webhook immediately after SetWebhook but
// before the UpsertBot transaction fully commits. It verifies that ChildWebhook
// waits for the row to appear rather than immediately returning a 403 Forbidden.
func TestChildWebhookRace(t *testing.T) {
	store := setupStore(t)
	tgSrv := fakeTG(t, map[string]string{
		"getMe":       `{"ok":true,"result":{"id":99,"is_bot":true,"username":"manager_bot","can_manage_bots":true}}`,
		"sendMessage": `{"ok":true,"result":{}}`,
	})

	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tgSrv.URL, "", 14*24*time.Hour)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)

	accountID := "acc-123"
	botSecret := "secret123"

	ct, nonce, _ := sealTGToken(tgTestSecret, "123:VALIDTOKEN")

	// Run the webhook in a goroutine so it blocks waiting for the bot row
	done := make(chan bool)
	go func() {
		update := `{"update_id":1,"message":{"message_id":1,"text":"/start","chat":{"id":123,"type":"private"}}}`
		req := httptest.NewRequest(http.MethodPost, "/tg/bot/"+accountID+"/"+botSecret, bytes.NewBufferString(update))
		req.Header.Set("X-Telegram-Bot-Api-Secret-Token", botSecret)
		rec := httptest.NewRecorder()
		top.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Errorf("ChildWebhook returned %d, want 200 OK", rec.Code)
		}
		done <- true
	}()

	// Simulate the manager webhook's transaction committing shortly after the child webhook arrives
	time.Sleep(150 * time.Millisecond)

	err := store.UpsertBot(context.Background(), cloudstore.TGBot{
		AccountID:     accountID,
		BotID:         123,
		BotUsername:   "test_bot",
		TokenCT:       ct,
		TokenNonce:    nonce,
		Kind:          "managed",
		WebhookSecret: botSecret,
		CreatedAt:     time.Now(),
	})
	if err != nil {
		t.Fatalf("UpsertBot failed: %v", err)
	}

	// Wait for the webhook to finish processing
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ChildWebhook timed out waiting for bot row")
	}
}

// --- med-76c.2 part 2: inbound Confirm/Snooze taps -------------------------

type tapFixture struct {
	store     *cloudstore.Repo
	db        *storedb.DB
	accountID string
	host      string
	session   *http.Cookie
	top       *http.ServeMux
	childPath string
	secret    string
	api       *TelegramAPI
}

// linkedBotTap builds an account whose bot is provisioned and whose chat (12345)
// is linked — the state a Confirm/Snooze tap arrives in.
func linkedBotTap(t *testing.T, tg *recordingTG) tapFixture {
	t.Helper()
	store, db := setupStoreWithDB(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tg.url, "", 14*24*time.Hour)
	if err := tgAPI.Bootstrap(t.Context()); err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	top.Handle("/", router)

	session := registerAndGetSession(t, top, host, claimToken)
	provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil)
	if provRec.Code != http.StatusOK {
		t.Fatalf("provision status = %d", provRec.Code)
	}
	var prov struct {
		Suggested string `json:"suggested_username"`
	}
	if err := json.Unmarshal(provRec.Body.Bytes(), &prov); err != nil {
		t.Fatalf("decode provision: %v", err)
	}
	managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
	update := `{"update_id":1,"message":{"message_id":1,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":909,"username":"` + prov.Suggested + `"}}}}`
	if rec := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, update); rec.Code != http.StatusOK {
		t.Fatalf("manager webhook status = %d", rec.Code)
	}
	bot, err := store.BotByAccount(t.Context(), account.ID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	childPath := "/tg/bot/" + account.ID + "/" + bot.WebhookSecret
	start := `{"update_id":2,"message":{"message_id":1,"text":"/start","chat":{"id":12345,"type":"private"}}}`
	if rec := postWebhook(t, top, childPath, bot.WebhookSecret, start); rec.Code != http.StatusOK {
		t.Fatalf("/start webhook status = %d", rec.Code)
	}

	// Forget the welcome message so tests assert only on what the tap produced.
	tg.mu.Lock()
	tg.mu.sent = nil
	tg.mu.answered = nil
	tg.mu.Unlock()

	return tapFixture{store: store, db: db, accountID: account.ID, host: host, session: session, top: top, childPath: childPath, secret: bot.WebhookSecret, api: tgAPI}
}

// seedSent files the sent row a med tap on slot 1767225600 resolves its
// medication ids from: message 9, the one callbackUpdate taps.
func (f tapFixture) seedSent(t *testing.T, medIDs string) {
	t.Helper()
	if _, err := f.db.ExecContext(t.Context(),
		`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_callback, tg_med_ids, tg_message_id, sent_at_unix) VALUES (?, ?, X'', 'telegram', 's:1767225600', ?, 9, ?)`,
		f.accountID, time.Now().Unix(), medIDs, time.Now().Unix()); err != nil {
		t.Fatalf("seed sent reminder: %v", err)
	}
}

func callbackUpdate(data string, chatID int64) string {
	return `{"update_id":3,"callback_query":{"id":"cbq-1","data":"` + data +
		`","from":{"id":6918132008},"message":{"message_id":9,"chat":{"id":` +
		strconv.FormatInt(chatID, 10) + `,"type":"private"}}}}`
}

// publishInboxKey gives the account a real X25519 inbox key and returns the raw
// private half so the test can open whatever the webhook sealed.
func publishInboxKey(t *testing.T, store *cloudstore.Repo, accountID string) []byte {
	t.Helper()
	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate inbox key: %v", err)
	}
	if err := store.SetAccountInboxPublicKey(t.Context(), accountID, priv.PublicKey().Bytes()); err != nil {
		t.Fatalf("SetAccountInboxPublicKey: %v", err)
	}
	return priv.Bytes()
}

func inboxCount(t *testing.T, store *cloudstore.Repo, accountID string) int {
	t.Helper()
	events, err := store.ListInboxEvents(t.Context(), accountID, 100)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	return len(events)
}

// The happy path: a Confirm tap is sealed to the account's inbox key, queued,
// and the button is answered. The server applies nothing and stores no plaintext.
func TestChildWebhook_CallbackQuerySealsEventToMailbox(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	f.seedSent(t, "1")
	privRaw := publishInboxKey(t, f.store, f.accountID)

	before := time.Now().UTC().Unix()
	rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:confirm", 12345))
	if rec.Code != http.StatusOK {
		t.Fatalf("callback webhook status = %d, body %q", rec.Code, rec.Body.String())
	}

	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("queued %d events, want 1", len(events))
	}
	// Nothing readable is stored: the row must not contain the action in clear.
	if bytes.Contains(events[0].CT, []byte("confirm")) || bytes.Contains(events[0].CT, []byte("intake_slot_action")) {
		t.Fatal("mailbox row contains plaintext")
	}

	opened, err := openInbox(privRaw, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got intakeSlotEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if got.Kind != inboxEventKindIntakeSlot || got.SlotUnix != 1767225600 || got.Action != tgclient.CallbackActionConfirm {
		t.Fatalf("sealed event = %+v", got)
	}
	// The callback's message_id is plumbed through so the drain can edit that
	// message to a receipt and drop its buttons (bug 1). callbackUpdate sends 9.
	if got.MessageID != 9 {
		t.Errorf("message_id = %d, want 9 (plumbed from cq.Message.MessageID)", got.MessageID)
	}
	// The SERVER stamps the tap instant — that is what backdates the intake.
	if got.AtUnix < before || got.AtUnix > time.Now().UTC().Unix()+2 {
		t.Errorf("at_unix = %d, want a server timestamp near now (%d)", got.AtUnix, before)
	}

	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.answered) != 1 || !strings.Contains(tg.mu.answered[0], "cbq-1") {
		t.Fatalf("button not answered: %v", tg.mu.answered)
	}
}

// The Message object is optional on a callback_query. Without it nothing says
// which reminder was tapped: no nil-panic, nothing queued, and the person is told
// (med-f4qe).
func TestChildWebhook_CallbackQueryWithoutMessage(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	f.seedSent(t, "1")
	publishInboxKey(t, f.store, f.accountID)

	// In a private chat the user's id (Bot API CallbackQuery.from) is the chat's id.
	update := `{"update_id":3,"callback_query":{"id":"cbq-nomsg","data":"s:1767225600:confirm","from":{"id":12345}}}`
	if rec := postWebhook(t, f.top, f.childPath, f.secret, update); rec.Code != http.StatusOK {
		t.Fatalf("callback webhook status = %d, body %q", rec.Code, rec.Body.String())
	}
	if n := inboxCount(t, f.store, f.accountID); n != 0 {
		t.Errorf("queued %d events, want 0", n)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.edits) != 0 {
		t.Errorf("edits = %v, want none", tg.mu.edits)
	}
	if len(tg.mu.answered) != 1 || !strings.Contains(tg.mu.answered[0], callbackAckOutOfDate) {
		t.Errorf("answered = %v, want the nothing-added alert", tg.mu.answered)
	}
}

// A med Confirm tap must IMMEDIATELY rewrite the message into static server text
// and drop its buttons, so the user can't re-tap while the client's drain-time
// EditReply is still pending. Zero-knowledge: the new text is a fixed const, not
// a medication name.
func TestChildWebhook_MedConfirmEditsMessageAndClearsButtons(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	f.seedSent(t, "1")
	publishInboxKey(t, f.store, f.accountID)

	rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:confirm", 12345))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}

	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.edits) != 1 {
		t.Fatalf("editMessageText calls = %d, want 1: %v", len(tg.mu.edits), tg.mu.edits)
	}
	edit := tg.mu.edits[0]
	if !strings.Contains(edit, medConfirmEditText) {
		t.Errorf("edit body %q, want confirmed text %q", edit, medConfirmEditText)
	}
	// Buttons are dropped via an empty inline_keyboard.
	if !strings.Contains(edit, `"inline_keyboard":[]`) {
		t.Errorf("edit body %q, want empty inline_keyboard to drop buttons", edit)
	}
}

// A med Snooze tap rewrites the message into the snoozed text (and drops
// buttons) — same immediate-rewrite guarantee as Confirm.
func TestChildWebhook_MedSnoozeEditsMessageWithSnoozedText(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	f.seedSent(t, "1")
	publishInboxKey(t, f.store, f.accountID)

	rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:snooze", 12345))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}

	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.edits) != 1 {
		t.Fatalf("editMessageText calls = %d, want 1: %v", len(tg.mu.edits), tg.mu.edits)
	}
	if !strings.Contains(tg.mu.edits[0], medSnoozeEditText) {
		t.Errorf("edit body %q, want snoozed text %q", tg.mu.edits[0], medSnoozeEditText)
	}
}

// A med Snooze tap schedules a relay-owned re-fire ~1h out for the tapped slot,
// re-using the same "s:<slot>" stem, so the reminder re-arrives even if the PWA
// never reopens. A re-snooze reschedules (cancel+insert) rather than stacking a
// second row. The re-fire carries no ciphertext (the relay stays blind).
func TestChildWebhook_MedSnoozeSchedulesRelayRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	before := time.Now().UTC()
	// The sent reminder, and the repeat the relay armed after it.
	f.seedSent(t, "2,9")
	if err := f.store.RescheduleRelayRefire(t.Context(), f.accountID, before.Add(time.Hour), "Time to take (2)", "s:1767225600", "2,9", 0); err != nil {
		t.Fatalf("seed pending re-fire: %v", err)
	}
	rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:snooze", 12345))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}

	// Look ahead 3h so the ~1h re-fire is due.
	due, err := f.store.DueScheduledPushes(t.Context(), before.Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("scheduled %d re-fires, want 1", len(due))
	}
	rf := due[0]
	if rf.TGCallback != "s:1767225600" {
		t.Errorf("re-fire callback = %q, want the med slot stem", rf.TGCallback)
	}
	if rf.TGText != medRefireText {
		t.Errorf("re-fire text = %q, want the generic fallback %q (no message text present)", rf.TGText, medRefireText)
	}
	if rf.Delivery != cloudstore.DeliveryTelegram {
		t.Errorf("re-fire delivery = %q, want telegram", rf.Delivery)
	}
	// med-kbpf: the snooze re-fire keeps the identity, so a Confirm on it resolves.
	if rf.TGMedIDs != "2,9" {
		t.Errorf("re-fire tg_med_ids = %q, want \"2,9\" carried from the tapped reminder", rf.TGMedIDs)
	}
	if len(rf.CT) != 0 {
		t.Errorf("re-fire must carry no ciphertext (relay stays blind), got %d bytes", len(rf.CT))
	}
	// The snooze re-fire supersedes the tapped (now snoozed-receipt) message so the
	// re-fire deletes it — one live message per chain. callbackUpdate hardcodes 9.
	if rf.SupersedesMessageID != 9 {
		t.Errorf("re-fire supersedes = %d, want the tapped message id 9", rf.SupersedesMessageID)
	}
	if d := rf.FireAt.Sub(before); d < 55*time.Minute || d > 65*time.Minute {
		t.Errorf("re-fire fires in %v, want ~1h", d)
	}

	// A second snooze reschedules the same stem instead of stacking a duplicate.
	if rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:snooze", 12345)); rec.Code != http.StatusOK {
		t.Fatalf("re-snooze status = %d", rec.Code)
	}
	due, err = f.store.DueScheduledPushes(t.Context(), before.Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes after re-snooze: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("after re-snooze scheduled %d re-fires, want 1 (reschedule, not stack)", len(due))
	}
}

// med-kbpf: a med Confirm tap cancels the slot's relay-owned re-fire chain right
// there. The tap is the user's explicit statement and the sealed event now names
// the meds, so the drain no longer has to prove a negative before the nagging
// stops; it re-arms one re-fire (POST /api/telegram/rearm-refire) in the rare
// case a named dose is still PENDING after it applies. The tapped message is
// still rewritten immediately so the buttons go away.
func TestChildWebhook_MedConfirmCancelsRelayRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	f.seedSent(t, "1")
	publishInboxKey(t, f.store, f.accountID)

	// A prior snooze/primary send left a pending re-fire for this slot.
	if err := f.store.InsertRelayRefire(t.Context(), f.accountID, time.Now().Add(time.Hour), "Medication reminder", "s:1767225600"); err != nil {
		t.Fatalf("InsertRelayRefire: %v", err)
	}

	rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:confirm", 12345))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}

	due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("confirm left %d pending re-fires (%+v), want the chain cancelled at tap", len(due), due)
	}

	// The tap is still acked and the buttons still cleared on the spot.
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.edits) != 1 || !strings.Contains(tg.mu.edits[0], medConfirmEditText) {
		t.Errorf("edits = %v, want one confirm rewrite %q", tg.mu.edits, medConfirmEditText)
	}
	if len(tg.mu.answered) != 1 {
		t.Errorf("answerCallbackQuery calls = %d, want 1: %v", len(tg.mu.answered), tg.mu.answered)
	}
}

// The cancel-refire endpoint ends one reminder chain the user satisfied IN THE
// APP (no Telegram tap): it drops the relay-owned pending re-fire AND deletes the
// message still live in the chat. It used to guard on the med "s:" prefix and
// only drop the re-fire — so a workout completed in the PWA left its reminder
// sitting there with Start/Snooze/Skip buttons (med-r3dm). The guard is now
// tgclient.ValidCallbackStem, the same validator that gates what may enter the
// queue: s:/w:/bp:/wt: stems only, no action suffix, no foreign namespace.
func TestCancelRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	ctx := t.Context()
	cancel := func(body string) *httptest.ResponseRecorder {
		t.Helper()
		return doReq(t, f.top, http.MethodPost, "http://"+f.host+"/api/telegram/cancel-refire", f.host, f.session, []byte(body))
	}
	deletes := func() []string {
		t.Helper()
		tg.mu.Lock()
		defer tg.mu.Unlock()
		out := append([]string(nil), tg.mu.deletes...)
		tg.mu.deletes = nil
		return out
	}

	// A med "s:" stem: the pre-med-r3dm behavior (drop the pending re-fire) plus
	// the delete of the message that re-fire was going to supersede.
	if err := f.store.RescheduleRelayRefire(ctx, f.accountID, time.Now().Add(time.Hour), "Medication reminder", "s:1767225600", "2,9", 501); err != nil {
		t.Fatalf("RescheduleRelayRefire: %v", err)
	}
	if rec := cancel(`{"callback":"s:1767225600"}`); rec.Code != http.StatusNoContent {
		t.Fatalf("cancel s: status = %d, body %q", rec.Code, rec.Body.String())
	}
	due, err := f.store.DueScheduledPushes(ctx, time.Now().Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("cancel left %d pending re-fires, want 0", len(due))
	}
	if d := deletes(); len(d) != 1 || !strings.Contains(d[0], "501") {
		t.Fatalf("s: cancel deletes = %v, want one delete of message 501", d)
	}

	// A workout "w:" stem is now accepted, and its message id is the one the
	// relay recorded on the SENT row — no re-fire ever carries it (med-r3dm).
	stem := "w:6:20260720"
	now := time.Now().UTC()
	if err := f.store.ReplaceSchedule(ctx, f.accountID, []cloudstore.ScheduledPushInput{
		{FireAt: now.Add(-time.Minute), Delivery: cloudstore.DeliveryTelegram, TGText: "Workout starting", TGCallback: stem},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}
	pending, err := f.store.DueScheduledPushes(ctx, now)
	if err != nil || len(pending) != 1 {
		t.Fatalf("DueScheduledPushes = %+v, %v; want the seeded workout row", pending, err)
	}
	if err := f.store.MarkPushSent(ctx, pending[0].ID, now, 612); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}
	if rec := cancel(`{"callback":"` + stem + `"}`); rec.Code != http.StatusNoContent {
		t.Fatalf("cancel w: status = %d, body %q", rec.Code, rec.Body.String())
	}
	if d := deletes(); len(d) != 1 || !strings.Contains(d[0], "612") {
		t.Fatalf("w: cancel deletes = %v, want one delete of message 612", d)
	}

	// Nothing on file: still 204, and no deleteMessage is attempted.
	if rec := cancel(`{"callback":"bp:1767225600"}`); rec.Code != http.StatusNoContent {
		t.Errorf("cancel with no message on file = %d, want 204", rec.Code)
	}
	if d := deletes(); len(d) != 0 {
		t.Errorf("cancel with no message on file issued deletes: %v", d)
	}

	// A failing Telegram delete never turns into an error for the client.
	if err := f.store.RescheduleRelayRefire(ctx, f.accountID, time.Now().Add(time.Hour), "Weight reminder", "wt:1767225600", "", 700); err != nil {
		t.Fatalf("RescheduleRelayRefire (wt): %v", err)
	}
	tg.mu.Lock()
	tg.mu.deleteFails = true
	tg.mu.Unlock()
	if rec := cancel(`{"callback":"wt:1767225600"}`); rec.Code != http.StatusNoContent {
		t.Errorf("cancel with a failing TG delete = %d, want 204", rec.Code)
	}
	if d := deletes(); len(d) != 1 {
		t.Errorf("failing delete should still be attempted once, got %v", d)
	}
	tg.mu.Lock()
	tg.mu.deleteFails = false
	tg.mu.Unlock()

	// Garbage, cross-namespace, an already-attached action, and an empty stem are
	// all rejected — a session may only cancel a well-formed stem.
	for _, bad := range []string{
		`{"callback":"w:abc:1"}`,
		`{"callback":"x:1"}`,
		`{"callback":"w:1:20260902:skip"}`,
		`{"callback":"s:1767225600:confirm"}`,
		`{"callback":"nonsense"}`,
		`{"callback":""}`,
		`not json`,
	} {
		if r := cancel(bad); r.Code != http.StatusBadRequest {
			t.Errorf("cancel %q = %d, want 400", bad, r.Code)
		}
	}

	// Unauthenticated.
	if r := doReq(t, f.top, http.MethodPost, "http://"+f.host+"/api/telegram/cancel-refire", f.host, nil, []byte(`{"callback":"s:1"}`)); r.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated cancel = %d, want 401", r.Code)
	}
}

// The zero-knowledge invariant. An account that never unlocked a client has no
// inbox key, so there is nothing to seal to. The tap is DROPPED — never written
// readable — and the user is told to open the app.
func TestChildWebhook_CallbackQueryWithoutInboxKeyDropsRatherThanStorePlaintext(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg) // no publishInboxKey
	f.seedSent(t, "1")

	rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:confirm", 12345))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (a dropped tap is not re-driven)", rec.Code)
	}
	if n := inboxCount(t, f.store, f.accountID); n != 0 {
		t.Fatalf("queued %d events without an inbox key, want 0", n)
	}

	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.answered) != 1 || !strings.Contains(tg.mu.answered[0], "Open the app") {
		t.Fatalf("expected the open-the-app answer, got %v", tg.mu.answered)
	}
}

// Garbage callback_data is answered (so the button stops spinning) and dropped.
func TestChildWebhook_CallbackQueryUnparseableIsAnsweredAndDropped(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	for _, data := range []string{"i:intake-7-1:confirm", "s:abc:confirm", "s:1767225600:detonate", "nonsense"} {
		rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate(data, 12345))
		if rec.Code != http.StatusOK {
			t.Fatalf("data %q: status = %d", data, rec.Code)
		}
	}
	if n := inboxCount(t, f.store, f.accountID); n != 0 {
		t.Fatalf("queued %d events from unparseable data, want 0", n)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.answered) != 4 {
		t.Fatalf("answered %d of 4 taps — a button would spin forever", len(tg.mu.answered))
	}
}

// A tap from a chat that is not the linked one is not this account's user.
func TestChildWebhook_CallbackQueryFromForeignChatIsIgnored(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:confirm", 999))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if n := inboxCount(t, f.store, f.accountID); n != 0 {
		t.Fatalf("queued %d events from a foreign chat, want 0", n)
	}
}

// A linked bot stays with its linked chat (bd med-xmo1): /start from any other
// chat changes nothing and gets one fixed reply; unlinking and setting the bot up
// again is the way to move it. recordingTG's sendMessage mirrors the real Bot API
// contract tgclient.SendMessageReturningID reads (internal/tgclient/tgclient.go:357).
func TestChildWebhook_StartKeepsLinkedChat(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg) // linked to chat 12345
	publishInboxKey(t, f.store, f.accountID)
	ctx := t.Context()
	now := time.Now().UTC()
	const stem = "s:1767225600"
	startFrom := func(chatID string) string {
		return `{"update_id":7,"message":{"message_id":3,"text":"/start hello","chat":{"id":` + chatID + `,"type":"private"}}}`
	}

	// Backdate the link, so a rewritten linked_at_unix (whole seconds) shows.
	if err := f.store.LinkChat(ctx, f.accountID, f.secret, 12345, now.Add(-time.Hour)); err != nil {
		t.Fatalf("LinkChat (backdate): %v", err)
	}
	if err := f.store.ReplaceSchedule(ctx, f.accountID, []cloudstore.ScheduledPushInput{
		{FireAt: now.Add(-time.Minute), Delivery: cloudstore.DeliveryTelegram, TGText: "Time to take", TGCallback: stem},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}
	pending, err := f.store.DueScheduledPushes(ctx, now)
	if err != nil || len(pending) != 1 {
		t.Fatalf("DueScheduledPushes = %+v, %v", pending, err)
	}
	if err := f.store.MarkPushSent(ctx, pending[0].ID, now, 9); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}
	before, err := f.store.BotByAccount(ctx, f.accountID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}

	var logs bytes.Buffer
	captureSlog(t, slog.NewTextHandler(&logs, nil))
	rec := postWebhook(t, f.top, f.childPath, f.secret, startFrom("987654321"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	after, err := f.store.BotByAccount(ctx, f.accountID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	if after.ChatID == nil || *after.ChatID != 12345 || !after.LinkedAt.Equal(*before.LinkedAt) {
		t.Fatalf("link changed: chat %v linked_at %v; want 12345, %v", after.ChatID, after.LinkedAt, before.LinkedAt)
	}
	if id, err := f.store.LastReminderMessageID(ctx, f.accountID, stem); err != nil || id != 9 {
		t.Fatalf("LastReminderMessageID = %d, %v; want 9 kept", id, err)
	}
	if n := inboxCount(t, f.store, f.accountID); n != 0 {
		t.Fatalf("queued %d events, want 0", n)
	}
	var sent struct {
		ChatID int64  `json:"chat_id"`
		Text   string `json:"text"`
	}
	if len(tg.mu.sent) != 1 {
		t.Fatalf("sent %v, want exactly one reply", tg.mu.sent)
	}
	if err := json.Unmarshal([]byte(tg.mu.sent[0]), &sent); err != nil {
		t.Fatalf("decode sent: %v", err)
	}
	if sent.ChatID != 987654321 || sent.Text != linkedElsewhereMessage {
		t.Fatalf("reply = %+v, want the fixed text to the sender", sent)
	}
	if strings.Contains(logs.String(), "987654321") {
		t.Fatalf("the other chat's id was logged: %s", logs.String())
	}

	// The linked chat's own repeat /start still works and keeps the message id.
	if rec := postWebhook(t, f.top, f.childPath, f.secret, startFrom("12345")); rec.Code != http.StatusOK {
		t.Fatalf("repeat /start status = %d", rec.Code)
	}
	if len(tg.mu.sent) != 2 || !strings.Contains(tg.mu.sent[1], welcomeMessage) {
		t.Fatalf("sent %v, want a welcome for the linked chat", tg.mu.sent)
	}
	if id, err := f.store.LastReminderMessageID(ctx, f.accountID, stem); err != nil || id != 9 {
		t.Fatalf("after repeat /start LastReminderMessageID = %d, %v; want 9", id, err)
	}

	// The way the reply describes: Unlink in Settings, set the bot up again.
	if rec := doReq(t, f.top, http.MethodDelete, "http://"+f.host+"/api/telegram", f.host, f.session, nil); rec.Code != http.StatusOK {
		t.Fatalf("unlink status = %d", rec.Code)
	}
	if rec := doReq(t, f.top, http.MethodPost, "http://"+f.host+"/api/telegram/byo", f.host, f.session, []byte(`{"token":"777:GOODTOKEN"}`)); rec.Code != http.StatusOK {
		t.Fatalf("set up again status = %d", rec.Code)
	}
	bot, err := f.store.BotByAccount(ctx, f.accountID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	if rec := postWebhook(t, f.top, "/tg/bot/"+f.accountID+"/"+bot.WebhookSecret, bot.WebhookSecret, startFrom("987654321")); rec.Code != http.StatusOK {
		t.Fatalf("/start after new setup status = %d", rec.Code)
	}
	if bot, err = f.store.BotByAccount(ctx, f.accountID); err != nil || bot.ChatID == nil || *bot.ChatID != 987654321 {
		t.Fatalf("after unlink + new setup bot = %+v, %v; want the new chat linked", bot, err)
	}
}

// A linked bot listens only to its linked chat, an unlinked one only to /start
// and /help (bd med-n9ni). Every update kind goes through the one check. The
// bodies mirror the Bot API's Update object (core.telegram.org/bots/api#update):
// message / edited_message / channel_post, and callback_query, whose message is
// optional and whose from is the user who tapped.
func TestChildWebhook_ListensOnlyToLinkedChat(t *testing.T) {
	const linked, other, group = "12345", "987654321", "-1001234567890"
	message := func(field, rest string) func(string) string {
		return func(id string) string {
			return `{"update_id":8,"` + field + `":{"message_id":4,"from":{"id":987654321},"chat":{"id":` + id + `},` + rest + `}}`
		}
	}
	tap := func(data string) func(string) string {
		return func(id string) string {
			return `{"update_id":8,"callback_query":{"id":"cbq-k","data":"` + data + `","from":{"id":987654321},"message":{"message_id":9,"chat":{"id":` + id + `}}}}`
		}
	}
	oldTap := func(data string) func(string) string {
		return func(id string) string {
			return `{"update_id":8,"callback_query":{"id":"cbq-k","data":"` + data + `","from":{"id":` + id + `}}}`
		}
	}
	const photo = `"photo":[{"file_id":"large","file_size":9000,"width":900,"height":900}]`
	const nxkDoc = `"document":{"file_id":"NXKFILE","file_name":"export.nxk","file_size":1024}`
	kinds := []struct {
		name     string
		update   func(id string) string
		sent     int // replies to another chat of a linked bot
		answered int // answers to a tap that is not accepted
		queued   int // events sealed when it comes from the linked chat
	}{
		{"command", message("message", `"text":"/bp 128 84"`), 1, 0, 1},
		{"text", message("message", `"text":"felt dizzy"`), 1, 0, 1},
		{"photo", message("message", photo), 1, 0, 1},
		{"photo with a command as caption", message("message", photo+`,"caption":"/start"`), 1, 0, 1},
		{"album photo", message("message", `"media_group_id":"13",`+photo), 1, 0, 1},
		// The fake serves no real backup here, so the linked chat queues nothing;
		// TestChildWebhook_NXKDocumentSealsVitalsToMailbox covers the import.
		{"nxk document", message("message", nxkDoc), 1, 0, 0},
		{"edited message", message("edited_message", `"text":"/bp 128 84"`), 0, 0, 0},
		{"channel post", message("channel_post", `"text":"/bp 128 84"`), 0, 0, 0},
		{"med tap", tap("s:1767225600:confirm"), 0, 1, 1},
		// Nothing says which reminder it was (med-f4qe).
		{"med tap without message", oldTap("s:1767225600:confirm"), 0, 1, 0},
		{"workout tap", tap("w:6:20260720:snooze1h"), 0, 1, 1},
		{"workout tap without message", oldTap("w:6:20260720:snooze1h"), 0, 1, 1},
		{"measure tap", tap("bp:1767225600:skip"), 0, 1, 1},
		{"measure tap without message", oldTap("bp:1767225600:skip"), 0, 1, 1},
	}
	for _, k := range kinds {
		t.Run(k.name, func(t *testing.T) {
			tg := newRecordingTG(t)
			f := linkedBotTap(t, tg) // linked to chat 12345
			f.seedSent(t, "1")
			publishInboxKey(t, f.store, f.accountID)
			var logs bytes.Buffer
			captureSlog(t, slog.NewTextHandler(&logs, nil))

			// declined posts the update and checks that only the fixed answer came of it.
			declined := func(state, id string, wantSent int) {
				t.Helper()
				logs.Reset()
				tg.mu.Lock()
				tg.mu.sent, tg.mu.answered, tg.mu.edits, tg.mu.getFiles = nil, nil, nil, 0
				tg.mu.Unlock()
				if rec := postWebhook(t, f.top, f.childPath, f.secret, k.update(id)); rec.Code != http.StatusOK {
					t.Fatalf("%s: status = %d, want 200", state, rec.Code)
				}
				if n := inboxCount(t, f.store, f.accountID); n != 0 {
					t.Errorf("%s: queued %d events, want 0", state, n)
				}
				if due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour)); err != nil || len(due) != 0 {
					t.Errorf("%s: scheduled %d re-fires (%v), want 0", state, len(due), err)
				}
				tg.mu.Lock()
				defer tg.mu.Unlock()
				if tg.mu.getFiles != 0 || len(tg.mu.edits) != 0 {
					t.Errorf("%s: getFile calls = %d, edits = %v; want none", state, tg.mu.getFiles, tg.mu.edits)
				}
				if len(tg.mu.sent) != wantSent || len(tg.mu.answered) != k.answered {
					t.Fatalf("%s: sent %v, answered %v; want %d and %d", state, tg.mu.sent, tg.mu.answered, wantSent, k.answered)
				}
				for _, s := range tg.mu.sent {
					var got struct {
						ChatID json.Number `json:"chat_id"`
						Text   string      `json:"text"`
					}
					if err := json.Unmarshal([]byte(s), &got); err != nil || got.ChatID.String() != id || got.Text != linkedElsewhereMessage {
						t.Errorf("%s: reply = %s (%v), want the fixed text to the sender", state, s, err)
					}
				}
				for _, a := range tg.mu.answered {
					if !strings.Contains(a, callbackAckUnknown) {
						t.Errorf("%s: tap answered with %s, want the fixed text", state, a)
					}
				}
				for _, leak := range []string{other, group, "128 84", "dizzy"} {
					if strings.Contains(logs.String(), leak) {
						t.Errorf("%s: log contains %q: %s", state, leak, logs.String())
					}
				}
			}

			declined("another chat", other, k.sent)
			if _, err := f.db.ExecContext(t.Context(), `UPDATE tg_bots SET chat_id = NULL, linked_at_unix = NULL`); err != nil {
				t.Fatalf("clear link: %v", err)
			}
			declined("no chat linked", other, 0)

			// The linked chat: every kind works as before.
			if err := f.store.LinkChat(t.Context(), f.accountID, f.secret, 12345, time.Now().UTC()); err != nil {
				t.Fatalf("LinkChat: %v", err)
			}
			f.seedSent(t, "1") // sent since: linking forgets earlier message ids
			if rec := postWebhook(t, f.top, f.childPath, f.secret, k.update(linked)); rec.Code != http.StatusOK {
				t.Fatalf("linked chat: status = %d", rec.Code)
			}
			if n := inboxCount(t, f.store, f.accountID); n != k.queued {
				t.Errorf("linked chat: queued %d events, want %d", n, k.queued)
			}
			if strings.HasPrefix(k.name, "nxk") && tg.mu.getFiles != 1 {
				t.Errorf("linked chat: getFile calls = %d, want 1", tg.mu.getFiles)
			}
		})
	}

	// A bot linked in a group: chat.id is the group's, from.id the member's.
	t.Run("linked group", func(t *testing.T) {
		tg := newRecordingTG(t)
		f := linkedBotTap(t, tg)
		publishInboxKey(t, f.store, f.accountID)
		if _, err := f.db.ExecContext(t.Context(), `UPDATE tg_bots SET chat_id = NULL, linked_at_unix = NULL`); err != nil {
			t.Fatalf("clear link: %v", err)
		}
		for i, u := range []string{
			message("message", `"text":"/start@mt_child_bot"`)(group),
			message("message", `"text":"/bp@mt_child_bot 128 84"`)(group),
			tap("s:1767225600:confirm")(group),
			oldTap("s:1767225600:confirm")(other), // no chat to compare: not accepted
		} {
			if rec := postWebhook(t, f.top, f.childPath, f.secret, u); rec.Code != http.StatusOK {
				t.Fatalf("update %d: status = %d", i, rec.Code)
			}
			if i == 0 {
				f.seedSent(t, "1") // sent since the /start linked the group
			}
		}
		if n := inboxCount(t, f.store, f.accountID); n != 2 {
			t.Fatalf("queued %d events, want 2 (the command and the tap in the group)", n)
		}
	})
}

// A /start whose bot changes while it is being handled: the store decides, not
// the row read at the start. duringBody runs after the secret check, while the
// request body is read.
func TestChildWebhook_StartWhileBotChanges(t *testing.T) {
	setup := func(t *testing.T) (*recordingTG, tapFixture) {
		tg := newRecordingTG(t)
		f := linkedBotTap(t, tg)
		if _, err := f.db.ExecContext(t.Context(), `UPDATE tg_bots SET chat_id = NULL, linked_at_unix = NULL`); err != nil {
			t.Fatalf("clear link: %v", err)
		}
		return tg, f
	}
	start := func(t *testing.T, f tapFixture, duringBody func()) {
		t.Helper()
		body := io.MultiReader(readerFunc(func([]byte) (int, error) { duringBody(); return 0, io.EOF }),
			strings.NewReader(`{"update_id":7,"message":{"message_id":3,"text":"/start","chat":{"id":987654321,"type":"private"}}}`))
		r := httptest.NewRequest(http.MethodPost, "http://localhost"+f.childPath, body)
		r.Header.Set("X-Telegram-Bot-Api-Secret-Token", f.secret)
		rec := httptest.NewRecorder()
		f.top.ServeHTTP(rec, r)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
	}

	t.Run("another chat linked first", func(t *testing.T) {
		tg, f := setup(t)
		start(t, f, func() {
			if err := f.store.LinkChat(t.Context(), f.accountID, f.secret, 12345, time.Now().UTC()); err != nil {
				t.Errorf("LinkChat: %v", err)
			}
		})
		if bot, err := f.store.BotByAccount(t.Context(), f.accountID); err != nil || bot.ChatID == nil || *bot.ChatID != 12345 {
			t.Fatalf("bot = %+v, %v; want chat 12345 kept", bot, err)
		}
		if len(tg.mu.sent) != 1 || !strings.Contains(tg.mu.sent[0], "already connected") {
			t.Fatalf("sent %v, want the fixed reply", tg.mu.sent)
		}
	})
	t.Run("set up anew", func(t *testing.T) {
		tg, f := setup(t)
		start(t, f, func() {
			bot, err := f.store.BotByAccount(t.Context(), f.accountID)
			if err != nil {
				t.Errorf("BotByAccount: %v", err)
				return
			}
			bot.WebhookSecret = "new-setup"
			if err := f.store.UpsertBot(t.Context(), *bot); err != nil {
				t.Errorf("UpsertBot: %v", err)
			}
		})
		if bot, err := f.store.BotByAccount(t.Context(), f.accountID); err != nil || bot.ChatID != nil {
			t.Fatalf("bot = %+v, %v; want the new setup unlinked", bot, err)
		}
		if len(tg.mu.sent) != 0 {
			t.Fatalf("sent %v, want nothing", tg.mu.sent)
		}
	})
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// Re-delivery of the same tap queues a second event. That is fine — the client's
// apply is idempotent — but it must never be lost, and it must never 500.
func TestChildWebhook_CallbackQueryRedeliveryQueuesAgainAndStays200(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	f.seedSent(t, "1")
	publishInboxKey(t, f.store, f.accountID)

	body := callbackUpdate("s:1767225600:snooze", 12345)
	for i := 0; i < 2; i++ {
		if rec := postWebhook(t, f.top, f.childPath, f.secret, body); rec.Code != http.StatusOK {
			t.Fatalf("delivery %d: status = %d", i, rec.Code)
		}
	}
	if n := inboxCount(t, f.store, f.accountID); n != 2 {
		t.Fatalf("queued %d events, want 2 (at-least-once; the client converges)", n)
	}
}

// --- med-eas.70: workout snooze/skip taps + relay re-fire -------------------

// workoutCallbackUpdate builds a callback_query in the workout ("w:") namespace,
// carrying message text so the re-fire copy path has something cleartext to copy.
func workoutCallbackUpdate(data string, chatID int64, text string) string {
	return `{"update_id":3,"callback_query":{"id":"cbq-w","data":"` + data +
		`","from":{"id":6918132008},"message":{"message_id":9,"text":` + strconv.Quote(text) +
		`,"chat":{"id":` + strconv.FormatInt(chatID, 10) + `,"type":"private"}}}}`
}

// A workout reminder renders exactly the three action buttons with their
// namespaced callback_data — and none of the med Confirm/Snooze pair.
func TestSendReminder_WorkoutRendersThreeButtons(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)

	if _, err := f.api.SendReminder(t.Context(), f.accountID, "Leg day — time to train", "w:6:20260720"); err != nil {
		t.Fatalf("SendReminder: %v", err)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.sent) != 1 {
		t.Fatalf("sent %d messages, want 1", len(tg.mu.sent))
	}
	body := tg.mu.sent[0]
	for _, want := range []string{"w:6:20260720:snooze1h", "w:6:20260720:snooze2h", "w:6:20260720:skip", "Snooze 1h", "Snooze 2h", "Skip"} {
		if !strings.Contains(body, want) {
			t.Errorf("workout reminder missing %q: %s", want, body)
		}
	}
	if strings.Contains(body, ":confirm") || strings.Contains(body, "Confirm") {
		t.Errorf("workout reminder must not carry the med Confirm button: %s", body)
	}
}

// A Snooze 1h tap seals a workout_session_action event AND schedules a
// relay-owned re-fire ~1h later, copying the message text and re-using the same
// "w:" stem. The re-fire row carries no ciphertext (the relay stays blind).
func TestChildWebhook_WorkoutSnoozeSealsEventAndSchedulesRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	privRaw := publishInboxKey(t, f.store, f.accountID)

	before := time.Now().UTC()
	rec := postWebhook(t, f.top, f.childPath, f.secret, workoutCallbackUpdate("w:6:20260720:snooze1h", 12345, "Leg day — time to train"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}

	// Sealed session-reconciliation event.
	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("queued %d events, want 1", len(events))
	}
	if bytes.Contains(events[0].CT, []byte("snooze1h")) || bytes.Contains(events[0].CT, []byte("workout_session_action")) {
		t.Fatal("mailbox row contains plaintext")
	}
	opened, err := openInbox(privRaw, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got workoutSessionEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if got.Kind != inboxEventKindWorkoutSession || got.GroupID != 6 || got.Date != "2026-07-20" || got.Action != tgclient.CallbackActionSnooze1h || got.MessageID != 9 {
		t.Fatalf("sealed event = %+v", got)
	}

	// Relay re-fire scheduled ~1h out. Look ahead 3h so the row is due.
	due, err := f.store.DueScheduledPushes(t.Context(), before.Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("scheduled %d re-fires, want 1", len(due))
	}
	rf := due[0]
	if rf.TGCallback != "w:6:20260720" {
		t.Errorf("re-fire callback = %q, want the same workout stem", rf.TGCallback)
	}
	if rf.TGText != "Leg day — time to train" {
		t.Errorf("re-fire text = %q, want the original message text copied", rf.TGText)
	}
	if rf.Delivery != cloudstore.DeliveryTelegram {
		t.Errorf("re-fire delivery = %q, want telegram", rf.Delivery)
	}
	if len(rf.CT) != 0 {
		t.Errorf("re-fire must carry no ciphertext (relay stays blind), got %d bytes", len(rf.CT))
	}
	// Fires ~1h out, not immediately and not 2h.
	if d := rf.FireAt.Sub(before); d < 55*time.Minute || d > 65*time.Minute {
		t.Errorf("re-fire fires in %v, want ~1h", d)
	}
}

// A 2h snooze schedules the re-fire ~2h out.
func TestChildWebhook_WorkoutSnooze2hSchedulesRefireTwoHoursOut(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	before := time.Now().UTC()
	if rec := postWebhook(t, f.top, f.childPath, f.secret, workoutCallbackUpdate("w:6:20260720:snooze2h", 12345, "x")); rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	due, err := f.store.DueScheduledPushes(t.Context(), before.Add(4*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("scheduled %d re-fires, want 1", len(due))
	}
	if d := due[0].FireAt.Sub(before); d < 115*time.Minute || d > 125*time.Minute {
		t.Errorf("re-fire fires in %v, want ~2h", d)
	}
}

// A Skip tap seals the session event AND cancels any pending re-fire for that
// same session, so a snoozed workout that is later skipped stops re-arriving.
func TestChildWebhook_WorkoutSkipSealsEventAndCancelsRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	privRaw := publishInboxKey(t, f.store, f.accountID)

	// Pre-seed a pending re-fire for this session, as a prior snooze would have.
	if err := f.store.InsertRelayRefire(t.Context(), f.accountID, time.Now().Add(time.Hour), "Leg day", "w:6:20260720"); err != nil {
		t.Fatalf("InsertRelayRefire: %v", err)
	}

	rec := postWebhook(t, f.top, f.childPath, f.secret, workoutCallbackUpdate("w:6:20260720:skip", 12345, "Leg day"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}

	// Event sealed with the skip action.
	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("queued %d events, want 1", len(events))
	}
	opened, err := openInbox(privRaw, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got workoutSessionEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if got.Action != tgclient.CallbackActionSkip || got.GroupID != 6 || got.Date != "2026-07-20" {
		t.Fatalf("sealed event = %+v", got)
	}

	// The pending re-fire is gone.
	due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("skip left %d pending re-fires, want 0", len(due))
	}
}

// Telegram omits the Message for an old reminder; a snooze tap must still
// schedule a re-fire, falling back to the generic text (no vault read).
func TestChildWebhook_WorkoutSnoozeWithoutMessageUsesGenericText(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	// callback_query with NO "message" field (cq.Message == nil).
	update := `{"update_id":3,"callback_query":{"id":"cbq-w","data":"w:6:20260720:snooze1h","from":{"id":12345}}}`
	if rec := postWebhook(t, f.top, f.childPath, f.secret, update); rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("scheduled %d re-fires, want 1", len(due))
	}
	if due[0].TGText != workoutRefireText {
		t.Errorf("re-fire text = %q, want the generic fallback %q", due[0].TGText, workoutRefireText)
	}
}

// Without an inbox key there is no client that could ever reconcile the session,
// so a workout tap is dropped AND schedules no re-fire.
func TestChildWebhook_WorkoutTapWithoutInboxKeyDropsAndSchedulesNoRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg) // no publishInboxKey

	if rec := postWebhook(t, f.top, f.childPath, f.secret, workoutCallbackUpdate("w:6:20260720:snooze1h", 12345, "Leg day")); rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	if n := inboxCount(t, f.store, f.accountID); n != 0 {
		t.Fatalf("queued %d events without an inbox key, want 0", n)
	}
	due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("scheduled %d re-fires without a key, want 0", len(due))
	}
}

// A workout Snooze tap now rewrites the message into static text and drops its
// buttons (med-eas.75), in addition to the toast + re-fire it already did.
func TestChildWebhook_WorkoutSnoozeRewritesMessage(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	if rec := postWebhook(t, f.top, f.childPath, f.secret, workoutCallbackUpdate("w:6:20260720:snooze1h", 12345, "Leg day")); rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.edits) != 1 {
		t.Fatalf("editMessageText calls = %d, want 1: %v", len(tg.mu.edits), tg.mu.edits)
	}
	if !strings.Contains(tg.mu.edits[0], workoutSnoozeEditText) {
		t.Errorf("edit body %q, want snoozed text %q", tg.mu.edits[0], workoutSnoozeEditText)
	}
}

// A workout Skip tap rewrites the message with the shared skip text.
func TestChildWebhook_WorkoutSkipRewritesMessage(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	if rec := postWebhook(t, f.top, f.childPath, f.secret, workoutCallbackUpdate("w:6:20260720:skip", 12345, "Leg day")); rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.edits) != 1 || !strings.Contains(tg.mu.edits[0], reminderSkipEditText) {
		t.Fatalf("edits = %v, want one containing %q", tg.mu.edits, reminderSkipEditText)
	}
}

// measureCallbackUpdate builds a callback_query in the BP/weight ("bp:"/"wt:")
// namespace, carrying message text for the re-fire copy path.
func measureCallbackUpdate(data string, chatID int64, text string) string {
	return `{"update_id":3,"callback_query":{"id":"cbq-m","data":"` + data +
		`","from":{"id":6918132008},"message":{"message_id":9,"text":` + strconv.Quote(text) +
		`,"chat":{"id":` + strconv.FormatInt(chatID, 10) + `,"type":"private"}}}}`
}

// A BP Snooze 1h tap seals a measure_reminder_action event AND schedules a
// relay-owned re-fire ~1h out that carries no ciphertext (relay stays blind),
// and rewrites the message.
func TestChildWebhook_MeasureSnoozeSealsEventAndSchedulesRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	privRaw := publishInboxKey(t, f.store, f.accountID)

	before := time.Now().UTC()
	rec := postWebhook(t, f.top, f.childPath, f.secret, measureCallbackUpdate("bp:1721550000:snooze1h", 12345, "Time to check your BP"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}

	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("queued %d events, want 1", len(events))
	}
	if bytes.Contains(events[0].CT, []byte("snooze")) || bytes.Contains(events[0].CT, []byte("measure_reminder_action")) {
		t.Fatal("mailbox row contains plaintext")
	}
	opened, err := openInbox(privRaw, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got measureReminderEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if got.Kind != inboxEventKindMeasureReminder || got.Measure != "bp" || got.Action != "snooze" || got.MessageID != 9 || got.SlotUnix != 1721550000 {
		t.Fatalf("sealed event = %+v", got)
	}

	due, err := f.store.DueScheduledPushes(t.Context(), before.Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("scheduled %d re-fires, want 1", len(due))
	}
	rf := due[0]
	if rf.TGCallback != "bp:1721550000" {
		t.Errorf("re-fire callback = %q, want the same measure stem", rf.TGCallback)
	}
	if len(rf.CT) != 0 {
		t.Errorf("re-fire must carry no ciphertext (relay stays blind), got %d bytes", len(rf.CT))
	}
	if d := rf.FireAt.Sub(before); d < 55*time.Minute || d > 65*time.Minute {
		t.Errorf("re-fire fires in %v, want ~1h", d)
	}

	tg.mu.Lock()
	edits := append([]string(nil), tg.mu.edits...)
	tg.mu.Unlock()
	if len(edits) != 1 || !strings.Contains(edits[0], measureSnoozeEditText) {
		t.Fatalf("edits = %v, want one containing %q", edits, measureSnoozeEditText)
	}
}

// A weight Skip tap seals the event AND cancels any pending re-fire for the same
// stem, then rewrites the message.
func TestChildWebhook_MeasureSkipCancelsRefire(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	privRaw := publishInboxKey(t, f.store, f.accountID)

	if err := f.store.InsertRelayRefire(t.Context(), f.accountID, time.Now().Add(time.Hour), "Weigh in", "wt:1721550000"); err != nil {
		t.Fatalf("InsertRelayRefire: %v", err)
	}

	rec := postWebhook(t, f.top, f.childPath, f.secret, measureCallbackUpdate("wt:1721550000:skip", 12345, "Weigh in"))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}

	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("queued %d events, want 1", len(events))
	}
	opened, err := openInbox(privRaw, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got measureReminderEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if got.Measure != "weight" || got.Action != "skip" || got.SlotUnix != 1721550000 {
		t.Fatalf("sealed event = %+v", got)
	}

	due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("skip left %d pending re-fires, want 0", len(due))
	}

	tg.mu.Lock()
	edits := append([]string(nil), tg.mu.edits...)
	tg.mu.Unlock()
	if len(edits) != 1 || !strings.Contains(edits[0], reminderSkipEditText) {
		t.Fatalf("edits = %v, want one containing %q", edits, reminderSkipEditText)
	}
}

// bd med-inf4.23: a BP Skip seals the slot of the tapped button (the stem of
// its callback_data) so the drain mutes that slot, not the one the tap time
// falls in.
func TestChildWebhook_MeasureSkipSealsTappedSlot(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	privRaw := publishInboxKey(t, f.store, f.accountID)

	if rec := postWebhook(t, f.top, f.childPath, f.secret, measureCallbackUpdate("bp:1721460000:skip", 12345, "Time to check your BP")); rec.Code != http.StatusOK {
		t.Fatalf("status = %d", rec.Code)
	}
	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil || len(events) != 1 {
		t.Fatalf("ListInboxEvents = %d events, err %v; want 1", len(events), err)
	}
	opened, err := openInbox(privRaw, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got measureReminderEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if got.Measure != "bp" || got.Action != "skip" || got.SlotUnix != 1721460000 {
		t.Fatalf("sealed event = %+v, want bp skip with slot_unix 1721460000", got)
	}
	if !bytes.Contains(opened, []byte(`"slot_unix":1721460000`)) {
		t.Fatalf("sealed JSON %s lacks slot_unix", opened)
	}
}

// A BP reminder renders 🌐 Open (deep link to ?tab=bp) + Snooze 1h + Skip, and
// none of the med Confirm pair. The Open button carries a url (not
// callback_data) pointing at the account's own subdomain.
func TestSendReminder_MeasureRendersOpenURLAndButtons(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)

	sub, err := f.store.SubdomainByAccount(t.Context(), f.accountID)
	if err != nil {
		t.Fatalf("SubdomainByAccount: %v", err)
	}
	if _, err := f.api.SendReminder(t.Context(), f.accountID, "Time to check your BP", "bp:1721550000"); err != nil {
		t.Fatalf("SendReminder: %v", err)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.sent) != 1 {
		t.Fatalf("sent %d messages, want 1", len(tg.mu.sent))
	}
	body := tg.mu.sent[0]
	wantURL := "https://" + sub + ".localhost/?tab=bp"
	for _, want := range []string{wantURL, "bp:1721550000:snooze1h", "bp:1721550000:skip", "Snooze 1h", "Skip", "Open"} {
		if !strings.Contains(body, want) {
			t.Errorf("BP reminder missing %q: %s", want, body)
		}
	}
	if strings.Contains(body, ":confirm") || strings.Contains(body, "Confirm") {
		t.Errorf("BP reminder must not carry the med Confirm button: %s", body)
	}
	// weight stem routes to ?tab=weight.
	if !strings.Contains(f.api.reminderDeepLink(t.Context(), f.accountID, "weight"), "?tab=weight") {
		t.Error("weight deep link should target ?tab=weight")
	}
}

// A tracker reminder ("tr:" stem, med-1vy5.5) renders only 🌐 Open to ?tab=today:
// no callback_data buttons, so there is no tap to handle.
func TestSendReminder_TrackerRendersOpenTodayOnly(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)

	sub, err := f.store.SubdomainByAccount(t.Context(), f.accountID)
	if err != nil {
		t.Fatalf("SubdomainByAccount: %v", err)
	}
	if _, err := f.api.SendReminder(t.Context(), f.accountID, "Water: 5/8 today", "tr:1721550000"); err != nil {
		t.Fatalf("SendReminder: %v", err)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.sent) != 1 {
		t.Fatalf("sent %d messages, want 1", len(tg.mu.sent))
	}
	body := tg.mu.sent[0]
	if want := "https://" + sub + ".localhost/?tab=today"; !strings.Contains(body, want) {
		t.Errorf("tracker reminder missing %q: %s", want, body)
	}
	if strings.Contains(body, "callback_data") {
		t.Errorf("tracker reminder must carry no callback buttons: %s", body)
	}
}

// A workout reminder now prepends a ▶️ Start deep-link (url) button to ?tab=workouts.
func TestSendReminder_WorkoutIncludesStartURL(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)

	sub, err := f.store.SubdomainByAccount(t.Context(), f.accountID)
	if err != nil {
		t.Fatalf("SubdomainByAccount: %v", err)
	}
	if _, err := f.api.SendReminder(t.Context(), f.accountID, "Leg day", "w:6:20260720"); err != nil {
		t.Fatalf("SendReminder: %v", err)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	body := tg.mu.sent[0]
	if !strings.Contains(body, "https://"+sub+".localhost/?tab=workouts") {
		t.Errorf("workout reminder missing Start deep-link: %s", body)
	}
	if !strings.Contains(body, "Start") {
		t.Errorf("workout reminder missing Start label: %s", body)
	}
}

// TestChildWebhook_HelpAndUnknownCommands (bd med-26y): before this, the child
// webhook answered only /start and CallbackQuery — every other message hit a
// silent 200. /help therefore did nothing, and the autocomplete menu stayed
// empty until the user's first /start (setMyCommands lived inside that branch).
// TestHelpAdvertisesSupportedChatCommands pins that /help lists /food (a real
// chat command since bd med-eas.29.4 — sealed by the relay, AI-parsed on an
// unlocked client) and /workout (bd med-eas.29.5 — a structured "I did a
// workout" log applied through the shared workout domain at drain time).
func TestHelpAdvertisesSupportedChatCommands(t *testing.T) {
	for _, cmd := range []string{"/food", "/workout"} {
		if !strings.Contains(helpMessage, cmd) {
			t.Errorf("helpMessage should advertise %s, a supported chat command: %q", cmd, helpMessage)
		}
	}
}

func TestChildWebhook_HelpAndUnknownCommands(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	tg := newRecordingTG(t)
	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tg.url, "", 14*24*time.Hour)
	if err := tgAPI.Bootstrap(t.Context()); err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	top.Handle("/", router)

	session := registerAndGetSession(t, top, host, claimToken)
	provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil)
	if provRec.Code != http.StatusOK {
		t.Fatalf("provision status = %d", provRec.Code)
	}
	var prov struct {
		Suggested string `json:"suggested_username"`
	}
	json.Unmarshal(provRec.Body.Bytes(), &prov)
	managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
	update := `{"update_id":1,"message":{"message_id":1,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":909,"username":"` + prov.Suggested + `"}}}}`
	if whRec := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, update); whRec.Code != http.StatusOK {
		t.Fatalf("manager webhook status = %d", whRec.Code)
	}

	// Commands are registered at MINT — before any /start has been sent, so
	// Telegram autocomplete is populated the moment the user opens the chat.
	tg.mu.Lock()
	minted := append([]string(nil), tg.mu.commands...)
	tg.mu.Unlock()
	if len(minted) != 1 {
		t.Fatalf("setMyCommands calls at mint = %d, want 1: %v", len(minted), minted)
	}
	for _, want := range []string{`"start"`, `"help"`} {
		if !strings.Contains(minted[0], want) {
			t.Errorf("mint-time command menu missing %s: %s", want, minted[0])
		}
	}

	bot, err := store.BotByAccount(t.Context(), account.ID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	childPath := "/tg/bot/" + account.ID + "/" + bot.WebhookSecret

	sentSince := func(n int) []string {
		tg.mu.Lock()
		defer tg.mu.Unlock()
		return append([]string(nil), tg.mu.sent[n:]...)
	}

	// /help is answered WITHOUT a prior /start — it reads no vault data and
	// needs no linked chat.
	if rec := postWebhook(t, top, childPath, bot.WebhookSecret,
		`{"update_id":2,"message":{"message_id":1,"text":"/help","chat":{"id":777,"type":"private"}}}`); rec.Code != http.StatusOK {
		t.Fatalf("/help status = %d", rec.Code)
	}
	sent := sentSince(0)
	if len(sent) != 1 || !strings.Contains(sent[0], "/start") || !strings.Contains(sent[0], "777") {
		t.Fatalf("/help reply not sent to chat 777: %v", sent)
	}

	// "/help@some_bot" (group form) resolves to the same command.
	if rec := postWebhook(t, top, childPath, bot.WebhookSecret,
		`{"update_id":3,"message":{"message_id":2,"text":"/help@mt_child_bot","chat":{"id":777,"type":"private"}}}`); rec.Code != http.StatusOK {
		t.Fatalf("/help@bot status = %d", rec.Code)
	}
	if got := sentSince(1); len(got) != 1 || !strings.Contains(got[0], "/start") {
		t.Fatalf("/help@bot did not produce the help reply: %v", got)
	}

	// Everything below needs a linked chat (bd med-n9ni).
	if rec := postWebhook(t, top, childPath, bot.WebhookSecret,
		`{"update_id":31,"message":{"message_id":21,"text":"/start","chat":{"id":777,"type":"private"}}}`); rec.Code != http.StatusOK {
		t.Fatalf("/start status = %d", rec.Code)
	}

	// An unknown command is answered, not silently dropped. Since med-eas.29.2
	// the relay may NOT tell /bogus from /bp (that would mean reading the
	// command surface of a message it must not understand), so it tries to seal
	// it. This account has published no inbox key, so the event is DROPPED —
	// never stored in the clear — and the user is told how to fix that.
	if rec := postWebhook(t, top, childPath, bot.WebhookSecret,
		`{"update_id":4,"message":{"message_id":3,"text":"/bogus","chat":{"id":777,"type":"private"}}}`); rec.Code != http.StatusOK {
		t.Fatalf("/bogus status = %d", rec.Code)
	}
	if got := sentSince(3); len(got) != 1 || !strings.Contains(got[0], "finish setting up") {
		t.Fatalf("unknown command not answered: %v", got)
	}

	// Free text is now sealed for the drain-time AI agent (bd med-vcv.2), the
	// same as an unknown command — the relay still parses nothing. This account
	// has published no inbox key, so it too is DROPPED and the user is told how
	// to fix that (rather than silently ignored, as before med-vcv.2).
	if rec := postWebhook(t, top, childPath, bot.WebhookSecret,
		`{"update_id":5,"message":{"message_id":4,"text":"I ate two eggs","chat":{"id":777,"type":"private"}}}`); rec.Code != http.StatusOK {
		t.Fatalf("free text status = %d", rec.Code)
	}
	if got := sentSince(4); len(got) != 1 || !strings.Contains(got[0], "finish setting up") {
		t.Fatalf("free text not routed to the mailbox: %v", got)
	}
}

func TestBotCommand(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"/start", "/start"},
		{"/help", "/help"},
		{"/Help", "/help"},
		{"/help@mt_child_bot", "/help"},
		{"/start deep-link-payload", "/start"},
		{"I ate two eggs", ""},
		{"", ""},
		{"/", "/"},
	} {
		if got := botCommand(tc.in); got != tc.want {
			t.Errorf("botCommand(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// tgCommandFixture links a bot AND publishes an inbox key, so sealCommand has
// somewhere to put events. Returns the child webhook path and the X25519
// private key the "client" uses to open what the relay sealed.
func tgCommandFixture(t *testing.T) (http.Handler, *recordingTG, string, string, *http.Cookie, string, *ecdh.PrivateKey) {
	top, tg, host, childPath, session, accountID, priv, _ := tgCommandFixtureAPI(t)
	return top, tg, host, childPath, session, accountID, priv
}

// tgCommandFixtureAPI is tgCommandFixture plus the *TelegramAPI itself, for
// tests that call reminder-send/delete methods directly (DeleteReminder).
func tgCommandFixtureAPI(t *testing.T) (http.Handler, *recordingTG, string, string, *http.Cookie, string, *ecdh.PrivateKey, *TelegramAPI) {
	t.Helper()
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	tg := newRecordingTG(t)
	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	inboxAPI := NewInboxAPI(store, tgTestSecret)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tg.url, "", 14*24*time.Hour)
	if err := tgAPI.Bootstrap(t.Context()); err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	inboxAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	top.Handle("/", router)

	session := registerAndGetSession(t, top, host, claimToken)

	provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil)
	if provRec.Code != http.StatusOK {
		t.Fatalf("provision status = %d", provRec.Code)
	}
	var prov struct {
		Suggested string `json:"suggested_username"`
	}
	json.Unmarshal(provRec.Body.Bytes(), &prov)
	managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
	update := `{"update_id":1,"message":{"message_id":1,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":909,"username":"` + prov.Suggested + `"}}}}`
	if whRec := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, update); whRec.Code != http.StatusOK {
		t.Fatalf("manager webhook status = %d", whRec.Code)
	}
	bot, err := store.BotByAccount(t.Context(), account.ID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	// /start links the chat, which EditReply needs (it takes the chat from the
	// bot row, never from the request).
	startBody := `{"update_id":2,"message":{"message_id":2,"text":"/start","chat":{"id":12345,"type":"private"}}}`
	if rec := postWebhook(t, top, "/tg/bot/"+account.ID+"/"+bot.WebhookSecret, bot.WebhookSecret, startBody); rec.Code != http.StatusOK {
		t.Fatalf("/start status = %d", rec.Code)
	}

	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("genkey: %v", err)
	}
	if code := putInboxKey(t, top, host, session, priv.PublicKey().Bytes()); code != http.StatusNoContent && code != http.StatusOK {
		t.Fatalf("PUT /api/inbox/key = %d", code)
	}
	childPath := "/tg/bot/" + account.ID + "/" + bot.WebhookSecret
	return top, tg, host, childPath, session, account.ID, priv, tgAPI
}

// TestChildWebhook_SealsCommandVerbatim (bd med-eas.29.2) pins the core
// zero-knowledge contract: the relay seals the RAW text, parses nothing, logs
// no content, and replies with a fixed constant carrying the message id the
// client will later edit.
func TestChildWebhook_SealsCommandVerbatim(t *testing.T) {
	// Drop the timestamp: the leak assertions below search for bare digits, and
	// a wall-clock time like 12:37:54.184196 contains "84" a fraction of the
	// time. The clock is not what is under test.
	var logBuf bytes.Buffer
	captureSlog(t, slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{
		Level: slog.LevelDebug,
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if a.Key == slog.TimeKey {
				return slog.Attr{}
			}
			return a
		},
	}))

	top, tg, host, childPath, session, accountID, priv := tgCommandFixture(t)

	// Only the webhook's own logging is under test. Fixture setup logs the
	// manager webhook URL, whose random hex secret can contain any digit pair.
	logBuf.Reset()

	tg.mu.Lock()
	before := len(tg.mu.sent)
	tg.mu.Unlock()

	const cmd = "/bp 128 84 66"
	secret := childPath[strings.LastIndex(childPath, "/")+1:]
	body := `{"update_id":9,"message":{"message_id":7,"text":"` + cmd + `","chat":{"id":12345,"type":"private"}}}`
	if rec := postWebhook(t, top, childPath, secret, body); rec.Code != http.StatusOK {
		t.Fatalf("/bp status = %d", rec.Code)
	}

	// Replied "queued" — never anything derived from the numbers.
	tg.mu.Lock()
	sent := append([]string(nil), tg.mu.sent[before:]...)
	tg.mu.Unlock()
	if len(sent) != 1 || !strings.Contains(sent[0], "Queued") {
		t.Fatalf("expected a single queued reply, got %v", sent)
	}
	if strings.Contains(sent[0], "128") || strings.Contains(sent[0], "84") {
		t.Fatalf("SECURITY: reply echoed the reading: %q", sent[0])
	}

	// The mailbox holds the message VERBATIM, sealed.
	res := listInbox(t, top, host, session)
	if len(res.Events) != 1 {
		t.Fatalf("inbox events = %d, want 1", len(res.Events))
	}
	pt, err := openInbox(priv.Bytes(), accountID, res.Events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var ev tgCommandEvent
	if err := json.Unmarshal(pt, &ev); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if ev.Kind != inboxEventKindTGCommand || ev.Text != cmd {
		t.Fatalf("sealed event = %+v, want kind=%s text=%q", ev, inboxEventKindTGCommand, cmd)
	}
	if ev.ReplyMessageID == 0 {
		t.Errorf("sealed event carries no reply_message_id — the client cannot edit the placeholder")
	}
	if ev.AtUnix == 0 {
		t.Errorf("sealed event carries no server timestamp — backdating (drain rule 4) breaks")
	}

	// SECURITY INVARIANT: message content never reaches a log line.
	logged := logBuf.String()
	for _, leak := range []string{"128", "84", "/bp", cmd} {
		if strings.Contains(logged, leak) {
			t.Errorf("SECURITY: log leaked message content (%q): %s", leak, logged)
		}
	}
	// The ciphertext must not be logged either.
	if strings.Contains(logged, "ct=") || strings.Contains(logged, "\"ct\"") {
		t.Errorf("SECURITY: log leaked the sealed ciphertext: %s", logged)
	}
}

// TestChildWebhook_SealWakesInboxOncePerBurst (bd med-5fo) pins the wake half of
// the seal path: the server knows the instant mail lands, so it nudges the
// account's devices instead of leaving them to poll — and a burst of messages
// costs ONE push, because a drain is per-account, not per-message.
//
// The waker is called synchronously here; cmd/cloud detaches it so the webhook
// never waits on a push service (see SetInboxWaker's wiring).
func TestChildWebhook_SealWakesInboxOncePerBurst(t *testing.T) {
	top, _, _, childPath, _, accountID, _, tgAPI := tgCommandFixtureAPI(t)

	if err := tgAPI.store.UpsertPushSubscription(t.Context(), accountID, "https://push.example/wake", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}
	sender := &fakeSender{}
	relay := NewRelay(tgAPI.store, sender, nil, 0)
	var trailing int
	relay.after = func(d time.Duration, f func()) { trailing++ } // record, never fire
	tgAPI.SetInboxWaker(relay.WakeInbox)

	secret := childPath[strings.LastIndex(childPath, "/")+1:]
	for i, cmd := range []string{"/bp 120 80", "/weight 81.2", "/note felt fine"} {
		body := fmt.Sprintf(`{"update_id":%d,"message":{"message_id":%d,"text":"%s","chat":{"id":12345,"type":"private"}}}`, 100+i, 20+i, cmd)
		if rec := postWebhook(t, top, childPath, secret, body); rec.Code != http.StatusOK {
			t.Fatalf("message %d status = %d", i, rec.Code)
		}
	}

	if len(sender.sent) != 1 {
		t.Fatalf("wake pushes = %d, want 1 for a three-message burst: %+v", len(sender.sent), sender.sent)
	}
	// med-j0tc: the burst's suppressed wakes schedule exactly one trailing
	// wake at the cooldown boundary.
	if trailing != 1 {
		t.Fatalf("trailing wakes scheduled = %d, want 1", trailing)
	}
	var payload struct {
		Kind  string `json:"kind"`
		Title string `json:"title"`
		Body  string `json:"body"`
	}
	if err := json.Unmarshal(sender.sent[0].ct, &payload); err != nil {
		t.Fatalf("wake payload is not the plain JSON sw.js expects: %v", err)
	}
	if payload.Kind != "inbox-wake" {
		t.Errorf("wake kind = %q, want inbox-wake", payload.Kind)
	}
	// SECURITY: this channel is outside NK encryption, so it must carry no
	// server-composed text for the SW to render (see sw.js's fixed constants).
	if payload.Title != "" || payload.Body != "" {
		t.Errorf("wake carries server-composed text: %+v", payload)
	}
}

// TestChildWebhook_SealsPhotoFileIDNotBytes (bd med-vcv.1) pins the photo half of
// the zero-knowledge contract: a photo message seals only the LARGEST rendition's
// file_id (+mime/size), never pixels, and replies "Queued" like any command.
func TestChildWebhook_SealsPhotoFileIDNotBytes(t *testing.T) {
	top, tg, host, childPath, session, accountID, priv := tgCommandFixture(t)

	tg.mu.Lock()
	before := len(tg.mu.sent)
	tg.mu.Unlock()

	secret := childPath[strings.LastIndex(childPath, "/")+1:]
	// Ascending sizes — the relay must seal the LAST (largest) file_id.
	body := `{"update_id":9,"message":{"message_id":7,"chat":{"id":12345,"type":"private"},` +
		`"caption":"chicken salad, 300g",` +
		`"photo":[{"file_id":"small","file_size":100,"width":90,"height":90},` +
		`{"file_id":"large","file_size":9000,"width":900,"height":900}]}}`
	if rec := postWebhook(t, top, childPath, secret, body); rec.Code != http.StatusOK {
		t.Fatalf("photo webhook status = %d", rec.Code)
	}

	tg.mu.Lock()
	sent := append([]string(nil), tg.mu.sent[before:]...)
	tg.mu.Unlock()
	if len(sent) != 1 || !strings.Contains(sent[0], "Queued") {
		t.Fatalf("expected a single queued reply, got %v", sent)
	}

	res := listInbox(t, top, host, session)
	if len(res.Events) != 1 {
		t.Fatalf("inbox events = %d, want 1", len(res.Events))
	}
	pt, err := openInbox(priv.Bytes(), accountID, res.Events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var ev tgPhotoEvent
	if err := json.Unmarshal(pt, &ev); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if ev.Kind != inboxEventKindTGPhoto {
		t.Fatalf("sealed kind = %q, want %q", ev.Kind, inboxEventKindTGPhoto)
	}
	if ev.FileID != "large" {
		t.Errorf("sealed file_id = %q, want the largest rendition %q", ev.FileID, "large")
	}
	if ev.Mime != "image/jpeg" || ev.Size != 9000 {
		t.Errorf("sealed mime/size = %q/%d, want image/jpeg/9000", ev.Mime, ev.Size)
	}
	// The caption rides along verbatim — it is the only place a portion the photo
	// cannot show ("300g") can come from, and the relay must not parse it.
	if ev.Caption != "chicken salad, 300g" {
		t.Errorf("sealed caption = %q, want it verbatim", ev.Caption)
	}
	if ev.ReplyMessageID == 0 || ev.AtUnix == 0 {
		t.Errorf("sealed photo event missing reply id / timestamp: %+v", ev)
	}
}

// TestChildWebhook_StampsMessageDate (bd med-3hr) pins at_unix to the message's
// OWN date, not relay-arrival: Telegram retries a webhook for hours after relay
// downtime, and stamping arrival backdates the meal to the wrong time. A message
// without date still falls back to the relay clock.
func TestChildWebhook_StampsMessageDate(t *testing.T) {
	top, _, host, childPath, session, accountID, priv := tgCommandFixture(t)
	secret := childPath[strings.LastIndex(childPath, "/")+1:]

	sentAt := time.Now().Add(-6 * time.Hour).Unix()
	dated := `{"update_id":21,"message":{"message_id":31,"date":` + strconv.FormatInt(sentAt, 10) +
		`,"chat":{"id":12345,"type":"private"},` +
		`"photo":[{"file_id":"large","file_size":9000,"width":900,"height":900}]}}`
	if rec := postWebhook(t, top, childPath, secret, dated); rec.Code != http.StatusOK {
		t.Fatalf("dated photo webhook status = %d", rec.Code)
	}
	undated := `{"update_id":22,"message":{"message_id":32,"chat":{"id":12345,"type":"private"},` +
		`"photo":[{"file_id":"large","file_size":9000,"width":900,"height":900}]}}`
	if rec := postWebhook(t, top, childPath, secret, undated); rec.Code != http.StatusOK {
		t.Fatalf("undated photo webhook status = %d", rec.Code)
	}

	res := listInbox(t, top, host, session)
	if len(res.Events) != 2 {
		t.Fatalf("inbox events = %d, want 2", len(res.Events))
	}
	stamps := make([]int64, 0, 2)
	for _, e := range res.Events {
		pt, err := openInbox(priv.Bytes(), accountID, e.CT)
		if err != nil {
			t.Fatalf("openInbox: %v", err)
		}
		var ev tgPhotoEvent
		if err := json.Unmarshal(pt, &ev); err != nil {
			t.Fatalf("unmarshal sealed event: %v", err)
		}
		stamps = append(stamps, ev.AtUnix)
	}
	if stamps[0] != sentAt {
		t.Errorf("dated photo at_unix = %d, want the message's date %d", stamps[0], sentAt)
	}
	if delta := time.Now().Unix() - stamps[1]; delta < 0 || delta > 60 {
		t.Errorf("undated photo at_unix = %d, want a fallback near now", stamps[1])
	}
}

// TestGetPhoto_StreamsBytesForOwnAccount (bd med-vcv.1) pins the byte-proxy: a
// session resolves a file_id through its OWN bot token and gets the raw image
// streamed back, with a missing file_id and a missing session both rejected.
func TestGetPhoto_StreamsBytesForOwnAccount(t *testing.T) {
	top, _, host, _, session, _, _ := tgCommandFixture(t)

	rec := doReq(t, top, http.MethodGet, "http://"+host+"/api/telegram/photo?file_id=AgACPHOTO", host, session, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET photo status = %d, body=%s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/jpeg" {
		t.Errorf("content-type = %q, want image/jpeg", ct)
	}
	if rec.Body.String() != fakePhotoBytes {
		t.Errorf("streamed body = %q, want the upstream bytes verbatim", rec.Body.String())
	}

	// Missing file_id → 400.
	if bad := doReq(t, top, http.MethodGet, "http://"+host+"/api/telegram/photo", host, session, nil); bad.Code != http.StatusBadRequest {
		t.Errorf("missing file_id status = %d, want 400", bad.Code)
	}
	// No session → 401 (RequireSession rejects before the handler).
	if noAuth := doReq(t, top, http.MethodGet, "http://"+host+"/api/telegram/photo?file_id=AgACPHOTO", host, nil, nil); noAuth.Code != http.StatusUnauthorized {
		t.Errorf("no-session status = %d, want 401", noAuth.Code)
	}
}

// TestChildWebhook_SealsFreeTextForTheAgent (bd med-vcv.2) pins that a non-command
// message is sealed verbatim as a tg_text event (for the drain-time AI agent),
// while a message with no text at all is dropped, not sealed empty.
func TestChildWebhook_SealsFreeTextForTheAgent(t *testing.T) {
	top, tg, host, childPath, session, accountID, priv := tgCommandFixture(t)
	secret := childPath[strings.LastIndex(childPath, "/")+1:]

	tg.mu.Lock()
	before := len(tg.mu.sent)
	tg.mu.Unlock()

	const msg = "how did my blood pressure look this week?"
	body := `{"update_id":9,"message":{"message_id":7,"text":"` + msg + `","chat":{"id":12345,"type":"private"}}}`
	if rec := postWebhook(t, top, childPath, secret, body); rec.Code != http.StatusOK {
		t.Fatalf("free-text status = %d", rec.Code)
	}

	tg.mu.Lock()
	sent := append([]string(nil), tg.mu.sent[before:]...)
	tg.mu.Unlock()
	if len(sent) != 1 || !strings.Contains(sent[0], "Queued") {
		t.Fatalf("expected a single queued reply, got %v", sent)
	}

	res := listInbox(t, top, host, session)
	if len(res.Events) != 1 {
		t.Fatalf("inbox events = %d, want 1", len(res.Events))
	}
	pt, err := openInbox(priv.Bytes(), accountID, res.Events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var ev tgTextEvent
	if err := json.Unmarshal(pt, &ev); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if ev.Kind != inboxEventKindTGText || ev.Text != msg {
		t.Fatalf("sealed event = %+v, want kind=%s text=%q", ev, inboxEventKindTGText, msg)
	}
	if ev.ReplyMessageID == 0 || ev.AtUnix == 0 {
		t.Errorf("sealed text event missing reply id / timestamp: %+v", ev)
	}

	// A message with no text (e.g. a sticker) has nothing to seal → dropped, no
	// new event, no extra reply.
	empty := `{"update_id":10,"message":{"message_id":8,"text":"","chat":{"id":12345,"type":"private"}}}`
	if rec := postWebhook(t, top, childPath, secret, empty); rec.Code != http.StatusOK {
		t.Fatalf("empty-message status = %d", rec.Code)
	}
	if res := listInbox(t, top, host, session); len(res.Events) != 1 {
		t.Errorf("empty message sealed an event: inbox now has %d, want 1", len(res.Events))
	}
}

// TestChildWebhook_CommandWithoutInboxKeyIsDropped: no key means the plaintext
// has nowhere safe to go, so it must be discarded — never stored in the clear.
func TestChildWebhook_CommandWithoutInboxKeyIsDropped(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"
	tg := newRecordingTG(t)
	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	inboxAPI := NewInboxAPI(store, tgTestSecret)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tg.url, "", 14*24*time.Hour)
	if err := tgAPI.Bootstrap(t.Context()); err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	inboxAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)
	top.Handle("/", router)
	session := registerAndGetSession(t, top, host, claimToken)
	provRec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/provision", host, session, nil)
	var prov struct {
		Suggested string `json:"suggested_username"`
	}
	json.Unmarshal(provRec.Body.Bytes(), &prov)
	managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
	postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret,
		`{"update_id":1,"message":{"message_id":1,"from":{"id":6918132008},"chat":{"id":100,"type":"private"},"managed_bot_created":{"bot":{"id":909,"username":"`+prov.Suggested+`"}}}}`)
	bot, _ := store.BotByAccount(t.Context(), account.ID)
	if err := store.LinkChat(t.Context(), account.ID, bot.WebhookSecret, 12345, time.Now().UTC()); err != nil {
		t.Fatalf("LinkChat: %v", err)
	}

	// A seal that never happened must wake nothing (bd med-5fo): there is no
	// mail to drain, and a wake is a push the user may see.
	woke := 0
	tgAPI.SetInboxWaker(func(context.Context, string) { woke++ })

	rec := postWebhook(t, top, "/tg/bot/"+account.ID+"/"+bot.WebhookSecret, bot.WebhookSecret,
		`{"update_id":9,"message":{"message_id":7,"text":"/bp 128 84","chat":{"id":12345,"type":"private"}}}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (a non-2xx makes Telegram redeliver)", rec.Code)
	}
	if res := listInbox(t, top, host, session); len(res.Events) != 0 {
		t.Fatalf("event stored despite no inbox key: %d events", len(res.Events))
	}
	if woke != 0 {
		t.Errorf("dropped event woke the devices %d time(s) — nothing was sealed to drain", woke)
	}
	tg.mu.Lock()
	sent := append([]string(nil), tg.mu.sent...)
	tg.mu.Unlock()
	last := sent[len(sent)-1]
	if !strings.Contains(last, "finish setting up") {
		t.Fatalf("user not told how to fix it: %q", last)
	}
	if strings.Contains(last, "128") {
		t.Errorf("SECURITY: reply echoed the dropped reading: %q", last)
	}
}

// TestEditReply drives the client-composed confirmation through the relay. The
// relay must forward the text verbatim and take the chat from the bot row, so a
// session can never edit a message in someone else's chat.
func TestEditReply(t *testing.T) {
	top, tg, host, _, session, _, _ := tgCommandFixture(t)

	body := []byte(`{"message_id":1001,"text":"✅ Recorded BP 128/84."}`)
	rec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/reply-edit", host, session, body)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("edit status = %d, body %q", rec.Code, rec.Body.String())
	}
	tg.mu.Lock()
	edits := append([]string(nil), tg.mu.edits...)
	tg.mu.Unlock()
	if len(edits) != 1 {
		t.Fatalf("editMessageText calls = %d, want 1: %v", len(edits), edits)
	}
	if !strings.Contains(edits[0], "Recorded BP 128/84") {
		t.Errorf("client text not forwarded verbatim: %s", edits[0])
	}
	// chat_id comes from the linked bot row (/start linked chat 12345).
	if !strings.Contains(edits[0], "12345") {
		t.Errorf("edit did not target the linked chat: %s", edits[0])
	}
	if !strings.Contains(edits[0], "1001") {
		t.Errorf("edit did not target the requested message: %s", edits[0])
	}

	// Guard rails.
	for _, bad := range []string{`{"message_id":0,"text":"x"}`, `{"message_id":5,"text":""}`, `not json`} {
		r := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/reply-edit", host, session, []byte(bad))
		if r.Code != http.StatusBadRequest {
			t.Errorf("edit %q = %d, want 400", bad, r.Code)
		}
	}
	// Unauthenticated.
	r := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/reply-edit", host, nil, body)
	if r.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated edit = %d, want 401", r.Code)
	}
}

// TestEditReply_TrialConsentButton (med-eas.61) pins the one-tap escape from the
// drain's "trial AI needs your OK" refusal: the edit carries a URL button onto
// the account's own Settings deep link. The relay only composes the link —
// granting stays a vault write the unlocked client makes — and an unknown scope
// never becomes a link at all.
func TestEditReply_TrialConsentButton(t *testing.T) {
	top, tg, host, _, session, _, _ := tgCommandFixture(t)
	subdomain := strings.TrimSuffix(host, ".localhost")

	body := []byte(`{"message_id":1001,"text":"🔑 needs your OK","trial_consent_scope":"tg"}`)
	if rec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/reply-edit", host, session, body); rec.Code != http.StatusNoContent {
		t.Fatalf("edit status = %d, body %q", rec.Code, rec.Body.String())
	}
	tg.mu.Lock()
	edits := append([]string(nil), tg.mu.edits...)
	tg.mu.Unlock()
	if len(edits) != 1 {
		t.Fatalf("editMessageText calls = %d, want 1: %v", len(edits), edits)
	}
	want := "https://" + subdomain + ".localhost/?tab=settings\\u0026action=trial_consent\\u0026scope=tg"
	if !strings.Contains(edits[0], want) {
		t.Errorf("edit missing the consent deep link %q: %s", want, edits[0])
	}
	if !strings.Contains(edits[0], "Allow trial AI") {
		t.Errorf("edit missing the consent button label: %s", edits[0])
	}

	// A scope the vault record doesn't have must never be reflected into a link.
	for _, bad := range []string{`{"message_id":1001,"text":"x","trial_consent_scope":"bogus"}`, `{"message_id":1001,"text":"x","trial_consent_scope":"../ai"}`} {
		if r := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/reply-edit", host, session, []byte(bad)); r.Code != http.StatusBadRequest {
			t.Errorf("edit %q = %d, want 400", bad, r.Code)
		}
	}

	// No scope → the plain edit, which leaves any existing keyboard alone.
	plain := []byte(`{"message_id":1002,"text":"✅ Recorded."}`)
	if rec := doReq(t, top, http.MethodPost, "http://"+host+"/api/telegram/reply-edit", host, session, plain); rec.Code != http.StatusNoContent {
		t.Fatalf("plain edit status = %d", rec.Code)
	}
	tg.mu.Lock()
	last := tg.mu.edits[len(tg.mu.edits)-1]
	tg.mu.Unlock()
	if strings.Contains(last, "reply_markup") {
		t.Errorf("scope-less edit touched the keyboard: %s", last)
	}
}

// TestDeleteReminder_BestEffort (bd med-eas.79 Task 2) pins that DeleteReminder
// is account-scoped and never lets a Telegram error abort the caller: a 400 is
// swallowed (returns nil) and messageID <= 0 is a no-op that touches nothing.
func TestDeleteReminder_BestEffort(t *testing.T) {
	_, tg, _, _, _, accountID, _, tgAPI := tgCommandFixtureAPI(t)

	// messageID <= 0 is a no-op: no deleteMessage call reaches Telegram.
	if err := tgAPI.DeleteReminder(t.Context(), accountID, 0); err != nil {
		t.Fatalf("DeleteReminder(0) = %v, want nil no-op", err)
	}
	tg.mu.Lock()
	if len(tg.mu.deletes) != 0 {
		t.Fatalf("messageID 0 issued deletes: %v", tg.mu.deletes)
	}
	tg.mu.Unlock()

	// Telegram returns 400 (can't delete) — DeleteReminder swallows it, returns nil.
	tg.mu.Lock()
	tg.mu.deleteFails = true
	tg.mu.Unlock()
	if err := tgAPI.DeleteReminder(t.Context(), accountID, 777); err != nil {
		t.Fatalf("DeleteReminder swallowed error should return nil, got %v", err)
	}
	tg.mu.Lock()
	deletes := append([]string(nil), tg.mu.deletes...)
	tg.mu.Unlock()
	if len(deletes) != 1 {
		t.Fatalf("deleteMessage calls = %d, want 1: %v", len(deletes), deletes)
	}
	// chat_id comes from the linked bot row (/start linked chat 12345), not the caller.
	if !strings.Contains(deletes[0], "12345") || !strings.Contains(deletes[0], "777") {
		t.Errorf("delete did not target linked chat 12345 / message 777: %s", deletes[0])
	}
}

// --- med-eas.43: cloud->local Bot API proxy migration ------------------------

// countingTG is an httptest Bot API fake that records, per method, how many
// times it was called and the last request body — enough to assert that logOut
// hit the cloud fake and setWebhook hit the proxy fake (with the child URL).
type countingTG struct {
	mu       sync.Mutex
	calls    map[string]int
	lastBody map[string]map[string]any
	srv      *httptest.Server
}

func newCountingTG(t *testing.T) *countingTG {
	t.Helper()
	rec := &countingTG{calls: map[string]int{}, lastBody: map[string]map[string]any{}}
	rec.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")
		method := parts[len(parts)-1]
		var body map[string]any
		if raw, _ := io.ReadAll(r.Body); len(raw) > 0 {
			_ = json.Unmarshal(raw, &body)
		}
		rec.mu.Lock()
		rec.calls[method]++
		rec.lastBody[method] = body
		rec.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"ok":true,"result":true}`)
	}))
	t.Cleanup(rec.srv.Close)
	return rec
}

func (rec *countingTG) count(method string) int {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	return rec.calls[method]
}

func TestMigrateBotsToProxy(t *testing.T) {
	store := setupStore(t)
	ctx := context.Background()

	// A pre-proxy bot: created without the migrated flag (proxy_migrated_at_unix
	// NULL), exactly the shape a bot minted before the proxy was enabled has.
	ct, nonce, err := sealTGToken(tgTestSecret, "123:CHILDTOKEN")
	if err != nil {
		t.Fatalf("sealTGToken: %v", err)
	}
	const accountID = "acc-migrate"
	const botSecret = "botsecret-xyz"
	if err := store.UpsertBot(ctx, cloudstore.TGBot{
		AccountID: accountID, BotID: 123, BotUsername: "child_bot",
		TokenCT: ct, TokenNonce: nonce, Kind: "byo", WebhookSecret: botSecret,
		CreatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	cloud := newCountingTG(t) // stands in for api.telegram.org (logOut target)
	proxy := newCountingTG(t) // stands in for the local Bot API proxy

	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", proxy.srv.URL, "", time.Hour)
	tgAPI.cloudAPIBaseURL = cloud.srv.URL

	migrated, failed, err := tgAPI.MigrateBotsToProxy(ctx)
	if err != nil {
		t.Fatalf("MigrateBotsToProxy: %v", err)
	}
	if migrated != 1 || failed != 0 {
		t.Fatalf("migrated=%d failed=%d, want 1/0", migrated, failed)
	}

	// logOut must go to the cloud, setWebhook to the proxy — file_ids are
	// server-bound, so mixing these up is the whole bug.
	if cloud.count("logOut") != 1 {
		t.Errorf("cloud logOut count = %d, want 1", cloud.count("logOut"))
	}
	if cloud.count("setWebhook") != 0 {
		t.Errorf("setWebhook must not hit the cloud (count=%d)", cloud.count("setWebhook"))
	}
	if proxy.count("setWebhook") != 1 {
		t.Errorf("proxy setWebhook count = %d, want 1", proxy.count("setWebhook"))
	}
	if proxy.count("logOut") != 0 {
		t.Errorf("logOut must not hit the proxy (count=%d)", proxy.count("logOut"))
	}
	// The re-registered webhook must point at the child route on the base host.
	if url, _ := proxy.lastBody["setWebhook"]["url"].(string); !strings.Contains(url, "/tg/bot/"+accountID+"/"+botSecret) {
		t.Errorf("setWebhook url = %q, want child route for %s", url, accountID)
	}

	// The flag is now persisted.
	bot, err := store.BotByAccount(ctx, accountID)
	if err != nil {
		t.Fatalf("BotByAccount: %v", err)
	}
	if bot.ProxyMigratedAt == nil {
		t.Fatal("ProxyMigratedAt still nil after migration")
	}

	// Idempotent: a re-run finds nothing to migrate and does not logOut again
	// (which would needlessly lock the bot out of the cloud for ~10 min).
	migrated, failed, err = tgAPI.MigrateBotsToProxy(ctx)
	if err != nil || migrated != 0 || failed != 0 {
		t.Fatalf("re-run migrated=%d failed=%d err=%v, want 0/0/nil", migrated, failed, err)
	}
	if cloud.count("logOut") != 1 {
		t.Errorf("re-run logged out again: cloud logOut count = %d, want 1", cloud.count("logOut"))
	}
}

func TestMigrateBotsToProxyRequiresProxy(t *testing.T) {
	store := setupStore(t)
	// No proxy configured (apiBaseURL "").
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", "", "", time.Hour)
	if _, _, err := tgAPI.MigrateBotsToProxy(context.Background()); err == nil {
		t.Fatal("expected an error when no proxy is configured")
	}
}

// TestProxyScoping pins bd med-eas.46: with a proxy configured (via ConfigureProxy),
// child webhooks register the INTERNAL origin (the proxy can't reach the public
// host) and the manager client hits the CLOUD base (the local server lacks the
// managed-bot token method) — while children keep the proxy. With no proxy, both
// stay on the public URL / shared base, unchanged.
func TestProxyScoping(t *testing.T) {
	t.Run("child webhook internal + manager on cloud when proxy on", func(t *testing.T) {
		tgAPI := NewTelegramAPI(nil, tgTestSecret, "MANAGER:TOKEN", "cloud.example.com", "http://proxy:8081", "", time.Hour)
		tgAPI.ConfigureProxy("", "http://cloud:8080")

		got := tgAPI.childWebhookURL("acc1", "sec1")
		if want := "http://cloud:8080/tg/bot/acc1/sec1"; got != want {
			t.Errorf("childWebhookURL = %q, want internal %q", got, want)
		}
		// Manager routes to the cloud base (""→real cloud); children keep the proxy
		// (asserted by TestMigrateBotsToProxy's proxy setWebhook count).
		if base := tgAPI.managerClient().BaseURL(); base != tgclient.DefaultBaseURL {
			t.Errorf("manager base = %q, want cloud default %q", base, tgclient.DefaultBaseURL)
		}
	})

	t.Run("public webhook + shared base when proxy off", func(t *testing.T) {
		// No ConfigureProxy call — the no-proxy default path.
		tgAPI := NewTelegramAPI(nil, tgTestSecret, "MANAGER:TOKEN", "cloud.example.com", "", "", time.Hour)
		got := tgAPI.childWebhookURL("acc1", "sec1")
		if want := "https://cloud.example.com/tg/bot/acc1/sec1"; got != want {
			t.Errorf("childWebhookURL = %q, want public %q", got, want)
		}
		if base := tgAPI.managerClient().BaseURL(); base != tgclient.DefaultBaseURL {
			t.Errorf("manager base = %q, want cloud default %q", base, tgclient.DefaultBaseURL)
		}
	})
}

// TestDownloadDocumentInvalidFileIDIsClassified pins the condition the child
// webhook's actionable-hint branch keys on: a cloud-issued file_id sent to the
// local proxy fails getFile with an error that IsInvalidFileID recognizes.
func TestDownloadDocumentInvalidFileIDIsClassified(t *testing.T) {
	tgSrv := fakeTG(t, map[string]string{
		"getFile": `{"ok":false,"error_code":400,"description":"Bad Request: invalid file_id"}`,
	})
	tgAPI := NewTelegramAPI(setupStore(t), tgTestSecret, "MANAGER:TOKEN", "localhost", tgSrv.URL, "", time.Hour)
	client := tgclient.New("123:CHILDTOKEN", tgSrv.URL)

	_, err := tgAPI.downloadDocument(context.Background(), client,
		&tgclient.Document{FileID: "cloud-issued-id", FileName: "band.nxk", FileSize: 1})
	if err == nil {
		t.Fatal("expected getFile error")
	}
	if !tgclient.IsInvalidFileID(err) {
		t.Fatalf("IsInvalidFileID(%v) = false, want true", err)
	}
}

// TestManagerWebhookOversizedBodyRejected pins the http.MaxBytesReader guard
// (PR #788): a request body over the 64 KiB cap must be rejected with 400.
// The probe body is valid JSON inside the first 64 KiB with junk after it —
// the old io.LimitReader silently truncated to a parseable prefix and answered
// 200, so this fails if anyone reverts to LimitReader. ChildWebhook uses the
// identical guard on the same read pattern.
func TestManagerWebhookOversizedBodyRejected(t *testing.T) {
	store := setupStore(t)
	tgSrv := fakeTG(t, map[string]string{
		"getMe": `{"ok":true,"result":{"id":7,"is_bot":true,"username":"mt_manager_bot","can_manage_bots":true}}`,
	})
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", tgSrv.URL, "", 14*24*time.Hour)
	top := http.NewServeMux()
	tgAPI.RegisterWebhookRoutes(top)

	managerSecret := deriveWebhookSecret(tgTestSecret, "mt/tg-manager-webhook/v1")
	prefix := `{"update_id":1}`
	body := prefix + strings.Repeat(" ", 1<<16-len(prefix)) + "junk past the cap"
	rec := postWebhook(t, top, "/tg/manager/"+managerSecret, managerSecret, body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized manager webhook body = %d, want 400", rec.Code)
	}
}

// med-kbpf: the sealed tap event carries the medication identity the reminder
// row was uploaded with, so the drain confirms exactly the doses the message
// named — no vault side-table, no time-band guessing.
func TestChildWebhook_MedTapSealsMedicationIdentity(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	privRaw := publishInboxKey(t, f.store, f.accountID)

	f.seedSent(t, "2,9")
	if rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:confirm", 12345)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}

	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("queued %d events, want 1", len(events))
	}
	opened, err := openInbox(privRaw, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got intakeSlotEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if len(got.MedicationIDs) != 2 || got.MedicationIDs[0] != 2 || got.MedicationIDs[1] != 9 {
		t.Fatalf("sealed medication_ids = %v, want [2 9]", got.MedicationIDs)
	}
}

// med-w6gx.61: a med tap the server has no medication ids for saves nothing and
// says so in an alert: no event, no message edit, and the slot's repeats, if
// any are pending, stay as they were (none is armed either).
func TestChildWebhook_MedTapWithoutIdentitySavesNothing(t *testing.T) {
	const stem = "s:1767225600"
	swept := func(t *testing.T, f *tapFixture) {
		f.seedSent(t, "1")
		if _, err := f.store.ScrubSentPushIdentity(t.Context(), time.Now().Add(time.Minute)); err != nil {
			t.Fatalf("ScrubSentPushIdentity: %v", err)
		}
	}
	for _, state := range []struct {
		name  string
		setup func(t *testing.T, f *tapFixture)
	}{
		{"swept row, chain finished", swept},
		{"swept row, repeat pending", func(t *testing.T, f *tapFixture) {
			swept(t, f)
			if err := f.store.InsertRelayRefire(t.Context(), f.accountID, time.Now().Add(time.Hour), "Medication reminder", stem); err != nil {
				t.Fatalf("InsertRelayRefire: %v", err)
			}
		}},
		{"after unlink and relink", func(t *testing.T, f *tapFixture) {
			f.seedSent(t, "1")
			if rec := doReq(t, f.top, http.MethodDelete, "http://"+f.host+"/api/telegram", f.host, f.session, nil); rec.Code != http.StatusOK {
				t.Fatalf("unlink status = %d", rec.Code)
			}
			if rec := doReq(t, f.top, http.MethodPost, "http://"+f.host+"/api/telegram/byo", f.host, f.session, []byte(`{"token":"777:GOODTOKEN"}`)); rec.Code != http.StatusOK {
				t.Fatalf("relink status = %d", rec.Code)
			}
			bot, err := f.store.BotByAccount(t.Context(), f.accountID)
			if err != nil {
				t.Fatalf("BotByAccount: %v", err)
			}
			f.secret, f.childPath = bot.WebhookSecret, "/tg/bot/"+f.accountID+"/"+bot.WebhookSecret
			if err := f.store.LinkChat(t.Context(), f.accountID, f.secret, 12345, time.Now()); err != nil {
				t.Fatalf("LinkChat: %v", err)
			}
		}},
	} {
		for _, action := range []string{tgclient.CallbackActionConfirm, tgclient.CallbackActionSnooze} {
			t.Run(state.name+" "+action, func(t *testing.T) {
				tg := newRecordingTG(t)
				f := linkedBotTap(t, tg)
				publishInboxKey(t, f.store, f.accountID)
				state.setup(t, &f)
				pending := func() []cloudstore.ScheduledPush {
					due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour))
					if err != nil {
						t.Fatalf("DueScheduledPushes: %v", err)
					}
					return due
				}
				before := pending()

				if rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate(stem+":"+action, 12345)); rec.Code != http.StatusOK {
					t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
				}

				if n := inboxCount(t, f.store, f.accountID); n != 0 {
					t.Errorf("queued %d events, want 0", n)
				}
				if after := pending(); !reflect.DeepEqual(after, before) {
					t.Errorf("pending repeats = %+v, want them unchanged: %+v", after, before)
				}
				tg.mu.Lock()
				defer tg.mu.Unlock()
				if len(tg.mu.edits) != 0 || len(tg.mu.deletes) != 0 {
					t.Errorf("edits = %v, deletes = %v; want the message left alone", tg.mu.edits, tg.mu.deletes)
				}
				if len(tg.mu.answered) != 1 {
					t.Fatalf("answered = %v, want one answer", tg.mu.answered)
				}
				var got struct {
					Text  string `json:"text"`
					Alert bool   `json:"show_alert"`
				}
				if err := json.Unmarshal([]byte(tg.mu.answered[0]), &got); err != nil {
					t.Fatalf("decode answer: %v", err)
				}
				if got.Text != "Nothing added by this tap. Check your log in the app." || !got.Alert {
					t.Errorf("answer = %+v, want the out-of-date text as an alert", got)
				}
			})
		}
	}
}

// med-kbpf: the rearm-refire endpoint turns the chain back on for the one case
// the Confirm tap's server-side cancel gets wrong — a named dose the drain found
// still PENDING after applying the tap. It re-files the slot with the identity
// the client hands back (so a tap on the re-fired message still resolves), uses
// the generic server text, no-ops past the 6h cap, and rejects anything that is
// not a med slot.
func TestRearmRefire(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, tgTestSecret)
	tgAPI := NewTelegramAPI(store, tgTestSecret, "MANAGER:TOKEN", "localhost", "", "", 14*24*time.Hour)
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	tgAPI.RegisterAPIRoutes(apiMux)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)

	session := registerAndGetSession(t, router, host, claimToken)
	now := time.Now().UTC()
	fresh := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())

	body := fmt.Sprintf(`{"callback":%q,"med_ids":"2,9"}`, fresh)
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("rearm status = %d, body %q", rec.Code, rec.Body.String())
	}
	due, err := store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 || due[0].TGCallback != fresh || due[0].TGMedIDs != "2,9" || due[0].TGText != medRefireText {
		t.Fatalf("re-armed row = %+v, want one %q row carrying 2,9 and the generic text", due, fresh)
	}
	if d := due[0].FireAt.Sub(now); d < 55*time.Minute || d > 65*time.Minute {
		t.Errorf("re-arm fires in %v, want ~1h", d)
	}

	// med-4j49: an in-app snooze of med 2 keeps the chain for med 9 at its own
	// fire time; with no pending chain, keep_fire_at schedules nothing.
	firstFire := due[0].FireAt
	body = fmt.Sprintf(`{"callback":%q,"med_ids":"9","keep_fire_at":true}`, fresh)
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("keep rearm status = %d, body %q", rec.Code, rec.Body.String())
	}
	if due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour)); err != nil {
		t.Fatalf("DueScheduledPushes (keep): %v", err)
	}
	if len(due) != 1 || !due[0].FireAt.Equal(firstFire) || due[0].TGMedIDs != "9" || due[0].TGText != medRefireText {
		t.Fatalf("kept row = %+v, want one row at %v carrying 9 and the generic text", due, firstFire)
	}
	// med-lmd6: a client-composed text rides onto the retargeted row.
	body = fmt.Sprintf(`{"callback":%q,"med_ids":"9","keep_fire_at":true,"text":"Time to take: Zinc"}`, fresh)
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("keep rearm with text status = %d, body %q", rec.Code, rec.Body.String())
	}
	if due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour)); err != nil {
		t.Fatalf("DueScheduledPushes (text): %v", err)
	}
	if len(due) != 1 || !due[0].FireAt.Equal(firstFire) || due[0].TGMedIDs != "9" || due[0].TGText != "Time to take: Zinc" {
		t.Fatalf("retargeted row = %+v, want one row at %v carrying 9 and the client text", due, firstFire)
	}
	over := fmt.Sprintf(`{"callback":%q,"med_ids":"9","keep_fire_at":true,"text":%q}`, fresh, strings.Repeat("x", maxScheduleTGTextLen+1))
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(over)); rec.Code != http.StatusBadRequest {
		t.Fatalf("over-long text status = %d, want 400", rec.Code)
	}
	if due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour)); err != nil || len(due) != 1 || due[0].TGText != "Time to take: Zinc" {
		t.Fatalf("over-long text changed the row: %+v, %v", due, err)
	}
	other := fmt.Sprintf("s:%d", now.Add(-20*time.Minute).Unix())
	body = fmt.Sprintf(`{"callback":%q,"med_ids":"9","keep_fire_at":true}`, other)
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("keep rearm (no chain) status = %d", rec.Code)
	}
	if due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour)); err != nil || len(due) != 1 {
		t.Fatalf("keep rearm with no chain queued rows: %+v, %v", due, err)
	}

	// Past the 6h cap the chain is over: a no-op, not a fresh nag.
	stale := fmt.Sprintf("s:%d", now.Add(-7*time.Hour).Unix())
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(fmt.Sprintf(`{"callback":%q}`, stale))); rec.Code != http.StatusNoContent {
		t.Fatalf("stale rearm status = %d", rec.Code)
	}
	due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes (after stale rearm): %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("stale rearm queued %d rows, want the original 1", len(due))
	}

	// med-inf4.14: an undo sends keep_fire_at + ensure. A pending chain is
	// retargeted at its own fire time; no chain (the take cancelled it) gets one
	// ~1h out with the request's text and ids; past the 6h cap, nothing.
	body = fmt.Sprintf(`{"callback":%q,"med_ids":"2,9","keep_fire_at":true,"ensure":true,"text":"Time to take: Iron, Zinc"}`, fresh)
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("ensure rearm (pending) status = %d", rec.Code)
	}
	if due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour)); err != nil || len(due) != 1 || !due[0].FireAt.Equal(firstFire) || due[0].TGMedIDs != "2,9" {
		t.Fatalf("ensure with a pending chain = %+v, %v; want the row retargeted at %v", due, err, firstFire)
	}
	body = fmt.Sprintf(`{"callback":%q,"med_ids":"9","keep_fire_at":true,"ensure":true,"text":"Time to take: Zinc"}`, stale)
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("ensure rearm (stale) status = %d", rec.Code)
	}
	if due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour)); err != nil || len(due) != 1 {
		t.Fatalf("ensure past the cap queued rows: %+v, %v", due, err)
	}
	body = fmt.Sprintf(`{"callback":%q,"med_ids":"9","keep_fire_at":true,"ensure":true,"text":"Time to take: Zinc"}`, other)
	if rec := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("ensure rearm (no chain) status = %d", rec.Code)
	}
	if due, err = store.DueScheduledPushes(t.Context(), now.Add(3*time.Hour)); err != nil || len(due) != 2 {
		t.Fatalf("ensure with no chain = %+v, %v; want a second row", due, err)
	}
	var ensured *cloudstore.ScheduledPush
	for i := range due {
		if due[i].TGCallback == other {
			ensured = &due[i]
		}
	}
	if ensured == nil || ensured.TGMedIDs != "9" || ensured.TGText != "Time to take: Zinc" || ensured.Delivery != cloudstore.DeliveryTelegram {
		t.Fatalf("ensured row = %+v, want %q carrying 9 and the client text", ensured, other)
	}
	if d := ensured.FireAt.Sub(now); d < 55*time.Minute || d > 65*time.Minute {
		t.Errorf("ensured re-fire in %v, want ~1h", d)
	}

	for _, bad := range []string{`{"callback":"w:6:20260720"}`, `{"callback":"s:abc"}`, `{"callback":""}`, `{"callback":"s:1767225600","med_ids":"2,abc"}`, `not json`} {
		if r := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, session, []byte(bad)); r.Code != http.StatusBadRequest {
			t.Errorf("rearm %q = %d, want 400", bad, r.Code)
		}
	}
	if r := doReq(t, router, http.MethodPost, "http://"+host+"/api/telegram/rearm-refire", host, nil, []byte(`{"callback":"s:1"}`)); r.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated rearm = %d, want 401", r.Code)
	}
}

// A store error on the identity lookup must not be conflated with "no row":
// the tap is refused (buttons stay, user re-taps) rather than sealed id-less and
// the chain cancelled (codex review, 2026-08-29).
func TestChildWebhook_MedTapRefusedWhenIdentityLookupFails(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	publishInboxKey(t, f.store, f.accountID)

	if _, err := f.db.ExecContext(t.Context(), `DROP TABLE scheduled_pushes`); err != nil {
		t.Fatalf("drop scheduled_pushes: %v", err)
	}
	if rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate("s:1767225600:confirm", 12345)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}
	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil {
		t.Fatalf("ListInboxEvents: %v", err)
	}
	if len(events) != 0 {
		t.Fatalf("queued %d events, want none when identity could not be loaded", len(events))
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.answered) != 1 || !strings.Contains(tg.mu.answered[0], "please tap again") || strings.Contains(tg.mu.answered[0], "show_alert") {
		t.Fatalf("answered = %v, want one retry ack", tg.mu.answered)
	}
	if len(tg.mu.edits) != 0 {
		t.Fatalf("edits = %v, want the buttons left in place for a re-tap", tg.mu.edits)
	}
}

// med-ipps: with no manager bot the status probe answers 200 enabled:false,
// not a 404 the Settings page logs on every load.
func TestTelegramDisabledStatus(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	apiMux := http.NewServeMux()
	NewWebAuthnAPI(store, tgTestSecret).RegisterRoutes(apiMux)
	RegisterTelegramDisabledRoutes(apiMux, store, tgTestSecret)
	router := New("localhost", store, testFS(), testAppFS(), testDomainFS(), apiMux, "", false, false)
	session := registerAndGetSession(t, router, host, claimToken)

	rec := doReq(t, router, http.MethodGet, "http://"+host+"/api/telegram/status", host, session, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}
	var s struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &s); err != nil || s.Enabled {
		t.Fatalf("body %q, want enabled:false", rec.Body.String())
	}
	if rec := doReq(t, router, http.MethodGet, "http://"+host+"/api/telegram/status", host, nil, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status = %d, want 401", rec.Code)
	}

	// med-xmz3: the re-fire endpoints answer 204, not 404, and still need a session.
	for _, path := range []string{"/api/telegram/cancel-refire", "/api/telegram/rearm-refire"} {
		if rec := doReq(t, router, http.MethodPost, "http://"+host+path, host, session, []byte(`{"callback":"s:1"}`)); rec.Code != http.StatusNoContent {
			t.Fatalf("%s = %d, want 204", path, rec.Code)
		}
		if rec := doReq(t, router, http.MethodPost, "http://"+host+path, host, nil, []byte(`{"callback":"s:1"}`)); rec.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s = %d, want 401", path, rec.Code)
		}
	}
}

// med-ru2e: a Confirm tap turns the tapped message into the Taken receipt, so it
// stops being the slot's live reminder and is never handed out for deletion.
func TestChildWebhook_MedConfirmForgetsSentMessage(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	f.seedSent(t, "1")
	publishInboxKey(t, f.store, f.accountID)
	ctx := t.Context()
	now := time.Now().UTC()
	const stem = "s:1767225600"
	if err := f.store.ReplaceSchedule(ctx, f.accountID, []cloudstore.ScheduledPushInput{
		{FireAt: now.Add(-time.Minute), Delivery: cloudstore.DeliveryTelegram, TGText: "Time to take", TGCallback: stem},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}
	pending, err := f.store.DueScheduledPushes(ctx, now)
	if err != nil || len(pending) != 1 {
		t.Fatalf("DueScheduledPushes = %+v, %v", pending, err)
	}
	if err := f.store.MarkPushSent(ctx, pending[0].ID, now, 9); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}

	if rec := postWebhook(t, f.top, f.childPath, f.secret, callbackUpdate(stem+":confirm", 12345)); rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %q", rec.Code, rec.Body.String())
	}
	if id, err := f.store.LastReminderMessageID(ctx, f.accountID, stem); err != nil || id != 0 {
		t.Fatalf("LastReminderMessageID after confirm = %d, %v; want 0", id, err)
	}
}

// med-f4qe: two reminders of one slot name different medicines. A repeated tap on
// the older one, or Telegram delivering the tap again, still means the older
// one's medicine: the slot's newest row must not lend it another.
func TestChildWebhook_RepeatedTapKeepsItsOwnMedicine(t *testing.T) {
	for _, action := range []string{"confirm", "snooze"} {
		t.Run(action, func(t *testing.T) {
			f := linkedBotTap(t, newRecordingTG(t))
			priv := publishInboxKey(t, f.store, f.accountID)
			for _, row := range []struct {
				medID     string
				messageID int64
			}{{"1", 9}, {"2", 10}} {
				if _, err := f.db.ExecContext(t.Context(),
					`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_callback, tg_med_ids, tg_message_id, sent_at_unix) VALUES (?, ?, X'', 'telegram', 's:1767225600', ?, ?, ?)`,
					f.accountID, time.Now().Unix(), row.medID, row.messageID, time.Now().Unix()); err != nil {
					t.Fatalf("seed sent reminder: %v", err)
				}
			}
			// The tap is always on message 9, which named medicine 1.
			first := callbackUpdate("s:1767225600:confirm", 12345)
			again := callbackUpdate("s:1767225600:"+action, 12345)
			second := strings.Replace(again, "cbq-1", "cbq-2", 1)
			for _, body := range []string{first, again, second} {
				if rec := postWebhook(t, f.top, f.childPath, f.secret, body); rec.Code != http.StatusOK {
					t.Fatalf("status = %d", rec.Code)
				}
			}
			events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 100)
			if err != nil || len(events) != 3 {
				t.Fatalf("events = %d, %v; want 3", len(events), err)
			}
			for i, e := range events {
				opened, err := openInbox(priv, f.accountID, e.CT)
				if err != nil {
					t.Fatalf("openInbox: %v", err)
				}
				var got intakeSlotEvent
				if err := json.Unmarshal(opened, &got); err != nil {
					t.Fatalf("unmarshal sealed event: %v", err)
				}
				if !slices.Equal(got.MedicationIDs, []int64{1}) {
					t.Errorf("tap %d queued medicines %v, want only the tapped message's [1]", i+1, got.MedicationIDs)
				}
			}
		})
	}
}

// med-f4qe: no row has the tapped message's id (9), and the slot holds another
// medicine's reminder: nothing is queued, that reminder's repeat stays, and the
// person is told. First and second delivery, and a second tap.
func TestChildWebhook_UncertainTapSavesNothing(t *testing.T) {
	const stem = "s:1767225600"
	sent := func(t *testing.T, f tapFixture, medIDs string, messageID int64, at time.Time) {
		t.Helper()
		if _, err := f.db.ExecContext(t.Context(),
			`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_callback, tg_med_ids, tg_message_id, sent_at_unix) VALUES (?, ?, X'', 'telegram', ?, ?, ?, ?)`,
			f.accountID, at.Unix(), stem, medIDs, messageID, at.Unix()); err != nil {
			t.Fatalf("seed sent reminder: %v", err)
		}
	}
	now := time.Now()
	for _, tc := range []struct {
		name string
		seed func(t *testing.T, f tapFixture)
	}{
		{"row swept after 48 h", func(t *testing.T, f tapFixture) {
			sent(t, f, "1", -9, now.Add(-49*time.Hour))
			if n, err := f.store.ScrubSentPushIdentity(t.Context(), now.Add(-48*time.Hour)); err != nil || n != 1 {
				t.Fatalf("ScrubSentPushIdentity = %d, %v; want 1", n, err)
			}
			sent(t, f, "2", 10, now)
		}},
		{"row gone", func(t *testing.T, f tapFixture) { sent(t, f, "2", 10, now) }},
		{"row gone, the other's send answer lost", func(t *testing.T, f tapFixture) { sent(t, f, "2", 0, now) }},
		{"confirmed on the older server", func(t *testing.T, f tapFixture) {
			sent(t, f, "1", 0, now)
			sent(t, f, "2", 10, now)
		}},
		{"new chat linked", func(t *testing.T, f tapFixture) {
			sent(t, f, "1", 9, now)
			sent(t, f, "2", 10, now)
			if err := f.store.ClearRelayRefires(t.Context(), f.accountID); err != nil {
				t.Fatalf("ClearRelayRefires: %v", err)
			}
		}},
	} {
		for _, action := range []string{"confirm", "snooze"} {
			t.Run(tc.name+" "+action, func(t *testing.T) {
				tg := newRecordingTG(t)
				f := linkedBotTap(t, tg)
				publishInboxKey(t, f.store, f.accountID)
				tc.seed(t, f)
				if err := f.store.RescheduleRelayRefire(t.Context(), f.accountID, time.Now().Add(time.Hour), "B", stem, "2", 10); err != nil {
					t.Fatalf("RescheduleRelayRefire: %v", err)
				}
				pending := func() []cloudstore.ScheduledPush {
					due, err := f.store.DueScheduledPushes(t.Context(), time.Now().Add(3*time.Hour))
					if err != nil || len(due) != 1 {
						t.Fatalf("DueScheduledPushes = %+v, %v; want the one repeat", due, err)
					}
					return due
				}
				before := pending()

				tap := callbackUpdate(stem+":"+action, 12345)
				for _, body := range []string{tap, tap, strings.Replace(tap, "cbq-1", "cbq-2", 1)} {
					if rec := postWebhook(t, f.top, f.childPath, f.secret, body); rec.Code != http.StatusOK {
						t.Fatalf("status = %d", rec.Code)
					}
				}

				if n := inboxCount(t, f.store, f.accountID); n != 0 {
					t.Errorf("queued %d events, want 0", n)
				}
				if after := pending(); !reflect.DeepEqual(after, before) {
					t.Errorf("repeat = %+v, want it unchanged: %+v", after, before)
				}
				tg.mu.Lock()
				defer tg.mu.Unlock()
				if len(tg.mu.edits) != 0 || len(tg.mu.deletes) != 0 {
					t.Errorf("edits = %v, deletes = %v; want no message touched", tg.mu.edits, tg.mu.deletes)
				}
				if len(tg.mu.answered) != 3 {
					t.Fatalf("answered = %v, want 3", tg.mu.answered)
				}
				for _, a := range tg.mu.answered {
					if !strings.Contains(a, callbackAckOutOfDate) {
						t.Errorf("answer = %v, want the nothing-added alert", a)
					}
				}
			})
		}
	}
}

// tapDuringDelete runs tap while the relay waits for Telegram to delete the
// previous reminder.
type tapDuringDelete struct {
	*TelegramAPI
	tap func()
}

func (s tapDuringDelete) DeleteReminder(ctx context.Context, accountID string, messageID int64) error {
	s.tap()
	return s.TelegramAPI.DeleteReminder(ctx, accountID, messageID)
}

// med-f4qe: deleting the previous reminder can take 15 s. A Confirm on the new one
// in that time counts, for its own medicine, and no repeat follows it.
func TestRelay_TapWhilePreviousReminderIsDeleted(t *testing.T) {
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	priv := publishInboxKey(t, f.store, f.accountID)
	now := time.Now().UTC()
	stem := "s:" + strconv.FormatInt(now.Add(-time.Hour).Unix(), 10)
	if _, err := f.db.ExecContext(t.Context(),
		`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_callback, tg_med_ids, tg_message_id, sent_at_unix) VALUES (?, ?, X'', 'telegram', ?, '1', 10, ?)`,
		f.accountID, now.Add(-time.Hour).Unix(), stem, now.Add(-time.Hour).Unix()); err != nil {
		t.Fatalf("seed previous reminder: %v", err)
	}
	if err := f.store.ReplaceSchedule(t.Context(), f.accountID, []cloudstore.ScheduledPushInput{
		{FireAt: now.Add(-time.Minute), Delivery: cloudstore.DeliveryTelegram, TGText: "Time to take", TGCallback: stem, TGMedIDs: "2"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}

	taps := 0
	NewRelay(f.store, &fakeSender{}, tapDuringDelete{f.api, func() {
		taps++
		// 1001 is the id recordingTG gives the first message it sends.
		body := strings.Replace(callbackUpdate(stem+":confirm", 12345), `"message_id":9,`, `"message_id":1001,`, 1)
		if rec := postWebhook(t, f.top, f.childPath, f.secret, body); rec.Code != http.StatusOK {
			t.Errorf("tap status = %d", rec.Code)
		}
	}}, 0).Tick(t.Context())

	if taps != 1 {
		t.Fatalf("previous reminder deleted %d times, want 1", taps)
	}
	events, err := f.store.ListInboxEvents(t.Context(), f.accountID, 10)
	if err != nil || len(events) != 1 {
		t.Fatalf("events = %d, %v; want 1", len(events), err)
	}
	opened, err := openInbox(priv, f.accountID, events[0].CT)
	if err != nil {
		t.Fatalf("openInbox: %v", err)
	}
	var got intakeSlotEvent
	if err := json.Unmarshal(opened, &got); err != nil {
		t.Fatalf("unmarshal sealed event: %v", err)
	}
	if !slices.Equal(got.MedicationIDs, []int64{2}) {
		t.Errorf("medicines = %v, want [2]", got.MedicationIDs)
	}
	var pending int
	if err := f.db.QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM scheduled_pushes WHERE account_id = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
		f.accountID, stem).Scan(&pending); err != nil || pending != 0 {
		t.Errorf("pending repeats = %d, %v; want 0", pending, err)
	}
	tg.mu.Lock()
	defer tg.mu.Unlock()
	if len(tg.mu.deletes) != 1 || !strings.Contains(tg.mu.deletes[0], `"message_id":10`) {
		t.Errorf("deletes = %v, want only the previous reminder", tg.mu.deletes)
	}
}
