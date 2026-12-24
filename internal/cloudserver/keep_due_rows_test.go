package cloudserver

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// med-dmd9: a schedule PUT that lands between a slot's time and the relay's next
// tick must not lose that slot's Telegram reminder. These drive the real
// TelegramAPI as the relay's sender against recordingTG, the fake
// api.telegram.org that answers sendMessage with {"ok":true,"result":
// {"message_id":1000+n}} as the Bot API does (telegram_test.go).

type keepDueFixture struct {
	tapFixture
	tg    *recordingTG
	relay *Relay
	slot  time.Time // T: the slot's fire time, 5 s before the PUT
	stem  string
}

func newKeepDueFixture(t *testing.T) keepDueFixture {
	t.Helper()
	tg := newRecordingTG(t)
	f := linkedBotTap(t, tg)
	slot := time.Now().UTC().Add(-5 * time.Second).Truncate(time.Second)
	return keepDueFixture{
		tapFixture: f,
		tg:         tg,
		relay:      NewRelay(f.store, &fakeSender{goneFor: map[string]bool{}}, f.api, 0),
		slot:       slot,
		stem:       fmt.Sprintf("s:%d", slot.Unix()),
	}
}

// seed uploads the slot's reminder before it was due, as the client does.
func (k keepDueFixture) seed(t *testing.T, entries ...cloudstore.ScheduledPushInput) {
	t.Helper()
	if err := k.store.ReplaceSchedule(t.Context(), k.accountID, entries, k.slot.Add(-time.Minute)); err != nil {
		t.Fatalf("seed schedule: %v", err)
	}
}

// put is the fenced replace a device sends at T+5s; its horizon has no due dose.
func (k keepDueFixture) put(t *testing.T, entries ...cloudstore.ScheduledPushInput) {
	t.Helper()
	if err := k.store.ReplaceScheduleFenced(t.Context(), k.accountID, entries, &cloudstore.ScheduleFence{BasedOnSeq: 0, Generation: 2}, true, time.Now().UTC()); err != nil {
		t.Fatalf("fenced replace: %v", err)
	}
}

func (k keepDueFixture) entry(at time.Time, text, ids string) cloudstore.ScheduledPushInput {
	return cloudstore.ScheduledPushInput{FireAt: at, Delivery: cloudstore.DeliveryTelegram, TGText: text, TGCallback: k.stem, TGMedIDs: ids}
}

func (k keepDueFixture) post(t *testing.T, path, body string) {
	t.Helper()
	if rec := doReq(t, k.top, http.MethodPost, "http://"+k.host+path, k.host, k.session, []byte(body)); rec.Code != http.StatusNoContent {
		t.Fatalf("%s status = %d, body %q", path, rec.Code, rec.Body.String())
	}
}

// sends returns and clears the sendMessage bodies recordingTG saw.
func (k keepDueFixture) sends() []string {
	k.tg.mu.Lock()
	defer k.tg.mu.Unlock()
	out := k.tg.mu.sent
	k.tg.mu.sent = nil
	return out
}

// pendingRefire returns the stem's pending relay re-fire, or nil.
func (k keepDueFixture) pendingRefire(t *testing.T) *cloudstore.ScheduledPush {
	t.Helper()
	due, err := k.store.DueScheduledPushes(t.Context(), time.Now().Add(2*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	for i := range due {
		if due[i].TGCallback == k.stem && due[i].Origin == cloudstore.PushOriginRelayRefire {
			return &due[i]
		}
	}
	return nil
}

func TestKeepDueRow_PutAfterSlotStillSends(t *testing.T) {
	k := newKeepDueFixture(t)
	k.seed(t, k.entry(k.slot, "Time to take: A", "1"))
	k.put(t, k.entry(time.Now().Add(24*time.Hour), "tomorrow", "1"))
	k.relay.Tick(t.Context())

	if s := k.sends(); len(s) != 1 || !strings.Contains(s[0], "Time to take: A") {
		t.Fatalf("sends = %v, want the slot's reminder once", s)
	}
	if p := k.pendingRefire(t); p == nil || p.TGMedIDs != "1" {
		t.Fatalf("re-fire = %+v, want the chain armed for med 1", p)
	}
}

func TestKeepDueRow_CancelRefireDropsIt(t *testing.T) {
	// Taken in the app after the PUT, before the tick.
	k := newKeepDueFixture(t)
	k.seed(t, k.entry(k.slot, "Time to take: A", "1"))
	k.put(t)
	k.post(t, "/api/telegram/cancel-refire", fmt.Sprintf(`{"callback":%q}`, k.stem))
	k.relay.Tick(t.Context())
	if s := k.sends(); len(s) != 0 {
		t.Fatalf("sends = %v, want none after the in-app cancel", s)
	}

	// Taken just before the slot (cancel at T-2s), PUT at T+3s: the cancel
	// dropped the still-future row, so nothing is kept or sent.
	k = newKeepDueFixture(t)
	k.slot = time.Now().UTC().Add(2 * time.Second).Truncate(time.Second)
	k.stem = fmt.Sprintf("s:%d", k.slot.Unix())
	k.seed(t, k.entry(k.slot, "Time to take: A", "1"))
	k.post(t, "/api/telegram/cancel-refire", fmt.Sprintf(`{"callback":%q}`, k.stem))
	if err := k.store.ReplaceScheduleFenced(t.Context(), k.accountID, nil, &cloudstore.ScheduleFence{BasedOnSeq: 0, Generation: 2}, true, k.slot.Add(3*time.Second)); err != nil {
		t.Fatalf("fenced replace: %v", err)
	}
	due, err := k.store.DueScheduledPushes(t.Context(), time.Now().Add(time.Hour))
	if err != nil || len(due) != 0 {
		t.Fatalf("rows left = %+v, %v; want none", due, err)
	}

	// 2d: an early take of A in a shared A+B slot, ten minutes before it, sends
	// a cancel; the future [A,B] row stays, so B still gets its reminder if the
	// upload that would replace the row is lost (breakage P2-1, ruling 2).
	k = newKeepDueFixture(t)
	k.slot = time.Now().UTC().Add(10 * time.Minute).Truncate(time.Second)
	k.stem = fmt.Sprintf("s:%d", k.slot.Unix())
	k.seed(t, k.entry(k.slot, "Time to take: A, B", "1,2"))
	k.post(t, "/api/telegram/cancel-refire", fmt.Sprintf(`{"callback":%q}`, k.stem))
	due, err = k.store.DueScheduledPushes(t.Context(), time.Now().Add(time.Hour))
	if err != nil || len(due) != 1 || !due[0].FireAt.Equal(k.slot) {
		t.Fatalf("rows left = %+v, %v; want the future slot row", due, err)
	}

	// The slot's only dose snoozed in the app: the PUT carrying the snooze-end
	// row lands before the cancel. The cancel drops the kept slot row, never
	// the later snooze-end row (Argus 81186).
	k = newKeepDueFixture(t)
	k.seed(t, k.entry(k.slot, "Time to take: A", "1"))
	snoozeEnd := time.Now().UTC().Add(10 * time.Minute).Truncate(time.Second)
	k.put(t, k.entry(snoozeEnd, "Time to take: A", "1"))
	k.post(t, "/api/telegram/cancel-refire", fmt.Sprintf(`{"callback":%q}`, k.stem))
	k.relay.Tick(t.Context())
	if s := k.sends(); len(s) != 0 {
		t.Fatalf("sends = %v, want none before the snooze ends", s)
	}
	due, err = k.store.DueScheduledPushes(t.Context(), time.Now().Add(time.Hour))
	if err != nil || len(due) != 1 || !due[0].FireAt.Equal(snoozeEnd) {
		t.Fatalf("rows left = %+v, %v; want only the snooze-end row", due, err)
	}
}

func TestKeepDueRow_PartialTakeNarrowsIt(t *testing.T) {
	k := newKeepDueFixture(t)
	k.seed(t, k.entry(k.slot, "Time to take: A, B", "1,2"))
	k.put(t)
	k.post(t, "/api/telegram/rearm-refire", fmt.Sprintf(`{"callback":%q,"med_ids":"2","keep_fire_at":true,"text":"Time to take: B"}`, k.stem))
	k.relay.Tick(t.Context())

	s := k.sends()
	if len(s) != 1 || !strings.Contains(s[0], "Time to take: B") || strings.Contains(s[0], "A, B") {
		t.Fatalf("sends = %v, want one reminder naming only B", s)
	}
	if ids, err := k.store.MedIDsForMessage(t.Context(), k.accountID, k.stem, 1001); err != nil || ids != "2" {
		t.Fatalf("sent row med ids = %q, %v; want 2", ids, err)
	}
	if p := k.pendingRefire(t); p == nil || p.TGMedIDs != "2" {
		t.Fatalf("re-fire = %+v, want med 2 only", p)
	}
}

// Ruling 2 (P3-2): the retarget reaches the still-future slot row only within
// slotCancelGrace of the slot, the same bound the cancel uses.
func TestKeepDueRow_RetargetNearSlotNarrowsFutureRow(t *testing.T) {
	for _, c := range []struct {
		name    string
		ahead   time.Duration
		wantIDs string
	}{
		{"inside the grace", 30 * time.Second, "2"},
		{"outside the grace", 10 * time.Minute, "1,2"},
	} {
		t.Run(c.name, func(t *testing.T) {
			k := newKeepDueFixture(t)
			k.slot = time.Now().UTC().Add(c.ahead).Truncate(time.Second)
			k.stem = fmt.Sprintf("s:%d", k.slot.Unix())
			k.seed(t, k.entry(k.slot, "Time to take: A, B", "1,2"))
			k.post(t, "/api/telegram/rearm-refire", fmt.Sprintf(`{"callback":%q,"med_ids":"2","keep_fire_at":true,"text":"Time to take: B"}`, k.stem))
			due, err := k.store.DueScheduledPushes(t.Context(), time.Now().Add(time.Hour))
			if err != nil || len(due) != 1 || due[0].TGMedIDs != c.wantIDs {
				t.Fatalf("rows = %+v, %v; want one row carrying %q", due, err, c.wantIDs)
			}
		})
	}
}

func TestClientRowBound(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	stem := func(prefix string, d time.Duration) string { return fmt.Sprintf("%s%d", prefix, now.Add(d).Unix()) }
	for _, c := range []struct {
		stem string
		want time.Time
	}{
		{stem("s:", slotCancelGrace), now.Add(slotCancelGrace)},
		{stem("s:", time.Second), now.Add(time.Second)},
		{stem("bp:", time.Minute), now.Add(time.Minute)},
		{stem("wt:", time.Minute), now.Add(time.Minute)},
		{stem("s:", slotCancelGrace+time.Second), now}, // too early: the row stays
		{stem("s:", 0), now},
		{stem("s:", -time.Hour), now}, // past slot: due rows only
		{"w:6:20270115", now},         // a day, not an instant
	} {
		if got := clientRowBound(c.stem, now); !got.Equal(c.want) {
			t.Errorf("clientRowBound(%q) = %v, want %v", c.stem, got, c.want)
		}
	}
}

func TestKeepDueRow_ConfirmTapKeepsOtherDosesSnoozeEnd(t *testing.T) {
	k := newKeepDueFixture(t)
	publishInboxKey(t, k.store, k.accountID)
	// Dose B's reminder went out at the slot (message 1001)...
	k.seed(t, k.entry(k.slot, "Time to take: B", "2"))
	k.relay.Tick(t.Context())
	if s := k.sends(); len(s) != 1 {
		t.Fatalf("primary sends = %v, want 1", s)
	}
	// ...dose A's snooze ends now; a PUT lands before the tick.
	k.seed(t, k.entry(time.Now().UTC().Add(-time.Second), "Time to take: A", "1"))
	k.put(t)
	// Confirm on B's message: the update shape Telegram posts for a button tap.
	tap := fmt.Sprintf(`{"update_id":3,"callback_query":{"id":"cbq-1","data":"%s:confirm","from":{"id":6918132008},"message":{"message_id":1001,"chat":{"id":12345,"type":"private"}}}}`, k.stem)
	if rec := postWebhook(t, k.top, k.childPath, k.secret, tap); rec.Code != http.StatusOK {
		t.Fatalf("confirm tap status = %d", rec.Code)
	}
	k.relay.Tick(t.Context())
	if s := k.sends(); len(s) != 1 || !strings.Contains(s[0], "Time to take: A") {
		t.Fatalf("sends after the tap = %v, want A's snooze-end reminder", s)
	}
}

// med-4tkg: under "Push only" no row carries a stem. A PUT through the real
// handler, between the reminder's time and the next tick, must neither lose it
// nor send it twice.
func TestKeepDueRow_PushOnlySurvivesPut(t *testing.T) {
	c := newChainFixture(t)
	if err := c.store.UpsertPushSubscription(t.Context(), c.accountID, "https://push.example.invalid/a", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}
	entry := func(at time.Time, ct string) string {
		return fmt.Sprintf(`{"fire_at_unix":%d,"delivery":"webpush","ct":%q}`, at.Unix(), base64.StdEncoding.EncodeToString([]byte(ct)))
	}
	due := cloudstore.ScheduledPushInput{FireAt: c.slot, CT: []byte("due")}
	tomorrow := entry(time.Now().Add(24*time.Hour), "tomorrow")

	for _, tc := range []struct {
		name string
		put  string
		want string
	}{
		{"not listed", putBody(0, tomorrow, "[]"), "due"},
		{"empty PUT, reminders off", putBody(0, "", "[]"), "due"},
		{"older client, no fence", `{"entries":[` + tomorrow + `]}`, "due"},
		{"client clock behind plans it again", putBody(0, entry(c.slot, "again")+","+tomorrow, "[]"), "again"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c.seed(t, due, cloudstore.ScheduledPushInput{FireAt: time.Now().Add(time.Hour), CT: []byte("dropped")})
			c.put204(t, tc.put)

			sender := &fakeSender{goneFor: map[string]bool{}}
			relay := NewRelay(c.store, sender, c.api, 0)
			relay.Tick(t.Context())
			relay.Tick(t.Context())
			if len(sender.sent) != 1 || string(sender.sent[0].ct) != tc.want {
				t.Fatalf("sends = %+v, want %q once over two ticks", sender.sent, tc.want)
			}
			// Once means once: no repeat is armed, and the unlisted future row went.
			left, err := c.store.DueScheduledPushes(t.Context(), time.Now().Add(48*time.Hour))
			if err != nil {
				t.Fatalf("DueScheduledPushes: %v", err)
			}
			for _, p := range left {
				if p.Origin == cloudstore.PushOriginRelayRefire || string(p.CT) != "tomorrow" {
					t.Errorf("row left = %+v, want only tomorrow's", p)
				}
			}
		})
	}
}

func TestKeepDueRow_ReplannedSlotSendsOnce(t *testing.T) {
	// A device whose clock is behind plans the slot again at the same time.
	k := newKeepDueFixture(t)
	k.seed(t, k.entry(k.slot, "Time to take: A", "1"))
	k.put(t, k.entry(k.slot, "Time to take: A", "1"))
	k.relay.Tick(t.Context())
	if s := k.sends(); len(s) != 1 {
		t.Fatalf("sends = %v, want exactly one", s)
	}
}
