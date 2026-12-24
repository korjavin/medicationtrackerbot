package cloudserver

import (
	"bytes"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// med-w6gx.58: unlinking the bot erases the readable reminder text waiting on
// the server, and nothing that has not learned of the unlink puts it back.

// readable counts the account's rows, sent or not, that hold text or
// medication ids.
func (c chainFixture) readable(t *testing.T) int {
	t.Helper()
	var n int
	if err := c.db.QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM scheduled_pushes WHERE account_id = ? AND (tg_text <> '' OR tg_med_ids <> '')`, c.accountID).Scan(&n); err != nil {
		t.Fatalf("count readable rows: %v", err)
	}
	return n
}

// clientRows renders the unsent client rows without their text.
func (c chainFixture) clientRows(t *testing.T) string {
	t.Helper()
	due, err := c.store.DueScheduledPushes(t.Context(), time.Now().Add(30*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	out := ""
	for _, p := range due {
		if p.Origin == cloudstore.PushOriginClient {
			out += fmt.Sprintf("%d %d %s %q %s\n", p.ID, p.FireAt.Unix(), p.Delivery, p.CT, p.TGCallback)
		}
	}
	return out
}

func (c chainFixture) unlink(t *testing.T) {
	t.Helper()
	rec := doReq(t, c.top, http.MethodDelete, "http://"+c.host+"/api/telegram", c.host, c.session, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE /api/telegram = %d, body %q", rec.Code, rec.Body.String())
	}
}

// entries: one row per delivery, all due an hour from now (or at fireAt).
func (c chainFixture) threeDeliveries(fireAt time.Time) string {
	return fmt.Sprintf(`{"fire_at_unix":%[1]d,"delivery":"telegram","tg_text":"Time to take: A","tg_callback":"s:%[1]d","tg_med_ids":"1"},`+
		`{"fire_at_unix":%[1]d,"delivery":"both","ct":"Ym90aA==","tg_text":"Time to take: B","tg_callback":"s:%[1]d","tg_med_ids":"2"},`+
		`{"fire_at_unix":%[1]d,"delivery":"webpush","ct":"d2Vi"}`, fireAt.Unix())
}

func TestTelegramUnlink_ErasesReadableTextOnly(t *testing.T) {
	c := newChainFixture(t)
	// A reminder already sent: its text went at the send, its medication ids
	// wait out the 48 h tap window (ScrubSentPushIdentity).
	c.put204(t, putBody(0, fmt.Sprintf(`{"fire_at_unix":%d,"delivery":"telegram","tg_text":"Weekly","tg_callback":"s:1767225600","tg_med_ids":"5"}`, time.Now().Add(-time.Minute).Unix()), ""))
	c.relay.Tick(t.Context())
	if _, err := c.store.CancelRelayRefire(t.Context(), c.accountID, "s:1767225600"); err != nil {
		t.Fatal(err)
	}
	c.put204(t, putBody(0, c.threeDeliveries(time.Now().Add(time.Hour)), ""))
	c.arm(t, c.stem, time.Now().Add(30*time.Minute), 7)         // the relay's hourly repeat
	c.arm(t, "w:6:20260720", time.Now().Add(30*time.Minute), 8) // a Telegram snooze
	before := c.clientRows(t)
	if n := c.readable(t); n != 5 {
		t.Fatalf("readable rows before the unlink = %d, want 5", n)
	}

	c.tg.srv.Close() // Telegram unreachable: the webhook delete is best effort
	c.unlink(t)

	if _, err := c.store.BotByAccount(t.Context(), c.accountID); err == nil {
		t.Fatal("bot row still there after the unlink")
	}
	if n := c.readable(t); n != 0 {
		t.Fatalf("%d rows still readable after the unlink", n)
	}
	if after := c.clientRows(t); after != before {
		t.Fatalf("client rows changed:\n%s\nwant\n%s", after, before)
	}
	for _, stem := range []string{c.stem, "w:6:20260720"} {
		if got := c.rows(t, stem, cloudstore.PushOriginRelayRefire); len(got) != 0 {
			t.Fatalf("re-fires of %s after the unlink = %+v, want none", stem, got)
		}
	}
}

// The web push half of a "both" row and a webpush row still go out, once; the
// Telegram half is skipped without an attempt or an error.
func TestTelegramUnlink_OtherChannelStillSends(t *testing.T) {
	c := newChainFixture(t)
	if err := c.store.UpsertPushSubscription(t.Context(), c.accountID, "https://push.example/ok", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}
	c.put204(t, putBody(0, c.threeDeliveries(time.Now().Add(-time.Minute)), ""))
	c.unlink(t)

	var logs bytes.Buffer
	captureSlog(t, slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn}))

	web, tg := &fakeSender{goneFor: map[string]bool{}}, &fakeTGSender{}
	relay := NewRelay(c.store, web, tg, 0)
	relay.Tick(t.Context())
	relay.Tick(t.Context())
	if len(web.sent) != 2 || string(web.sent[0].ct) != "both" || string(web.sent[1].ct) != "web" {
		t.Fatalf("web pushes = %+v, want both and web once each", web.sent)
	}
	if len(tg.sent) != 0 {
		t.Fatalf("telegram attempts = %v, want none", tg.sent)
	}
	if logs.Len() != 0 {
		t.Fatalf("relay logged: %s", logs.String())
	}
	if due := c.clientRows(t); due != "" {
		t.Fatalf("rows left unsent: %s", due)
	}
}

// Every route a device can still use after another one unlinked, and the
// relay's own in-flight re-fire: accepted as today, stored without text.
func TestTelegramUnlink_StaleWritersCannotRestoreText(t *testing.T) {
	c := newChainFixture(t)
	c.unlink(t)

	due := fmt.Sprintf(`{"fire_at_unix":%d,"delivery":"telegram","tg_text":"Time to take: A","tg_callback":%q,"tg_med_ids":"1"},`, c.slot.Unix(), c.stem)
	c.put204(t, putBody(0, due+c.threeDeliveries(time.Now().Add(time.Hour)), c.listed("1", "Time to take: A")))
	// The due row is kept by the next PUT and rewritten from its chains.
	c.put204(t, putBody(0, c.threeDeliveries(time.Now().Add(time.Hour)), c.listed("1", "Time to take: A")))
	for _, flags := range []string{`,"keep_fire_at":true`, `,"keep_fire_at":true,"ensure":true`, ``} {
		body := fmt.Sprintf(`{"callback":%q,"med_ids":"1","text":"Time to take: A"%s}`, c.stem, flags)
		rec := doReq(t, c.top, http.MethodPost, "http://"+c.host+"/api/telegram/rearm-refire", c.host, c.session, []byte(body))
		if rec.Code != http.StatusNoContent {
			t.Fatalf("rearm %s = %d, body %q", flags, rec.Code, rec.Body.String())
		}
	}
	c.arm(t, c.stem, time.Now().Add(time.Hour), 9) // a send or tap that crossed the unlink

	if n := c.readable(t); n != 0 {
		t.Fatalf("%d rows readable again after the unlink", n)
	}
	if got := c.rows(t, c.stem, cloudstore.PushOriginClient); len(got) != 1 {
		t.Fatalf("due client rows = %+v, want the row kept", got)
	}
}

// Linking again and uploading the schedule brings the texts back.
func TestTelegramUnlink_RelinkRefills(t *testing.T) {
	c := newChainFixture(t)
	entries := c.threeDeliveries(time.Now().Add(-time.Minute))
	c.put204(t, putBody(0, entries, ""))
	c.unlink(t)
	addBotRow(t, c.store, c.accountID)
	c.put204(t, putBody(0, entries, ""))

	tg := &fakeTGSender{}
	NewRelay(c.store, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(t.Context())
	if len(tg.sent) != 2 || tg.sent[0] != "Time to take: A" || tg.sent[1] != "Time to take: B" {
		t.Fatalf("telegram sends after the relink = %v, want A and B once each", tg.sent)
	}
}

// Unlinked, a new bot, Start pressed, and no upload since: a due row that has
// lost its text sends one neutral message without buttons, whatever it was
// about, and nothing of it is stored. The next upload brings the text back.
func TestTelegramUnlink_RelinkWithoutUploadSendsNeutralMessage(t *testing.T) {
	for _, tc := range []struct {
		delivery, stem string
		web            int
	}{
		{"telegram", "", 0}, // "" = the fixture's dose stem
		{"both", "", 1},
		{"telegram", "w:6:20260720", 0},
	} {
		t.Run(tc.delivery+" "+tc.stem, func(t *testing.T) {
			c := newChainFixture(t)
			if err := c.store.UpsertPushSubscription(t.Context(), c.accountID, "https://push.example/ok", "p256dh", "auth", time.Now().UTC()); err != nil {
				t.Fatalf("UpsertPushSubscription: %v", err)
			}
			stem, ids := tc.stem, ""
			if stem == "" {
				stem, ids = c.stem, "1"
			}
			entry := fmt.Sprintf(`{"fire_at_unix":%d,"delivery":%q,"ct":"Ym90aA==","tg_text":"Secret name","tg_callback":%q,"tg_med_ids":%q}`,
				time.Now().Add(-time.Minute).Unix(), tc.delivery, stem, ids)
			c.put204(t, putBody(0, entry, ""))
			c.unlink(t)
			addBotRow(t, c.store, c.accountID)
			if err := c.store.LinkChat(t.Context(), c.accountID, "secret", 12345, time.Now()); err != nil {
				t.Fatalf("LinkChat: %v", err)
			}

			var logs bytes.Buffer
			captureSlog(t, slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn}))
			web, tg := &fakeSender{goneFor: map[string]bool{}}, &fakeTGSender{}
			relay := NewRelay(c.store, web, tg, 0)
			relay.Tick(t.Context())
			relay.Tick(t.Context())

			if len(tg.sent) != 1 || tg.sent[0] != "You have a reminder due now. Open the app to see what it is." || tg.callbacks[0] != "" {
				t.Fatalf("telegram sends = %q with stems %q, want one neutral message without buttons", tg.sent, tg.callbacks)
			}
			if len(web.sent) != tc.web {
				t.Fatalf("web pushes = %d, want %d", len(web.sent), tc.web)
			}
			if got := c.rows(t, stem, cloudstore.PushOriginRelayRefire); len(got) != 0 {
				t.Fatalf("repeat rows = %+v, want none", got)
			}
			if n := c.readable(t); n != 0 {
				t.Fatalf("%d rows hold text or ids after the neutral message", n)
			}
			if id, err := c.store.LastReminderMessageID(t.Context(), c.accountID, stem); err != nil || id != 0 {
				t.Fatalf("message id stored = %d, %v; want 0", id, err)
			}
			if n := bytes.Count(logs.Bytes(), []byte("\n")); n != 1 || !bytes.Contains(logs.Bytes(), []byte("accountID="+c.accountID)) || !bytes.Contains(logs.Bytes(), []byte(" id=")) {
				t.Fatalf("logs = %q, want one line with the account and row id", logs.String())
			}

			c.put204(t, putBody(0, entry, ""))
			relay.Tick(t.Context())
			if len(tg.sent) != 2 || tg.sent[1] != "Secret name" || tg.callbacks[1] != stem {
				t.Fatalf("after the upload: sends %q with stems %q, want the text and its buttons back", tg.sent, tg.callbacks)
			}
		})
	}
}

// A send that crossed the unlink files the old chat's message id after the
// cleanup. Linking a bot clears it again, so nothing in the new chat is ever
// deleted by that number.
func TestTelegramUnlink_LateSendLeavesNoMessageIDForNextBot(t *testing.T) {
	c := newChainFixture(t)
	c.put204(t, putBody(0, fmt.Sprintf(`{"fire_at_unix":%d,"delivery":"telegram","tg_text":"Time to take: A","tg_callback":%q,"tg_med_ids":"1"}`, c.slot.Unix(), c.stem), ""))
	due, err := c.store.DueScheduledPushes(t.Context(), time.Now())
	if err != nil || len(due) != 1 {
		t.Fatalf("due rows = %+v, %v; want one", due, err)
	}
	c.unlink(t)
	if err := c.store.MarkPushSent(t.Context(), due[0].ID, time.Now(), 42); err != nil {
		t.Fatal(err)
	}
	c.arm(t, c.stem, time.Now().Add(time.Hour), 42)

	addBotRow(t, c.store, c.accountID)
	if id, err := c.store.LastReminderMessageID(t.Context(), c.accountID, c.stem); err != nil || id != 0 {
		t.Fatalf("message id on file for the new bot = %d, %v; want 0", id, err)
	}
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 0 {
		t.Fatalf("re-fires carried over to the new bot: %+v", got)
	}
}

// A schedule upload in flight while another device unlinks: either order ends
// with no text.
func TestTelegramUnlink_RacingUpload(t *testing.T) {
	c := newChainFixture(t)
	body := putBody(0, c.threeDeliveries(time.Now().Add(time.Hour)), c.listed("1", "Time to take: A"))
	for range 20 {
		addBotRow(t, c.store, c.accountID)
		var wg sync.WaitGroup
		wg.Go(func() { c.putRaw(t, body) })
		wg.Go(func() {
			if err := c.store.DeleteBot(t.Context(), c.accountID); err != nil {
				t.Errorf("DeleteBot: %v", err)
			}
		})
		wg.Wait()
		if n := c.readable(t); n != 0 {
			t.Fatalf("%d rows readable after a racing upload", n)
		}
	}
}
