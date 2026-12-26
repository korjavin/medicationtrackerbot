package cloudserver

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

type sentPush struct {
	endpoint string
	ct       []byte
	keys     cloudstore.AccountVAPIDKeys
}

// fakeSender never touches the network: it records every send and reports a
// canned status per endpoint, so the relay contract test controls exactly
// which subscriptions look "gone".
type fakeSender struct {
	sent    []sentPush
	goneFor map[string]bool
}

func (f *fakeSender) Send(ctx context.Context, sub cloudstore.PushSubscription, keys cloudstore.AccountVAPIDKeys, ct []byte) (int, error) {
	f.sent = append(f.sent, sentPush{endpoint: sub.Endpoint, ct: ct, keys: keys})
	if f.goneFor[sub.Endpoint] {
		return http.StatusGone, nil
	}
	return http.StatusCreated, nil
}

// addBotRow gives the account a bot row: without one the store keeps no
// Telegram text (med-w6gx.58).
func addBotRow(t *testing.T, store *cloudstore.Repo, accountID string) {
	t.Helper()
	if err := store.UpsertBot(t.Context(), cloudstore.TGBot{
		AccountID: accountID, BotID: 909, BotUsername: "mt_test_bot", TokenCT: []byte("ct"), TokenNonce: []byte("nonce"),
		Kind: "byo", WebhookSecret: "secret", CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}
}

func putSchedule(t *testing.T, h http.Handler, host string, session *http.Cookie, req putScheduleRequest) {
	t.Helper()
	body, _ := json.Marshal(req)
	r := httptest.NewRequest(http.MethodPut, "/api/push/schedule", bytes.NewReader(body))
	r.Host = host
	r.AddCookie(session)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT /api/push/schedule status = %d, body %q", rec.Code, rec.Body.String())
	}
}

// TestRelay_DueSelection_ReplaceAll_DisablesGone guards the relay contract:
// only due-and-only-due entries fire, replace-all drops old unsent future
// entries but never already-sent ones, and a 410-reporting endpoint gets
// disabled.
func TestRelay_DueSelection_ReplaceAll_DisablesGone(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)

	ctx := context.Background()
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/ok", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/gone", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}

	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: time.Now().Add(-time.Minute).Unix(), CT: []byte("due-ct")},
		{FireAtUnix: time.Now().Add(24 * time.Hour).Unix(), CT: []byte("future-ct")},
	}})

	sender := &fakeSender{goneFor: map[string]bool{"https://push.example/gone": true}}
	relay := NewRelay(store, sender, nil, 0)
	relay.Tick(ctx)

	if len(sender.sent) != 2 {
		t.Fatalf("expected 2 sends (1 due entry x 2 subscriptions), got %d: %+v", len(sender.sent), sender.sent)
	}
	for _, s := range sender.sent {
		if string(s.ct) != "due-ct" {
			t.Errorf("sent ct = %q, want %q — future entry must not fire yet", s.ct, "due-ct")
		}
	}

	subs, err := store.List(ctx, account.ID)
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(subs) != 1 || subs[0].Endpoint != "https://push.example/ok" {
		t.Fatalf("expected only the healthy subscription to remain enabled, got %+v", subs)
	}

	// Replace-all: the already-sent "due-ct" entry must survive (relay never
	// re-sends it); the still-unsent "future-ct" entry must be dropped.
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: time.Now().Add(-time.Minute).Unix(), CT: []byte("second-due-ct")},
	}})

	sender2 := &fakeSender{goneFor: map[string]bool{}}
	relay2 := NewRelay(store, sender2, nil, 0)
	relay2.Tick(ctx)

	if len(sender2.sent) != 1 || string(sender2.sent[0].ct) != "second-due-ct" {
		t.Fatalf("expected only the new due entry to fire (old future entry dropped by replace-all), got %+v", sender2.sent)
	}
}

// TestRelay_StaleSyncSweep guards the dry-queue safety net: an account whose
// queue has run FULLY dry gets warned even though it synced seconds ago (bd
// med-2lx — the browser owns the horizon, so "synced recently" says nothing
// about whether any reminder is still queued), an account that never scheduled
// a reminder is left alone, and a second sweep within the cooldown doesn't
// re-warn.
func TestRelay_StaleSyncSweep(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)

	ctx := context.Background()
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/ok", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}

	// The queue's only entry is due, and a tick fires it — leaving the account
	// with ZERO unsent rows. That is the production failure state: the old
	// INNER JOIN over unsent rows dropped such an account entirely, so the one
	// case that most needs the warning was the one case that could never get it.
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: time.Now().Add(-time.Minute).Unix(), CT: []byte("last-ct")},
	}})
	// med-ei2: the PUT above stamped last_schedule_unix with ~now, which now
	// reads as an active client. This test pins the ROTTED horizon (uploaded
	// long ago, just exhausted), so re-stamp the same entry with an old PUT
	// instant — still non-empty, so the sweep must warn — before the tick
	// fires it. (An empty re-stamp here would read as 'deliberately off'.)
	if err := store.ReplaceSchedule(ctx, account.ID, []cloudstore.ScheduledPushInput{
		{FireAt: time.Now().Add(-time.Minute), CT: []byte("last-ct")},
	}, time.Now().Add(-200*time.Hour)); err != nil {
		t.Fatalf("ReplaceSchedule (backdate stamp): %v", err)
	}
	NewRelay(store, &fakeSender{}, nil, 0).Tick(ctx)

	// Sync at NOW, not backdated: an account draining Telegram taps looks
	// freshly synced while its horizon rots, so recency must not gate the warning.
	if _, err := store.ListOps(ctx, account.ID, 0, 100, time.Now()); err != nil {
		t.Fatalf("ListOps (touch sync): %v", err)
	}

	// A second account that syncs and has a live subscription but never
	// scheduled a reminder has an "empty queue" too — and must stay silent.
	other, _ := setupInvite(t, store)
	if err := store.UpsertPushSubscription(ctx, other.ID, "https://push.example/other", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription (other): %v", err)
	}
	if _, err := store.ListOps(ctx, other.ID, 0, 100, time.Now()); err != nil {
		t.Fatalf("ListOps (other): %v", err)
	}

	// bd med-erq1.2: the dry account's phone shell gets the same warning over
	// native push; the silent account's token gets nothing.
	for acct, tok := range map[string]string{account.ID: "ios-dry", other.ID: "ios-other"} {
		if err := store.UpsertNativePushToken(ctx, acct, cloudstore.NativePushIOS, tok, time.Now().UTC()); err != nil {
			t.Fatalf("UpsertNativePushToken: %v", err)
		}
	}
	native := &fakeNativeSender{}

	sender := &fakeSender{goneFor: map[string]bool{}}
	relay := NewRelay(store, sender, nil, 120*time.Hour)
	relay.SetNativePush(map[string]NativePushSender{cloudstore.NativePushIOS: native})
	relay.StaleSyncSweep(ctx)

	if len(sender.sent) != 1 || sender.sent[0].endpoint != "https://push.example/ok" {
		t.Fatalf("expected exactly 1 warning send, to the dry account, got %d: %+v", len(sender.sent), sender.sent)
	}
	if len(native.sent) != 1 || native.sent[0] != "ios-dry/dry-queue" {
		t.Fatalf("native sends = %v, want [ios-dry/dry-queue]", native.sent)
	}
	var payload struct {
		Kind  string `json:"kind"`
		Title string `json:"title"`
		Body  string `json:"body"`
	}
	if err := json.Unmarshal(sender.sent[0].ct, &payload); err != nil {
		t.Fatalf("unmarshal warning payload: %v", err)
	}
	if payload.Kind != "server-warning" || payload.Body == "" {
		t.Fatalf("unexpected warning payload: %+v", payload)
	}

	// A second sweep right away must not re-warn within the cooldown.
	sender2 := &fakeSender{goneFor: map[string]bool{}}
	relay2 := NewRelay(store, sender2, nil, 120*time.Hour)
	relay2.StaleSyncSweep(ctx)
	if len(sender2.sent) != 0 {
		t.Fatalf("expected no re-warn within cooldown, got %+v", sender2.sent)
	}
}

// linkedDryAccount is an account with a linked chat and a push device whose app
// was last open at lastOpen: one upload with a reminder a day, at the hour of
// lastOpen+after, for 8 days (reminders.js MED_FORECAST_DAYS).
func linkedDryAccount(t *testing.T, store *cloudstore.Repo, lastOpen time.Time, after time.Duration, delivery string) string {
	t.Helper()
	ctx := t.Context()
	account, _ := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	if err := store.LinkChat(ctx, account.ID, "secret", 100, lastOpen); err != nil {
		t.Fatalf("LinkChat: %v", err)
	}
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/"+account.ID, "p256dh", "auth", lastOpen); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}
	var entries []cloudstore.ScheduledPushInput
	for d := range 8 {
		entries = append(entries, cloudstore.ScheduledPushInput{
			FireAt: lastOpen.Add(after + time.Duration(d)*24*time.Hour), CT: []byte("ct"), Delivery: delivery, TGText: "Time to take: X",
		})
	}
	if err := store.ReplaceSchedule(ctx, account.ID, entries, lastOpen); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}
	return account.ID
}

// TestRelay_StaleSyncSweep_Telegram pins bd med-xpso: with Telegram reminders
// on, the dry-queue notice also goes to the chat, at the hour of the person's
// own reminders: daily from day 5 to day 14 after the app was last open, then
// every 7th day, until it is opened or 90 days have passed. The push goes daily at the same time,
// whatever Telegram answers. Sweeps run twice an hour here, as after restarts.
func TestRelay_StaleSyncSweep_Telegram(t *testing.T) {
	lastOpen := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name     string
		delivery string
		noDevice bool
		err      error // *tgclient.apiError reads like this for a blocked bot; SendReminder returns it as is
	}{
		{"both", cloudstore.DeliveryBoth, false, nil},
		{"telegram only, no push device", cloudstore.DeliveryTelegram, true, nil},
		{"blocked bot", cloudstore.DeliveryBoth, false, errors.New("telegram api error 403: Forbidden: bot was blocked by the user")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := setupStore(t)
			account := linkedDryAccount(t, store, lastOpen, 8*time.Hour, tc.delivery) // 20:00
			if tc.noDevice {
				if err := store.DeletePushSubscription(t.Context(), account, "https://push.example/"+account); err != nil {
					t.Fatalf("DeletePushSubscription: %v", err)
				}
			}
			push, tg := &fakeSender{}, &fakeTGSender{err: tc.err}
			relay := NewRelay(store, push, tg, 0)
			var tgDays, pushDays []int
			sweep := func(now time.Time) {
				relay.now = func() time.Time { return now }
				p, m := len(push.sent), len(tg.sent)
				relay.StaleSyncSweep(t.Context())
				day := int(now.Sub(lastOpen.Truncate(24*time.Hour)) / (24 * time.Hour))
				for range len(push.sent) - p {
					pushDays = append(pushDays, day)
				}
				for range len(tg.sent) - m {
					tgDays = append(tgDays, day)
				}
				if len(push.sent)+len(tg.sent) > p+m && now.Hour() != 20 {
					t.Errorf("notice at %s, want the hour of the reminders (20:00)", now)
				}
			}
			for now := lastOpen.Add(7 * time.Minute); now.Before(lastOpen.Add(36 * 24 * time.Hour)); now = now.Add(30 * time.Minute) {
				sweep(now)
			}
			if got, want := fmt.Sprint(tgDays), "[5 6 7 8 9 10 11 12 13 14 21 28 35]"; got != want {
				t.Errorf("telegram days = %s, want %s", got, want)
			}
			if tc.noDevice {
				if len(pushDays) != 0 {
					t.Errorf("push days = %v without a device", pushDays)
				}
				silent, err := store.StaleTelegramAccounts(t.Context(), relay.now(), 120*time.Hour, time.Time{})
				if err != nil || len(silent) != 1 {
					t.Fatalf("StaleTelegramAccounts = %+v, %v", silent, err)
				}
				if got := silent[0].LastWarned; got.Before(lastOpen.Add(35 * 24 * time.Hour)) {
					t.Errorf("last warned %s, want day 35", got)
				}
			} else if len(pushDays) != 31 || pushDays[0] != 5 || pushDays[30] != 35 {
				t.Errorf("push days = %v, want one on each of days 5 to 35", pushDays)
			}
			if tg.sent[0] != staleTelegramText || tg.callbacks[0] != "" {
				t.Errorf("message = %q with callback %q, want the fixed text without buttons", tg.sent[0], tg.callbacks[0])
			}

			// The app is opened: a new upload, and silence.
			opened := lastOpen.Add(36 * 24 * time.Hour)
			if err := store.ReplaceSchedule(t.Context(), account, []cloudstore.ScheduledPushInput{
				{FireAt: opened.Add(8 * time.Hour), CT: []byte("ct"), Delivery: tc.delivery, TGText: "Time to take: X"},
			}, opened); err != nil {
				t.Fatalf("ReplaceSchedule: %v", err)
			}
			tgDays, pushDays = nil, nil
			for now := opened; now.Before(opened.Add(4 * 24 * time.Hour)); now = now.Add(time.Hour) {
				sweep(now)
			}
			if len(tgDays)+len(pushDays) != 0 {
				t.Errorf("after the app was opened: telegram %v, push %v, want none", tgDays, pushDays)
			}
		})
	}
}

// The first sweeps after the deploy meet many accounts that have been silent for
// weeks (bd med-xpso). Each gets one message within the week, at its own hour,
// so they don't all go out at once. One silent for a year gets none, and its
// daily push all the same. Without a Telegram sender the push rule stays as it
// was.
func TestRelay_StaleSyncSweep_TelegramFirstWeek(t *testing.T) {
	store := setupStore(t)
	deploy := time.Date(2026, 12, 26, 9, 30, 0, 0, time.UTC)
	const accounts = 24
	for i := range accounts {
		linkedDryAccount(t, store, deploy.Add(-time.Duration(30+i%7)*24*time.Hour), time.Duration(i)*time.Hour, cloudstore.DeliveryTelegram)
	}
	year := linkedDryAccount(t, store, deploy.Add(-365*24*time.Hour), 12*time.Hour, cloudstore.DeliveryBoth)
	push, tg := &fakeSender{}, &fakeTGSender{}
	relay := NewRelay(store, push, tg, 0)
	most := 0
	for h := range 7 * 24 {
		relay.now = func() time.Time { return deploy.Add(time.Duration(h) * time.Hour) }
		before := len(tg.sent)
		relay.StaleSyncSweep(t.Context())
		most = max(most, len(tg.sent)-before)
	}
	got := map[string]int{}
	for _, a := range tg.accounts {
		got[a]++
	}
	if len(got) != accounts || len(tg.sent) != accounts {
		t.Errorf("%d messages to %d accounts in the first week, want one to each of %d", len(tg.sent), len(got), accounts)
	}
	if got[year] != 0 {
		t.Errorf("silent for a year: %d Telegram messages, want none", got[year])
	}
	silent, err := store.StaleTelegramAccounts(t.Context(), relay.now(), defaultDryQueueWarnWithin, time.Time{})
	if err != nil || len(silent) != accounts {
		t.Errorf("%d Telegram plans on record (%v), want the year-old one forgotten", len(silent), err)
	}
	yearPushes := 0
	for _, p := range push.sent {
		if p.endpoint == "https://push.example/"+year {
			yearPushes++
		}
	}
	if yearPushes != 7 {
		t.Errorf("silent for a year: %d pushes in a week, want 7", yearPushes)
	}
	if most > 2 {
		t.Errorf("one sweep sent %d messages, want them spread by hour", most)
	}

	noBot := &fakeSender{}
	relay = NewRelay(store, noBot, nil, 0)
	relay.now = func() time.Time { return deploy.Add(30 * 24 * time.Hour) }
	relay.StaleSyncSweep(t.Context())
	if len(noBot.sent) != accounts+1 {
		t.Errorf("without a telegram sender: %d pushes, want %d", len(noBot.sent), accounts+1)
	}
}

// relink unlinks the account's chat, runs between, and links the chat again.
func relink(t *testing.T, store *cloudstore.Repo, account string, between func()) {
	t.Helper()
	if err := store.DeleteBot(t.Context(), account); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}
	between()
	addBotRow(t, store, account)
	if err := store.LinkChat(t.Context(), account, "secret", 100, time.Now()); err != nil {
		t.Fatalf("LinkChat: %v", err)
	}
}

// With the last plan empty, push only or unlinked, the push keeps the old rule
// and nothing goes to Telegram (bd med-xpso). A plan whose only reminder was
// cancelled keeps its own hour, never an older plan's, and so does a workout. A
// relay without a Telegram sender is the old rule, so it says what each account
// got before.
func TestRelay_StaleSyncSweep_PushWithoutMedReminders(t *testing.T) {
	lastOpen := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	end := lastOpen.Add(20 * 24 * time.Hour)
	const slot = "s:1767384000"
	upload := func(t *testing.T, store *cloudstore.Repo, account string, at time.Time, entries ...cloudstore.ScheduledPushInput) {
		t.Helper()
		if err := store.ReplaceSchedule(t.Context(), account, entries, at); err != nil {
			t.Fatalf("ReplaceSchedule: %v", err)
		}
	}
	reminder := func(after time.Duration, callback string) cloudstore.ScheduledPushInput {
		return cloudstore.ScheduledPushInput{FireAt: lastOpen.Add(after), CT: []byte("ct"), Delivery: cloudstore.DeliveryBoth, TGText: "X", TGCallback: callback}
	}
	// The app cancels the slot, as PushAPI's cancel route does.
	cancel := func(t *testing.T, store *cloudstore.Repo, account string) {
		t.Helper()
		if err := store.CancelClientPushes(t.Context(), account, slot, lastOpen.Add(8*time.Hour)); err != nil {
			t.Fatalf("CancelClientPushes: %v", err)
		}
	}
	for _, tc := range []struct {
		name        string
		lastPlan    func(t *testing.T, store *cloudstore.Repo, account string)
		before, now string
	}{
		{"empty upload: reminders switched off", func(t *testing.T, store *cloudstore.Repo, account string) {
			// Yesterday's reminder is still on record.
			upload(t, store, account, lastOpen.Add(-48*time.Hour), reminder(-24*time.Hour, slot))
			upload(t, store, account, lastOpen)
		}, "none", "none"},
		{"no client row, a relay re-fire", func(t *testing.T, store *cloudstore.Repo, account string) {
			upload(t, store, account, lastOpen, reminder(8*time.Hour, slot))
			if err := store.RescheduleRelayRefire(t.Context(), account, lastOpen.Add(9*time.Hour), "X", slot, "", 0); err != nil {
				t.Fatalf("RescheduleRelayRefire: %v", err)
			}
			cancel(t, store, account)
		}, "15 from 01-06 12:00", "15 from 01-06 20:00"},
		{"push only before, the Telegram plan's only row cancelled", func(t *testing.T, store *cloudstore.Repo, account string) {
			old := reminder(-24*time.Hour, "s:1")
			old.Delivery = cloudstore.DeliveryWebPush
			upload(t, store, account, lastOpen.Add(-48*time.Hour), old)
			upload(t, store, account, lastOpen, reminder(8*time.Hour, slot))
			cancel(t, store, account)
		}, "15 from 01-06 12:00", "15 from 01-06 20:00"},
		{"Telegram before at 01:00, the last plan's only row cancelled", func(t *testing.T, store *cloudstore.Repo, account string) {
			upload(t, store, account, lastOpen.Add(-48*time.Hour), reminder(-35*time.Hour, "s:1"))
			upload(t, store, account, lastOpen, reminder(8*time.Hour, slot))
			cancel(t, store, account)
		}, "15 from 01-06 12:00", "15 from 01-06 20:00"},
		{"unlinked", func(t *testing.T, store *cloudstore.Repo, account string) {
			upload(t, store, account, lastOpen, reminder(8*time.Hour, slot))
			if err := store.DeleteBot(t.Context(), account); err != nil {
				t.Fatalf("DeleteBot: %v", err)
			}
		}, "15 from 01-06 12:00", "15 from 01-06 12:00"},
		{"unlinked, a late upload from another device, linked again", func(t *testing.T, store *cloudstore.Repo, account string) {
			upload(t, store, account, lastOpen, reminder(8*time.Hour, slot))
			relink(t, store, account, func() { upload(t, store, account, lastOpen, reminder(8*time.Hour, slot)) })
		}, "15 from 01-06 12:00", "15 from 01-06 12:00"},
		{"push only an hour after the last Telegram reminder", func(t *testing.T, store *cloudstore.Repo, account string) {
			last := reminder(9*time.Hour, "")
			last.Delivery = cloudstore.DeliveryWebPush
			upload(t, store, account, lastOpen, reminder(8*time.Hour, slot), last)
		}, "15 from 01-06 12:00", "15 from 01-06 12:00"},
		{"Telegram and push only at the last time", func(t *testing.T, store *cloudstore.Repo, account string) {
			last := reminder(8*time.Hour, "")
			last.Delivery = cloudstore.DeliveryWebPush
			upload(t, store, account, lastOpen, last, reminder(8*time.Hour, slot))
		}, "15 from 01-06 12:00", "15 from 01-06 20:00"},
		{"switched to push only", func(t *testing.T, store *cloudstore.Repo, account string) {
			upload(t, store, account, lastOpen.Add(-48*time.Hour), reminder(-24*time.Hour, slot))
			plan := reminder(8*time.Hour, "")
			plan.Delivery = cloudstore.DeliveryWebPush
			upload(t, store, account, lastOpen, plan)
		}, "15 from 01-06 12:00", "15 from 01-06 12:00"},
		{"workouts only", func(t *testing.T, store *cloudstore.Repo, account string) {
			upload(t, store, account, lastOpen, reminder(20*time.Hour, "w:3:20260102"), reminder((7*24+20)*time.Hour, "w:3:20260109"))
		}, "15 from 01-06 12:00", "15 from 01-07 08:00"},
	} {
		tg := &fakeTGSender{}
		for _, side := range []struct {
			name string
			tg   TelegramSender
			want string
		}{{"before", nil, tc.before}, {"now", tg, tc.now}} {
			t.Run(tc.name+"/"+side.name, func(t *testing.T) {
				store := setupStore(t)
				account := linkedDryAccount(t, store, lastOpen, 8*time.Hour, cloudstore.DeliveryBoth)
				tc.lastPlan(t, store, account)
				push := &fakeSender{}
				relay := NewRelay(store, push, side.tg, 0)
				var at []time.Time
				for now := lastOpen; now.Before(end); now = now.Add(time.Hour) {
					relay.now = func() time.Time { return now }
					sent := len(push.sent)
					relay.StaleSyncSweep(t.Context())
					for range len(push.sent) - sent {
						at = append(at, now)
					}
				}
				got := "none"
				if len(at) > 0 {
					got = fmt.Sprintf("%d from %s", len(at), at[0].Format("01-02 15:04"))
				}
				for i := 1; i < len(at); i++ {
					if at[i].Sub(at[i-1]) != 24*time.Hour {
						t.Errorf("pushes at %s and %s, want one a day", at[i-1], at[i])
					}
				}
				if got != side.want {
					t.Errorf("pushes: %s, want %s", got, side.want)
				}
				// Telegram gets the notice exactly when the push moved to its hour.
				if side.tg != nil && (len(tg.sent) > 0) != (tc.now != tc.before) {
					t.Errorf("%d Telegram messages", len(tg.sent))
				}
			})
		}
	}
}

// notices counts the dry-queue notices among everything sent.
func notices(push *fakeSender, tg *fakeTGSender) (pushes, messages int) {
	for _, p := range push.sent {
		if bytes.Equal(p.ct, staleSyncWarningPayload) {
			pushes++
		}
	}
	for _, text := range tg.sent {
		if text == staleTelegramText {
			messages++
		}
	}
	return pushes, messages
}

// Restarts less than an hour apart never reach the hourly sweep. The one at
// startup still sends the day's notice, once (bd med-xpso). synctest's clock
// runs the real tickers.
func TestRelay_Run_StaleNoticeAcrossRestarts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := setupStore(t)
		linkedDryAccount(t, store, time.Now(), 8*time.Hour, cloudstore.DeliveryBoth)
		time.Sleep(5 * 24 * time.Hour) // the first notice is due 8 hours from here
		push, tg := &fakeSender{}, &fakeTGSender{}
		for range 36 { // a day
			relay := NewRelay(store, push, tg, 0)
			ctx, cancel := context.WithCancel(t.Context())
			go relay.Run(ctx)
			// Not on a tick: a query cut off by the cancel can lose the in-memory database.
			time.Sleep(40*time.Minute + 10*time.Second)
			cancel()
			synctest.Wait()
		}
		if p, m := notices(push, tg); p != 1 || m != 1 {
			t.Errorf("%d pushes and %d Telegram messages in a day of restarts, want one of each", p, m)
		}
	})
}

// slowNoticeSender lets every stale notice run into the bot client's timeout
// (tgclient.New, 15s) and records when a reminder goes out.
type slowNoticeSender struct {
	fakeTGSender
	reminders []time.Time
	accounts  []string // of the notices
}

func (s *slowNoticeSender) SendReminder(ctx context.Context, accountID, text, callbackStem string) (int64, error) {
	if text != staleTelegramText {
		s.reminders = append(s.reminders, time.Now())
		return 1, nil
	}
	s.accounts = append(s.accounts, accountID)
	_, _ = s.fakeTGSender.SendReminder(ctx, accountID, text, callbackStem)
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	<-ctx.Done()
	return 0, ctx.Err()
}

type forgetFails struct{ *cloudstore.Repo }

func (forgetFails) ForgetTelegramPlans(context.Context, time.Time) error { return errors.New("busy") }

// A plan that turned 90 days old while a server without the clean-up ran (bd
// med-xpso): the first sweep after the update sends nothing to Telegram, even
// when the clean-up itself fails, and it empties both columns. The push goes on.
func TestRelay_StaleSyncSweep_TelegramPlanExpiredBeforeUpdate(t *testing.T) {
	store := setupStore(t)
	lastOpen := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	account := linkedDryAccount(t, store, lastOpen, 8*time.Hour, cloudstore.DeliveryBoth)
	update := lastOpen.Add(91*24*time.Hour + 8*time.Hour) // a weekly day, at its hour
	for _, tc := range []struct {
		name  string
		store relayStore
		gone  bool
	}{{"clean-up fails", forgetFails{store}, false}, {"first sweep", store, true}} {
		push, tg := &fakeSender{}, &fakeTGSender{}
		relay := NewRelay(tc.store, push, tg, 0)
		relay.now = func() time.Time { return update }
		relay.StaleSyncSweep(t.Context())
		if len(tg.sent) != 0 || len(push.sent) != 1 {
			t.Errorf("%s: %d Telegram messages and %d pushes, want 0 and 1", tc.name, len(tg.sent), len(push.sent))
		}
		at, err := store.TelegramPlanAt(t.Context(), account)
		if err != nil || at.Equal(time.Unix(0, 0)) != tc.gone {
			t.Errorf("%s: plan on record from %v (%v), want gone: %v", tc.name, at, err, tc.gone)
		}
		update = update.Add(24 * time.Hour)
	}
}

// silentAtNoticeTime is a store with five silent accounts whose notice is due
// now. Call it in a synctest bubble.
func silentAtNoticeTime(t *testing.T) *cloudstore.Repo {
	t.Helper()
	store := setupStore(t)
	for range 5 {
		linkedDryAccount(t, store, time.Now(), time.Hour, cloudstore.DeliveryTelegram)
	}
	time.Sleep(5*24*time.Hour + time.Hour)
	// Their own reminders so far.
	NewRelay(store, &fakeSender{}, &fakeTGSender{}, 0).Tick(t.Context())
	return store
}

// However many silent accounts the stale sweep at startup has to wait for, due
// reminders go out with the next tick, also one that falls due while it runs
// (bd med-xpso).
func TestRelay_Run_DueRemindersDuringStartSweep(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := silentAtNoticeTime(t)
		linkedDryAccount(t, store, time.Now(), time.Second, cloudstore.DeliveryTelegram)
		linkedDryAccount(t, store, time.Now(), 46*time.Second, cloudstore.DeliveryTelegram)
		time.Sleep(time.Second)

		tg := &slowNoticeSender{}
		start := time.Now()
		ctx, cancel := context.WithCancel(t.Context())
		go NewRelay(store, &fakeSender{}, tg, 0).Run(ctx)
		time.Sleep(3*time.Minute + 10*time.Second)
		cancel()
		synctest.Wait()
		if len(tg.reminders) != 2 || tg.reminders[0].Sub(start) != 30*time.Second || tg.reminders[1].Sub(start) != time.Minute {
			t.Errorf("reminders due at 0s and 45s sent at %v, want 30s and 60s after the start %s", tg.reminders, start)
		}
		if len(tg.sent) != 5 {
			t.Errorf("%d notices tried, want 5", len(tg.sent))
		}
	})
}

// The start sweep ends with the server's context, on the account it is at.
func TestRelay_Run_StartSweepStopsWithContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store, tg := silentAtNoticeTime(t), &slowNoticeSender{}
		ctx, cancel := context.WithCancel(t.Context())
		go NewRelay(store, &fakeSender{}, tg, 0).Run(ctx)
		time.Sleep(5 * time.Second)
		cancel()
		time.Sleep(5 * time.Minute)
		synctest.Wait()
		if len(tg.sent) != 1 {
			t.Errorf("%d notices tried, want only the one under way", len(tg.sent))
		}
	})
}

// A sweep that starts while another runs is skipped: nobody gets a notice twice.
func TestRelay_StaleSyncSweep_OneAtATime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store, push, tg := silentAtNoticeTime(t), &fakeSender{}, &slowNoticeSender{}
		relay := NewRelay(store, push, tg, 0)
		go relay.StaleSyncSweep(t.Context())
		time.Sleep(20 * time.Second) // at the second account
		relay.StaleSyncSweep(t.Context())
		time.Sleep(5 * time.Minute)
		synctest.Wait()
		if p, m := notices(push, &tg.fakeTGSender); p != 5 || m != 5 {
			t.Errorf("%d pushes and %d Telegram messages to 5 accounts, want one of each", p, m)
		}
	})
}

// hookSender runs hook in the middle of the first push.
type hookSender struct {
	fakeSender
	hook func()
}

func (s *hookSender) Send(ctx context.Context, sub cloudstore.PushSubscription, keys cloudstore.AccountVAPIDKeys, ct []byte) (int, error) {
	if s.hook != nil {
		s.hook()
		s.hook = nil
	}
	return s.fakeSender.Send(ctx, sub, keys, ct)
}

// A plan that arrives while the sweep is still sending counts: whoever just
// switched reminders or Telegram off gets no notice (bd med-xpso).
func TestRelay_StaleSyncSweep_PlanArrivesMeanwhile(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store := silentAtNoticeTime(t)
		upload := func(accountID string, entries ...cloudstore.ScheduledPushInput) {
			if err := store.ReplaceSchedule(t.Context(), accountID, entries, time.Now()); err != nil {
				t.Errorf("ReplaceSchedule: %v", err)
			}
		}
		// The sweep's own order.
		accounts, err := store.StaleTelegramAccounts(t.Context(), time.Now(), defaultDryQueueWarnWithin, time.Time{})
		if err != nil || len(accounts) != 5 {
			t.Fatalf("StaleTelegramAccounts = %d accounts, %v, want 5", len(accounts), err)
		}
		pushOnly := cloudstore.ScheduledPushInput{FireAt: time.Now().Add(24 * time.Hour), CT: []byte("ct"), Delivery: cloudstore.DeliveryWebPush}

		// The first account switches Telegram off during its own push.
		push := &hookSender{hook: func() { upload(accounts[0].AccountID, pushOnly) }}
		tg := &slowNoticeSender{}
		go NewRelay(store, push, tg, 0).StaleSyncSweep(t.Context())
		time.Sleep(5 * time.Second) // the second account's Telegram send hangs
		upload(accounts[2].AccountID)
		relink(t, store, accounts[3].AccountID, func() {})
		time.Sleep(5 * time.Minute)
		synctest.Wait()

		var pushed []string
		for _, p := range push.sent {
			pushed = append(pushed, strings.TrimPrefix(p.endpoint, "https://push.example/"))
		}
		if want := []string{accounts[0].AccountID, accounts[1].AccountID, accounts[4].AccountID}; !slices.Equal(pushed, want) {
			t.Errorf("pushes to %v, want %v", pushed, want)
		}
		if want := []string{accounts[1].AccountID, accounts[4].AccountID}; !slices.Equal(tg.accounts, want) {
			t.Errorf("Telegram notices to %v, want %v", tg.accounts, want)
		}
	})
}

func TestStaleNoticeDue(t *testing.T) {
	at := time.Date(2026, 3, 10, 22, 30, 0, 0, time.UTC) // the notice time, day 9
	base := cloudstore.StaleTelegramAccount{LastSchedule: at.Add(-9*24*time.Hour - time.Hour), LastReminder: at.Add(-48 * time.Hour)}
	ahead := base
	ahead.LastReminder = at.Add(48 * time.Hour)
	for _, tc := range []struct {
		name   string
		a      cloudstore.StaleTelegramAccount
		now    time.Time
		warned time.Time
		want   bool
	}{
		{"just before", base, at.Add(-time.Minute), time.Time{}, false},
		{"at the time", base, at, time.Time{}, true},
		{"last reminder still ahead", ahead, at, time.Time{}, true},
		{"last reminder still ahead, too early", ahead, at.Add(-time.Minute), time.Time{}, false},
		{"after a restart, past midnight", base, at.Add(119 * time.Minute), time.Time{}, true},
		{"too late, into the night", base, at.Add(2 * time.Hour), time.Time{}, false},
		{"this one already sent", base, at.Add(time.Hour), at.Add(time.Minute), false},
		{"yesterday's sent late", base, at, at.Add(-22 * time.Hour), true},
		{"pushed this morning by the old rule", base, at, at.Add(-20 * time.Hour), true},
		{"pushed an hour ago by the old rule", base, at, at.Add(-time.Hour), false},
	} {
		tc.a.LastWarned = tc.warned
		due, telegram := staleNoticeDue(tc.a, tc.now)
		if due != tc.want || telegram != tc.want {
			t.Errorf("%s: due %v, telegram %v, want %v", tc.name, due, telegram, tc.want)
		}
	}

	// Which days Telegram gets it; the notice itself (the push) is due on all.
	for day, want := range map[int]bool{14: true, 15: false, 21: true, 84: true, 89: false} {
		a := base
		a.LastSchedule = at.Add(-time.Duration(day)*24*time.Hour - time.Hour)
		if due, telegram := staleNoticeDue(a, at); !due || telegram != want {
			t.Errorf("day %d: due %v, telegram %v, want true, %v", day, due, telegram, want)
		}
	}
}

// TestRelay_WakeInboxCoalescesABurst pins the coalescing half of the inbox wake
// (bd med-5fo): repeated wakes inside the cooldown collapse to one push (a drain
// is per-account, not per-message), and the window is per-account so one busy
// account never silences another.
func TestRelay_WakeInboxCoalescesABurst(t *testing.T) {
	store := setupStore(t)
	accountA, _ := setupInvite(t, store)
	accountB, _ := setupInvite(t, store)

	ctx := context.Background()
	for _, a := range []string{accountA.ID, accountB.ID} {
		if err := store.UpsertPushSubscription(ctx, a, "https://push.example/"+a, "p256dh", "auth", time.Now().UTC()); err != nil {
			t.Fatalf("UpsertPushSubscription: %v", err)
		}
	}

	sender := &fakeSender{}
	relay := NewRelay(store, sender, nil, 0)
	var trailing int
	relay.after = func(d time.Duration, f func()) { trailing++ } // record, never fire
	relay.WakeInbox(ctx, accountA.ID)
	relay.WakeInbox(ctx, accountA.ID)
	relay.WakeInbox(ctx, accountA.ID)
	relay.WakeInbox(ctx, accountB.ID)

	if len(sender.sent) != 2 {
		t.Fatalf("sends = %d, want 2 (one per account, burst coalesced): %+v", len(sender.sent), sender.sent)
	}
	// med-j0tc: the two suppressed wakes of A's burst schedule exactly ONE
	// trailing wake at the boundary (B's lone wake claims immediately and
	// schedules none). Firing it is covered with a fake clock in
	// inbox_events_test.go.
	if trailing != 1 {
		t.Fatalf("trailing wakes scheduled = %d, want 1", trailing)
	}
	var payload struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(sender.sent[0].ct, &payload); err != nil {
		t.Fatalf("unmarshal wake payload: %v", err)
	}
	if payload.Kind != "inbox-wake" {
		t.Fatalf("wake kind = %q, want inbox-wake", payload.Kind)
	}

	// Past the window the next event wakes again — coalescing must not turn into
	// a permanent mute.
	relay.wakeCooldown = 0
	relay.WakeInbox(ctx, accountA.ID)
	if len(sender.sent) != 3 {
		t.Fatalf("sends after the cooldown lapsed = %d, want 3", len(sender.sent))
	}
}

// fakeNativeSender records "<token>/<kind>" per send and reports the tokens in
// gone as dead. It mirrors the NativePushSender contract of the real senders:
// (true, nil) is what they return for APNs 410 Unregistered / 400
// BadDeviceToken and FCM 404 UNREGISTERED; (false, nil) is a delivered push.
type fakeNativeSender struct {
	sent []string
	gone map[string]bool
}

func (f *fakeNativeSender) Send(ctx context.Context, token, kind string) (bool, error) {
	f.sent = append(f.sent, token+"/"+kind)
	return f.gone[token], nil
}

// TestRelay_WakeInboxFansOutToNativeTokens (bd med-erq1.2): the inbox wake
// reaches every native token of a configured platform inside the same
// coalescing window as Web Push — even with no Web Push subscription at all —
// skips a platform with no sender, and disables a token reported dead.
func TestRelay_WakeInboxFansOutToNativeTokens(t *testing.T) {
	store := setupStore(t)
	account, _ := setupInvite(t, store)
	ctx := context.Background()
	for _, tk := range []struct{ platform, token string }{
		{cloudstore.NativePushIOS, "ios-1"},
		{cloudstore.NativePushIOS, "ios-dead"},
		{cloudstore.NativePushAndroid, "android-1"},
	} {
		if err := store.UpsertNativePushToken(ctx, account.ID, tk.platform, tk.token, time.Now().UTC()); err != nil {
			t.Fatalf("UpsertNativePushToken: %v", err)
		}
	}

	ios := &fakeNativeSender{gone: map[string]bool{"ios-dead": true}}
	relay := NewRelay(store, &fakeSender{}, nil, 0)
	relay.after = func(time.Duration, func()) {}
	relay.SetNativePush(map[string]NativePushSender{cloudstore.NativePushIOS: ios}) // android unconfigured
	relay.WakeInbox(ctx, account.ID)
	relay.WakeInbox(ctx, account.ID) // inside the cooldown: coalesced

	if len(ios.sent) != 2 {
		t.Fatalf("ios sends = %v, want ios-1 and ios-dead once each", ios.sent)
	}
	for _, s := range ios.sent {
		if !strings.HasSuffix(s, "/inbox-wake") {
			t.Fatalf("kind in %q, want inbox-wake", s)
		}
	}
	toks, err := store.ListNativePushTokens(ctx, account.ID)
	if err != nil {
		t.Fatalf("ListNativePushTokens: %v", err)
	}
	for _, tk := range toks {
		if tk.Token == "ios-dead" {
			t.Fatal("dead token still enabled")
		}
	}
	if len(toks) != 2 {
		t.Fatalf("enabled tokens = %+v, want ios-1 and android-1", toks)
	}

	// bd med-lbjc: the dead token's row was deleted, not disabled — a
	// re-register inserts a fresh row (new created_at; a disabled row would
	// keep its old one) and is listed again.
	later := time.Now().Add(time.Hour).UTC()
	if err := store.UpsertNativePushToken(ctx, account.ID, cloudstore.NativePushIOS, "ios-dead", later); err != nil {
		t.Fatalf("re-register ios-dead: %v", err)
	}
	toks, _ = store.ListNativePushTokens(ctx, account.ID)
	var back bool
	for _, tk := range toks {
		if tk.Token == "ios-dead" {
			back = true
			if tk.CreatedAt.Unix() != later.Unix() {
				t.Fatalf("re-registered ios-dead created_at = %v, want %v (row was kept, not deleted)", tk.CreatedAt, later)
			}
		}
	}
	if !back {
		t.Fatalf("re-registered ios-dead not listed: %+v", toks)
	}
}

// TestRelay_SendsWithPerAccountVAPIDKeys guards the per-account-key design
// upgrade: each account's own keypair (generated at Provision) must reach the
// sender for that account's sends, and two accounts must never see each
// other's keys.
func TestRelay_SendsWithPerAccountVAPIDKeys(t *testing.T) {
	store := setupStore(t)
	accountA, claimTokenA := setupInvite(t, store)
	accountB, claimTokenB := setupInvite(t, store)
	hostA := accountA.Subdomain + ".localhost"
	hostB := accountB.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	sessionA := registerAndGetSession(t, h, hostA, claimTokenA)
	sessionB := registerAndGetSession(t, h, hostB, claimTokenB)

	ctx := context.Background()
	if err := store.UpsertPushSubscription(ctx, accountA.ID, "https://push.example/a", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription A: %v", err)
	}
	if err := store.UpsertPushSubscription(ctx, accountB.ID, "https://push.example/b", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription B: %v", err)
	}

	putSchedule(t, h, hostA, sessionA, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: time.Now().Add(-time.Minute).Unix(), CT: []byte("ct-a")},
	}})
	putSchedule(t, h, hostB, sessionB, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: time.Now().Add(-time.Minute).Unix(), CT: []byte("ct-b")},
	}})

	sender := &fakeSender{goneFor: map[string]bool{}}
	relay := NewRelay(store, sender, nil, 0)
	relay.Tick(ctx)

	if len(sender.sent) != 2 {
		t.Fatalf("expected 2 sends, got %d: %+v", len(sender.sent), sender.sent)
	}

	keysA, err := store.AccountVAPIDKeysByID(ctx, accountA.ID)
	if err != nil {
		t.Fatalf("AccountVAPIDKeysByID A: %v", err)
	}
	keysB, err := store.AccountVAPIDKeysByID(ctx, accountB.ID)
	if err != nil {
		t.Fatalf("AccountVAPIDKeysByID B: %v", err)
	}
	if keysA.PublicKey == "" || keysB.PublicKey == "" || keysA.PublicKey == keysB.PublicKey {
		t.Fatalf("expected distinct, non-empty per-account keys, got A=%q B=%q", keysA.PublicKey, keysB.PublicKey)
	}

	for _, s := range sender.sent {
		switch s.endpoint {
		case "https://push.example/a":
			if s.keys != keysA {
				t.Errorf("send to A carried keys %+v, want %+v", s.keys, keysA)
			}
		case "https://push.example/b":
			if s.keys != keysB {
				t.Errorf("send to B carried keys %+v, want %+v", s.keys, keysB)
			}
		default:
			t.Errorf("unexpected send to %q", s.endpoint)
		}
	}
}

// TestVAPIDSubjectFor guards the iOS subject-fragility fix: Apple's push
// service requires an https:// subject while FCM/Mozilla expect the
// configured mailto:, so sending the wrong one for an endpoint permanently
// kills that platform's subscriptions (4xx -> Disable).
func TestVAPIDSubjectFor(t *testing.T) {
	const (
		configuredSubject = "mailto:noreply@example.com"
		baseDomain        = "example.com"
	)
	cases := []struct {
		name     string
		endpoint string
		want     string
	}{
		{"apple endpoint gets https subject", "https://web.push.apple.com/abc123", "https://" + baseDomain},
		{"fcm endpoint gets configured mailto subject", "https://fcm.googleapis.com/fcm/send/xyz", configuredSubject},
		{"mozilla endpoint gets configured mailto subject", "https://updates.push.services.mozilla.com/wpush/v2/xyz", configuredSubject},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := vapidSubjectFor(c.endpoint, configuredSubject, baseDomain)
			if got != c.want {
				t.Errorf("vapidSubjectFor(%q) = %q, want %q", c.endpoint, got, c.want)
			}
		})
	}
}

// fakeTGSender records every reminder the relay forwards to Telegram, and can
// fail on demand so the "never wedge the queue" contract is observable.
type fakeTGSender struct {
	accounts  []string
	sent      []string
	callbacks []string
	err       error

	nextID    int64   // id handed to the next successful send (auto-increments from 1)
	deleted   []int64 // message ids passed to DeleteReminder
	deleteErr error   // force a best-effort delete failure
}

func (f *fakeTGSender) SendReminder(ctx context.Context, accountID, text, callbackStem string) (int64, error) {
	f.accounts = append(f.accounts, accountID)
	f.sent = append(f.sent, text)
	f.callbacks = append(f.callbacks, callbackStem)
	if f.err != nil {
		return 0, f.err
	}
	f.nextID++
	return f.nextID, nil
}

func (f *fakeTGSender) DeleteReminder(ctx context.Context, accountID string, messageID int64) error {
	f.deleted = append(f.deleted, messageID)
	return f.deleteErr
}

// TestRelay_DeliveryChannelRouting guards the C3b outbound contract: each due
// entry fires on exactly the channels its delivery flag names, and no others.
func TestRelay_DeliveryChannelRouting(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)

	ctx := context.Background()
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/ok", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}

	past := time.Now().Add(-time.Minute).Unix()
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: past, CT: []byte("web-only"), Delivery: "webpush"},
		{FireAtUnix: past, Delivery: "telegram", TGText: "tg-only"},
		{FireAtUnix: past, CT: []byte("both-ct"), Delivery: "both", TGText: "both-text"},
	}})

	sender := &fakeSender{goneFor: map[string]bool{}}
	tg := &fakeTGSender{}
	NewRelay(store, sender, tg, 0).Tick(ctx)

	var webCTs []string
	for _, s := range sender.sent {
		webCTs = append(webCTs, string(s.ct))
	}
	if len(webCTs) != 2 || webCTs[0] != "web-only" || webCTs[1] != "both-ct" {
		t.Fatalf("web push must fire for webpush+both only, got %v", webCTs)
	}
	if len(tg.sent) != 2 || tg.sent[0] != "tg-only" || tg.sent[1] != "both-text" {
		t.Fatalf("telegram must fire for telegram+both only, got %v", tg.sent)
	}

	// Everything is marked sent, so a second tick is a no-op — no duplicates.
	sender2, tg2 := &fakeSender{goneFor: map[string]bool{}}, &fakeTGSender{}
	NewRelay(store, sender2, tg2, 0).Tick(ctx)
	if len(sender2.sent) != 0 || len(tg2.sent) != 0 {
		t.Fatalf("second tick re-sent entries: web=%v tg=%v", sender2.sent, tg2.sent)
	}
}

// TestRelay_TelegramFailureDoesNotWedgeQueue: a permanently-failing Telegram
// send (unlinked chat, revoked token) must still mark the row sent, or the
// relay would re-fire that reminder on every tick forever.
func TestRelay_TelegramFailureDoesNotWedgeQueue(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)
	ctx := context.Background()

	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: time.Now().Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "never-delivers"},
	}})

	tg := &fakeTGSender{err: ErrNoLinkedChat}
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(ctx)
	if len(tg.sent) != 1 {
		t.Fatalf("expected one attempted send, got %v", tg.sent)
	}

	tg2 := &fakeTGSender{err: ErrNoLinkedChat}
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg2, 0).Tick(ctx)
	if len(tg2.sent) != 0 {
		t.Fatalf("failed telegram entry re-fired on the next tick: %v", tg2.sent)
	}
}

// TestRelay_TelegramEntryWithNoSenderIsDropped: a deployment with no manager
// bot must not wedge on telegram entries either.
func TestRelay_TelegramEntryWithNoSenderIsDropped(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)
	ctx := context.Background()

	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: time.Now().Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "no-sender"},
	}})

	// nil TelegramSender — must not panic, must mark sent.
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, nil, 0).Tick(ctx)

	due, err := store.DueScheduledPushes(ctx, time.Now().UTC())
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 0 {
		t.Fatalf("telegram entry left unsent with no sender configured: %+v", due)
	}
}

// med-76c.2 part 2: a medication entry carries an "s:<slotUnix>" stem, which the
// relay hands to the Telegram sender so it can render Confirm/Snooze. BP/weight
// entries carry none and must stay button-less.
func TestRelay_ForwardsCallbackStemForButtons(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
	session := registerAndGetSession(t, h, host, claimToken)

	past := time.Now().Add(-time.Minute).Unix()
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: past, Delivery: "telegram", TGText: "Time to take: Lisinopril", TGCallback: "s:1767225600"},
		{FireAtUnix: past, Delivery: "telegram", TGText: "Time to measure your BP"},
	}})

	tg := &fakeTGSender{}
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(context.Background())

	if len(tg.callbacks) != 2 {
		t.Fatalf("forwarded %d entries, want 2", len(tg.callbacks))
	}
	byText := map[string]string{}
	for i, text := range tg.sent {
		byText[text] = tg.callbacks[i]
	}
	if got := byText["Time to take: Lisinopril"]; got != "s:1767225600" {
		t.Errorf("medication stem = %q, want s:1767225600", got)
	}
	if got := byText["Time to measure your BP"]; got != "" {
		t.Errorf("BP reminder carried a stem %q — it has no intake to confirm", got)
	}
}

// The stem becomes callback_data on a button the relay sends as the user. Only
// the grammar the webhook can parse back may be stored.
func TestPutSchedule_RejectsMalformedCallbackStem(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
	session := registerAndGetSession(t, h, host, claimToken)

	past := time.Now().Add(-time.Minute).Unix()
	for _, stem := range []string{"i:intake-7-1", "s:abc", "s:", "s:1:confirm", strings.Repeat("s:1", 20)} {
		body, _ := json.Marshal(putScheduleRequest{Entries: []scheduleEntryWire{
			{FireAtUnix: past, Delivery: "telegram", TGText: "x", TGCallback: stem},
		}})
		rec := doReq(t, h, http.MethodPut, "http://"+host+"/api/push/schedule", host, session, body)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("stem %q accepted (status %d), want 400", stem, rec.Code)
		}
	}

	// The legal shapes still pass.
	for _, stem := range []string{"", "s:1767225600"} {
		body, _ := json.Marshal(putScheduleRequest{Entries: []scheduleEntryWire{
			{FireAtUnix: past, Delivery: "telegram", TGText: "x", TGCallback: stem},
		}})
		rec := doReq(t, h, http.MethodPut, "http://"+host+"/api/push/schedule", host, session, body)
		if rec.Code != http.StatusNoContent {
			t.Errorf("stem %q rejected (status %d)", stem, rec.Code)
		}
	}
}

// med-eas.74: sending a med reminder whose dose slot is still within the ~6h cap
// schedules the next hourly re-fire (server-owned, so an unopened PWA keeps being
// nagged); a slot past the cap stops the chain.
func TestRelay_MedRefireChain(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
	session := registerAndGetSession(t, h, host, claimToken)
	ctx := context.Background()
	now := time.Now().UTC()

	// A med reminder whose dose slot is 30m old — comfortably inside the 6h cap.
	freshSlot := now.Add(-30 * time.Minute).Unix()
	freshStem := fmt.Sprintf("s:%d", freshSlot)
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: now.Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take: X", TGCallback: freshStem, TGMedIDs: "2,9"},
	}})

	tg := &fakeTGSender{}
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(ctx)
	if len(tg.sent) != 1 {
		t.Fatalf("expected the med reminder to send once, got %v", tg.sent)
	}

	// The re-fire is queued at ~now+1h, so it is due only in the future and it
	// re-uses the same "s:<slot>" stem so a re-delivered Confirm still converges.
	future, err := store.DueScheduledPushes(ctx, now.Add(90*time.Minute))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(future) != 1 || future[0].TGCallback != freshStem {
		t.Fatalf("expected one queued re-fire for %q, got %+v", freshStem, future)
	}
	// med-kbpf: identity travels the chain, so a tap on the LAST re-fire still
	// names the same meds the first message did.
	if future[0].TGMedIDs != "2,9" {
		t.Fatalf("re-fire tg_med_ids = %q, want the sent row's \"2,9\"", future[0].TGMedIDs)
	}
	if delta := future[0].FireAt.Sub(now); delta < 55*time.Minute || delta > 65*time.Minute {
		t.Fatalf("re-fire scheduled at now+%v, want ~1h", delta)
	}
	// Nothing is due right now (the just-sent primary is marked sent, the re-fire
	// is an hour out).
	if dueNow, _ := store.DueScheduledPushes(ctx, now); len(dueNow) != 0 {
		t.Fatalf("re-fire fired immediately: %+v", dueNow)
	}

	// A second account whose slot is 7h old — past the cap — must NOT re-fire.
	account2, claim2 := setupInvite(t, store)
	host2 := account2.Subdomain + ".localhost"
	session2 := registerAndGetSession(t, h, host2, claim2)
	staleStem := fmt.Sprintf("s:%d", now.Add(-7*time.Hour).Unix())
	putSchedule(t, h, host2, session2, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: now.Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take: Y", TGCallback: staleStem},
	}})
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, &fakeTGSender{}, 0).Tick(ctx)
	future2, err := store.DueScheduledPushes(ctx, now.Add(90*time.Minute))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	for _, p := range future2 {
		if p.TGCallback == staleStem {
			t.Fatalf("stale-slot med re-fired past the cap: %+v", p)
		}
	}
}

// medRefireChainSetup wires an account + linked host + session and returns the
// store/handler/session (plus account id) for a med-refire chain test.
func medRefireChainSetup(t *testing.T) (*cloudstore.Repo, http.Handler, string, *http.Cookie, string) {
	t.Helper()
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
	session := registerAndGetSession(t, h, host, claimToken)
	return store, h, host, session, account.ID
}

// TestRelay_RefireDeletesPriorMessage (med-eas.79 Task 6) pins the core behavior:
// the primary send deletes nothing and threads its own message id as the next
// re-fire's supersedes; when that re-fire fires it DELETES the prior send's
// message so exactly one live reminder remains per chain.
func TestRelay_RefireDeletesPriorMessage(t *testing.T) {
	store, h, host, session, _ := medRefireChainSetup(t)
	ctx := context.Background()
	now := time.Now().UTC()

	freshStem := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: now.Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take: X", TGCallback: freshStem},
	}})

	tg := &fakeTGSender{}
	relay := NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0)

	// Tick 1: the primary send (message id 1) supersedes nothing.
	relay.Tick(ctx)
	if len(tg.deleted) != 0 {
		t.Fatalf("primary send deleted a message %v; it supersedes nothing", tg.deleted)
	}
	// The chain threads the just-sent id: the queued re-fire supersedes send #1.
	future, err := store.DueScheduledPushes(ctx, now.Add(90*time.Minute))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(future) != 1 || future[0].SupersedesMessageID != 1 {
		t.Fatalf("re-fire must supersede the primary send id 1, got %+v", future)
	}

	// Make that queued re-fire due now (same DELETE-then-INSERT the chain uses,
	// backdated so a second tick fires it without a 1h wait).
	if err := store.RescheduleRelayRefire(ctx, future[0].AccountID, now.Add(-time.Second), future[0].TGText, freshStem, future[0].TGMedIDs, future[0].SupersedesMessageID); err != nil {
		t.Fatalf("RescheduleRelayRefire (seed due): %v", err)
	}

	// Tick 2: the re-fire (message id 2) deletes the prior send #1.
	relay.Tick(ctx)
	if len(tg.deleted) != 1 || tg.deleted[0] != 1 {
		t.Fatalf("re-fire must delete the prior send id 1, got deleted=%v", tg.deleted)
	}
}

// TestRelay_RefireDeleteFailureDoesNotAbortChain (med-eas.79 Task 6) pins the
// best-effort contract: a delete that fails (prior message already gone / >48h
// old) must not abort the send or stop the chain — the new reminder still sends
// and the next re-fire is still queued.
func TestRelay_RefireDeleteFailureDoesNotAbortChain(t *testing.T) {
	store, _, _, _, accountID := medRefireChainSetup(t)
	ctx := context.Background()
	now := time.Now().UTC()

	freshStem := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())
	// Seed a due re-fire that supersedes a (doomed) prior message id 5.
	if err := store.RescheduleRelayRefire(ctx, accountID, now.Add(-time.Second), "Time to take: X", freshStem, "", 5); err != nil {
		t.Fatalf("RescheduleRelayRefire (seed due): %v", err)
	}

	// nextID starts at 5 so the send returns 6 — TG message ids are monotonic, so a
	// re-fire superseding message 5 always sends a higher id than the one it deletes.
	tg := &fakeTGSender{deleteErr: fmt.Errorf("message can't be deleted"), nextID: 5}
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(ctx)

	if len(tg.sent) != 1 {
		t.Fatalf("failed delete must not abort the send, got sent=%v", tg.sent)
	}
	if len(tg.deleted) != 1 || tg.deleted[0] != 5 {
		t.Fatalf("delete of prior message should have been attempted, got deleted=%v", tg.deleted)
	}
	// The chain continues: the next re-fire is queued, superseding this send (id 6).
	future, err := store.DueScheduledPushes(ctx, now.Add(90*time.Minute))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(future) != 1 || future[0].SupersedesMessageID != 6 {
		t.Fatalf("chain must continue despite the failed delete, got %+v", future)
	}
}

// med-r3dm: every Telegram send records its own message_id on the sent row, for
// EVERY stem namespace. Before this the id survived only as the next re-fire's
// supersedes_message_id — which scheduleMedRefire arms for med "s:" chains only,
// so a workout/BP/weight reminder's message id was dropped on the floor and an
// in-app complete had nothing to delete.
func TestRelay_MarksSentMessageIDForEveryStem(t *testing.T) {
	store := setupStore(t)
	account, _ := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	ctx := context.Background()
	now := time.Now().UTC()

	stems := []string{"w:6:20260720", "bp:1000000003", "wt:1000000004", fmt.Sprintf("s:%d", now.Unix())}
	entries := make([]cloudstore.ScheduledPushInput, 0, len(stems))
	for _, stem := range stems {
		entries = append(entries, cloudstore.ScheduledPushInput{
			FireAt: now.Add(-time.Minute), Delivery: cloudstore.DeliveryTelegram, TGText: "Reminder", TGCallback: stem,
		})
	}
	if err := store.ReplaceSchedule(ctx, account.ID, entries, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}

	tg := &fakeTGSender{}
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(ctx)

	if len(tg.sent) != len(stems) {
		t.Fatalf("sent %d reminders, want %d", len(tg.sent), len(stems))
	}
	// fakeTGSender hands out ids 1..n in send order, which is fire_at order — all
	// four share one instant, so match each stem to the id its own send returned.
	idByStem := map[string]int64{}
	for i, stem := range tg.callbacks {
		idByStem[stem] = int64(i + 1)
	}
	for _, stem := range stems {
		want := idByStem[stem]
		if want == 0 {
			t.Fatalf("stem %q never sent, callbacks=%v", stem, tg.callbacks)
		}
		got, err := store.LastReminderMessageID(ctx, account.ID, stem)
		if err != nil {
			t.Fatalf("LastReminderMessageID(%s): %v", stem, err)
		}
		if got != want {
			t.Errorf("LastReminderMessageID(%s) = %d, want %d", stem, got, want)
		}
	}
}

// med-kbpf: a SENT reminder row keeps the addressing a tap resolves against
// (tg_callback/tg_med_ids) so tapping Confirm on last night's message this
// morning still names its meds — long after the 6h re-fire chain ended. The
// hourly sweep expires that addressing at sentIdentityRetention.
func TestRelay_SweepScrubsAgedSentIdentity(t *testing.T) {
	store := setupStore(t)
	account, _ := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	ctx := context.Background()
	now := time.Now().UTC()

	send := func(stem, ids string, sentAgo time.Duration, msgID int64) {
		t.Helper()
		if err := store.ReplaceSchedule(ctx, account.ID, []cloudstore.ScheduledPushInput{
			{FireAt: now.Add(-sentAgo), Delivery: cloudstore.DeliveryTelegram, TGText: "Time to take", TGCallback: stem, TGMedIDs: ids},
		}, now); err != nil {
			t.Fatalf("ReplaceSchedule(%s): %v", stem, err)
		}
		due, err := store.DueScheduledPushes(ctx, now)
		if err != nil || len(due) != 1 {
			t.Fatalf("DueScheduledPushes(%s) = %+v, %v; want 1 unsent row", stem, due, err)
		}
		if err := store.MarkPushSent(ctx, due[0].ID, now.Add(-sentAgo), msgID); err != nil {
			t.Fatalf("MarkPushSent(%s): %v", stem, err)
		}
	}
	send("s:1000000001", "2,9", 49*time.Hour, 41) // past the window
	send("s:1000000002", "3,7", time.Hour, 42)    // last night

	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, nil, 0).StaleSyncSweep(ctx)

	if ids, err := store.MedIDsForMessage(ctx, account.ID, "s:1000000001", 41); err != nil || ids != "" {
		t.Errorf("aged row = %q, %v; want its identity scrubbed", ids, err)
	}
	if ids, err := store.MedIDsForMessage(ctx, account.ID, "s:1000000002", 42); err != nil || ids != "3,7" {
		t.Errorf("recent row = %q, %v; want \"3,7\" still tappable", ids, err)
	}
	// med-r3dm: tg_message_id rides the same retention. The aged row's id is gone
	// (past Telegram's 48h bot-delete window, so it could not be deleted anyway);
	// the recent one is still there for an in-app cancel to delete.
	if id, err := store.LastReminderMessageID(ctx, account.ID, "s:1000000001"); err != nil || id != 0 {
		t.Errorf("aged row message id = %d, %v; want 0", id, err)
	}
	if id, err := store.LastReminderMessageID(ctx, account.ID, "s:1000000002"); err != nil || id != 42 {
		t.Errorf("recent row message id = %d, %v; want 42", id, err)
	}
}

// TestRelay_SentRefireLeavesAuditRow pins med-ls3i: a relay re-fire that
// actually sent must survive in scheduled_pushes as a sent_at row. The chain's
// RescheduleRelayRefire deletes every *pending* row for the callback, so if the
// tick chains before marking the fired row sent it deletes that very row and
// MarkPushSent updates a ghost — delivery still works, but no sent relay_refire
// ever lands in the table and "did the relay send at 07:20?" is unanswerable.
func TestRelay_SentRefireLeavesAuditRow(t *testing.T) {
	store, d := setupStoreWithDB(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := store.CreateAccount(ctx, "acc-refire-audit", "keen-heron-ls3i01", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	addBotRow(t, store, acc.ID)

	stem := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())
	if err := store.RescheduleRelayRefire(ctx, acc.ID, now.Add(-time.Second), "Time to take: X", stem, "", 5); err != nil {
		t.Fatalf("RescheduleRelayRefire (seed due): %v", err)
	}

	tg := &fakeTGSender{nextID: 5}
	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(ctx)

	if len(tg.sent) != 1 {
		t.Fatalf("expected the due re-fire to send, got sent=%v", tg.sent)
	}

	countRefires := func(where string) int {
		t.Helper()
		var n int
		if err := d.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND `+where,
			acc.ID, cloudstore.PushOriginRelayRefire).Scan(&n); err != nil {
			t.Fatalf("count relay_refire rows (%s): %v", where, err)
		}
		return n
	}
	if got := countRefires("sent_at_unix IS NOT NULL"); got != 1 {
		t.Fatalf("sent relay re-fire left no audit row: got %d sent rows, want 1", got)
	}
	// The one-pending-per-callback invariant still holds: the chain queued
	// exactly one successor.
	if got := countRefires("sent_at_unix IS NULL"); got != 1 {
		t.Fatalf("expected exactly 1 pending re-fire after the tick, got %d", got)
	}
}

// med-wz0o: invite requests and share links past retention are deleted by the
// relay's own sweep, with no new insert to trigger the insert-time sweep.
func TestRelay_RetentionSweepWithoutInserts(t *testing.T) {
	store := setupStore(t)
	account, _ := setupInvite(t, store)
	ctx := context.Background()
	now := time.Now().UTC()
	longAgo := now.Add(-100 * 24 * time.Hour) // past the 90-day invite retention

	newReq, _, err := store.CreateEmailInviteRequest(ctx, "new@example.test", "", now, time.Hour, 10)
	if err != nil {
		t.Fatalf("new invite request: %v", err)
	}
	// Inserted last: an insert sweeps, so a later one would mask the relay's.
	oldReq, _, err := store.CreateEmailInviteRequest(ctx, "old@example.test", "", longAgo, time.Hour, 10)
	if err != nil {
		t.Fatalf("old invite request: %v", err)
	}
	if err := store.CreateShareLink(ctx, "OldLink001", account.ID, []byte("c"), longAgo, now.Add(-time.Minute)); err != nil {
		t.Fatalf("old share link: %v", err)
	}
	if err := store.CreateShareLink(ctx, "NewLink001", account.ID, []byte("c"), now, now.Add(time.Hour)); err != nil {
		t.Fatalf("new share link: %v", err)
	}

	NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, nil, 0).RetentionSweep(ctx)

	if _, err := store.InviteRequestByID(ctx, oldReq); !errors.Is(err, sql.ErrNoRows) {
		t.Errorf("old invite request: err = %v; want swept", err)
	}
	if _, err := store.InviteRequestByID(ctx, newReq); err != nil {
		t.Errorf("fresh invite request: err = %v; want kept", err)
	}
	// Reading "as of" longAgo sees the expired row if it still exists.
	if _, _, err := store.ShareLink(ctx, "OldLink001", longAgo); !errors.Is(err, cloudstore.ErrShareLinkInvalid) {
		t.Errorf("expired share link: err = %v; want swept", err)
	}
	if _, _, err := store.ShareLink(ctx, "NewLink001", now); err != nil {
		t.Errorf("live share link: err = %v; want kept", err)
	}
}

// TestRelay_ClientRowSupersedesLiveSlotMessage (med-ru2e): a client-origin med
// row (the snooze-end reminder) deletes the slot's live Telegram message; a w:
// row, a slot with no live message, and a row already carrying an id are not
// given a different one.
func TestRelay_ClientRowSupersedesLiveSlotMessage(t *testing.T) {
	store, h, host, session, _ := medRefireChainSetup(t)
	ctx := context.Background()
	now := time.Now().UTC()

	stem := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())
	entry := func(cb string) scheduleEntryWire {
		return scheduleEntryWire{FireAtUnix: now.Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take: X", TGCallback: cb}
	}
	tg := &fakeTGSender{}
	relay := NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0)

	// No live message yet: the first send deletes nothing.
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry(stem)}})
	relay.Tick(ctx)
	if len(tg.sent) != 1 || len(tg.deleted) != 0 {
		t.Fatalf("first send: sent=%v deleted=%v", tg.sent, tg.deleted)
	}

	// Snooze-end: a fresh client row for the same slot supersedes message 1.
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry(stem)}})
	relay.Tick(ctx)
	if len(tg.sent) != 2 || len(tg.deleted) != 1 || tg.deleted[0] != 1 {
		t.Fatalf("client row must delete live message 1: sent=%v deleted=%v", tg.sent, tg.deleted)
	}

	// A workout row is untouched.
	wStem := "w:12:" + now.Format("20060102")
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry(wStem)}})
	relay.Tick(ctx)
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry(wStem)}})
	relay.Tick(ctx)
	if len(tg.deleted) != 1 {
		t.Fatalf("w: rows must not supersede: deleted=%v", tg.deleted)
	}
}

// A row that already names a message to delete keeps it.
func TestRelay_AdoptLiveSlotMessageKeepsExisting(t *testing.T) {
	store, _, _, _, accountID := medRefireChainSetup(t)
	tg := &fakeTGSender{}
	rl := NewRelay(store, &fakeSender{}, tg, 0)
	p := cloudstore.ScheduledPush{AccountID: accountID, TGCallback: "s:1767225600", SupersedesMessageID: 77}
	rl.adoptLiveSlotMessage(context.Background(), &p)
	if p.SupersedesMessageID != 77 {
		t.Fatalf("existing supersedes id overwritten: %d", p.SupersedesMessageID)
	}
}

// med-ru2e: a confirmed message (receipt) is not adopted by a later client row,
// and a relay-origin row (RearmRefire shape: supersedes 0) never adopts.
func TestRelay_ClientRowSkipsConfirmedAndRelayRowsDoNotAdopt(t *testing.T) {
	store, h, host, session, accountID := medRefireChainSetup(t)
	ctx := context.Background()
	now := time.Now().UTC()
	stem := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())
	entry := scheduleEntryWire{FireAtUnix: now.Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take: X", TGCallback: stem}
	tg := &fakeTGSender{}
	relay := NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0)

	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry}})
	relay.Tick(ctx) // message 1 is live

	// Relay-origin row with supersedes 0 (as RearmRefire inserts): must not delete 1.
	if _, err := store.CancelRelayRefire(ctx, accountID, stem); err != nil {
		t.Fatal(err)
	}
	if err := store.InsertRelayRefire(ctx, accountID, now.Add(-time.Second), "Medication reminder", stem); err != nil {
		t.Fatal(err)
	}
	relay.Tick(ctx)
	if len(tg.deleted) != 0 {
		t.Fatalf("relay-origin row adopted a message: deleted=%v", tg.deleted)
	}

	// Confirm on message 1 and the latest send (2), then a client row fires.
	if _, err := store.CancelRelayRefire(ctx, accountID, stem); err != nil { // Confirm cancels the chain
		t.Fatal(err)
	}
	for _, id := range []int64{1, 2} {
		if err := store.ForgetSentMessage(ctx, accountID, stem, id); err != nil {
			t.Fatal(err)
		}
	}
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry}})
	relay.Tick(ctx)
	if len(tg.sent) != 3 || len(tg.deleted) != 0 {
		t.Fatalf("confirmed receipt must not be deleted: sent=%v deleted=%v", tg.sent, tg.deleted)
	}
}

// TestRelay_ClientRowAndRefireDueTogetherLeaveOneLiveMessage (med-xk3h): a
// client row C and the slot's pending relay refire R are both due in one tick,
// C first. C adopts message 1 and sends 2; scheduleMedRefire deletes R and
// queues R'. The stale R from the snapshot must not send a third message.
func TestRelay_ClientRowAndRefireDueTogetherLeaveOneLiveMessage(t *testing.T) {
	store, h, host, session, accountID := medRefireChainSetup(t)
	ctx := context.Background()
	now := time.Now().UTC()
	stem := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())
	tg := &fakeTGSender{}
	relay := NewRelay(store, &fakeSender{goneFor: map[string]bool{}}, tg, 0)
	entry := scheduleEntryWire{FireAtUnix: now.Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take: X", TGCallback: stem}

	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry}})
	relay.Tick(ctx) // message 1 live; R queued superseding 1

	// Make R due, and add a client row C due earlier so it sorts first.
	if err := store.RescheduleRelayRefire(ctx, accountID, now.Add(-time.Second), "Time to take: X", stem, "", 1); err != nil {
		t.Fatal(err)
	}
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{entry}})
	relay.Tick(ctx)

	if len(tg.sent) != 2 {
		t.Fatalf("stale refire sent a second message: sent=%v", tg.sent)
	}
	if len(tg.deleted) != 1 || tg.deleted[0] != 1 {
		t.Fatalf("want only message 1 deleted, got %v", tg.deleted)
	}
	future, err := store.DueScheduledPushes(ctx, now.Add(90*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if len(future) != 1 || future[0].SupersedesMessageID != 2 {
		t.Fatalf("want one pending refire superseding message 2, got %+v", future)
	}
}

// pendingErrStore fails the Tick's pending re-check.
type pendingErrStore struct{ *cloudstore.Repo }

func (pendingErrStore) PushIsPending(context.Context, int64) (bool, error) {
	return false, errors.New("db fault")
}

// med-xk3h: a failed pending lookup fails open — the row still sends.
func TestRelay_PendingLookupErrorStillSends(t *testing.T) {
	store, h, host, session, _ := medRefireChainSetup(t)
	now := time.Now().UTC()
	stem := fmt.Sprintf("s:%d", now.Add(-30*time.Minute).Unix())
	putSchedule(t, h, host, session, putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: now.Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take: X", TGCallback: stem},
	}})
	tg := &fakeTGSender{}
	NewRelay(pendingErrStore{store}, &fakeSender{goneFor: map[string]bool{}}, tg, 0).Tick(context.Background())
	if len(tg.sent) != 1 {
		t.Fatalf("lookup error must fail open and send: sent=%v", tg.sent)
	}
}
