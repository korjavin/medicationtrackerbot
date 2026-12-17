package cloudserver

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// med-93k0: a fenced schedule PUT carries the med slots still due (chains) and
// the relay sets its Telegram re-fire chains from them. These drive the real
// PushAPI and TelegramAPI against recordingTG, the fake api.telegram.org that
// answers sendMessage with {"ok":true,"result":{"message_id":1000+n}} and
// deleteMessage with {"ok":true,"result":true}, as the Bot API does
// (telegram_test.go).

type chainFixture struct {
	keepDueFixture
	h http.Handler
}

// newChainFixture: slot 10 min ago, the cutoff lifted (tests inject it, R4 a2).
func newChainFixture(t *testing.T) chainFixture {
	t.Helper()
	k := newKeepDueFixture(t)
	k.slot = time.Now().UTC().Add(-10 * time.Minute).Truncate(time.Second)
	k.stem = fmt.Sprintf("s:%d", k.slot.Unix())
	push := NewPushAPI(k.store, &fakeSender{}, tgTestSecret)
	push.SetTelegram(k.api)
	mux := http.NewServeMux()
	push.RegisterRoutes(mux)
	prev := chainInsertNotBefore
	chainInsertNotBefore = time.Time{}
	t.Cleanup(func() { chainInsertNotBefore = prev })
	return chainFixture{keepDueFixture: k, h: New("localhost", k.store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)}
}

// putBody is a fenced PUT body at based_on_seq seq; chains is the raw JSON of
// the field ("" leaves it out).
func putBody(seq int64, entries, chains string) string {
	b := fmt.Sprintf(`{"entries":[%s],"based_on_seq":%d,"generation":2`, entries, seq)
	if chains != "" {
		b += `,"chains":` + chains
	}
	return b + "}"
}

func (c chainFixture) putRaw(t *testing.T, body string) *httptest.ResponseRecorder {
	t.Helper()
	return doReq(t, c.h, http.MethodPut, "http://"+c.host+"/api/push/schedule", c.host, c.session, []byte(body))
}

func (c chainFixture) put204(t *testing.T, body string) {
	t.Helper()
	if rec := c.putRaw(t, body); rec.Code != http.StatusNoContent {
		t.Fatalf("PUT status = %d, body %q", rec.Code, rec.Body.String())
	}
}

func (c chainFixture) listed(ids, text string) string {
	return fmt.Sprintf(`[{"callback":%q,"med_ids":%q,"text":%q}]`, c.stem, ids, text)
}

// rows returns every pending row (any fire time) for stem and origin.
func (c chainFixture) rows(t *testing.T, stem, origin string) []cloudstore.ScheduledPush {
	t.Helper()
	due, err := c.store.DueScheduledPushes(t.Context(), time.Now().Add(30*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	var out []cloudstore.ScheduledPush
	for _, p := range due {
		if p.TGCallback == stem && p.Origin == origin {
			out = append(out, p)
		}
	}
	return out
}

func (c chainFixture) arm(t *testing.T, stem string, at time.Time, msgID int64) {
	t.Helper()
	if err := c.store.RescheduleRelayRefire(t.Context(), c.accountID, at, "Time to take: A, B", stem, "1,2", msgID); err != nil {
		t.Fatalf("arm: %v", err)
	}
}

func (c chainFixture) deletes() []string {
	c.tg.mu.Lock()
	defer c.tg.mu.Unlock()
	return c.tg.mu.deletes
}

func TestChains_ListedSlotStartsOneChain(t *testing.T) { // acceptance 1
	c := newChainFixture(t)
	before := time.Now().UTC()
	c.put204(t, putBody(0, "", c.listed("1", "Time to take: A")))
	got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire)
	if len(got) != 1 || got[0].TGMedIDs != "1" || got[0].TGText != "Time to take: A" {
		t.Fatalf("re-fires = %+v, want one for med 1", got)
	}
	if d := got[0].FireAt.Sub(before); d < time.Hour-time.Second || d > time.Hour+5*time.Second {
		t.Fatalf("fire at %v, want now + 1 h", got[0].FireAt)
	}
	first := got[0].FireAt
	c.put204(t, putBody(0, "", c.listed("1", "Time to take: A")))
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 || !got[0].FireAt.Equal(first) {
		t.Fatalf("after the same PUT = %+v, want the one row at %v", got, first)
	}
}

func TestChains_UnlistedChainEndsWithItsMessage(t *testing.T) { // acceptance 2
	c := newChainFixture(t)
	c.arm(t, c.stem, time.Now().Add(30*time.Minute), 777)
	c.put204(t, putBody(0, "", "[]"))
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 0 {
		t.Fatalf("re-fires = %+v, want none", got)
	}
	if d := c.deletes(); len(d) != 1 || !strings.Contains(d[0], `"message_id":777`) {
		t.Fatalf("deleteMessage calls = %v, want the chain's message 777", d)
	}
}

func TestChains_ListedFewerIDsNarrowsKeepingFireTime(t *testing.T) { // acceptance 3
	c := newChainFixture(t)
	at := time.Now().UTC().Add(30 * time.Minute).Truncate(time.Second)
	c.arm(t, c.stem, at, 0)
	c.put204(t, putBody(0, "", c.listed("2", "Time to take: B")))
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 || !got[0].FireAt.Equal(at) || got[0].TGMedIDs != "2" || got[0].TGText != "Time to take: B" {
		t.Fatalf("re-fires = %+v, want med 2 at %v", got, at)
	}
}

func TestChains_AbsentFieldTouchesNothing(t *testing.T) { // acceptance 4
	c := newChainFixture(t)
	c.arm(t, c.stem, time.Now().Add(30*time.Minute), 777)
	c.put204(t, putBody(0, "", ""))
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 {
		t.Fatalf("re-fires = %+v, want the chain untouched", got)
	}
}

func TestChains_StaleOrUnfencedDoesNotApply(t *testing.T) { // acceptance 5
	c := newChainFixture(t)
	c.arm(t, c.stem, time.Now().Add(30*time.Minute), 0)
	c.put204(t, putBody(0, "", "")) // creates the sync_state row
	if _, err := c.db.ExecContext(t.Context(), `UPDATE sync_state SET last_seq = 5 WHERE account_id = ?`, c.accountID); err != nil {
		t.Fatalf("bump last_seq: %v", err)
	}
	future := time.Now().Add(24 * time.Hour).Unix()
	entry := fmt.Sprintf(`{"fire_at_unix":%d,"delivery":"telegram","tg_text":"tomorrow"}`, future)

	// Fence passes (3 >= stored 0), but 3 < last_seq 5.
	rec := c.putRaw(t, putBody(3, entry, "[]"))
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"chains":"stale"}` {
		t.Fatalf("stale PUT = %d %q, want 200 {\"chains\":\"stale\"}", rec.Code, rec.Body.String())
	}
	if got := c.rows(t, "", cloudstore.PushOriginClient); len(got) != 1 || got[0].TGText != "tomorrow" {
		t.Fatalf("horizon = %+v, want it replaced", got)
	}
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 {
		t.Fatalf("re-fires = %+v, want untouched", got)
	}

	// Stale fence: 409, nothing changed.
	c.put204(t, putBody(5, entry, "")) // stores schedule_seq 5
	if rec := c.putRaw(t, putBody(4, "", "[]")); rec.Code != http.StatusConflict {
		t.Fatalf("stale fence = %d, want 409", rec.Code)
	}
	if got := c.rows(t, "", cloudstore.PushOriginClient); len(got) != 1 {
		t.Fatalf("horizon = %+v, want unchanged", got)
	}

	// Unfenced with chains: horizon replaced, chains ignored.
	c.put204(t, `{"entries":[],"chains":[]}`)
	if got := c.rows(t, "", cloudstore.PushOriginClient); len(got) != 0 {
		t.Fatalf("horizon = %+v, want replaced (empty)", got)
	}
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 {
		t.Fatalf("re-fires = %+v, want untouched", got)
	}
}

func TestChains_PastTheWindowUntouched(t *testing.T) { // acceptance 6
	c := newChainFixture(t)
	old := fmt.Sprintf("s:%d", time.Now().Add(-(6*time.Hour + 10*time.Minute)).Unix())
	c.arm(t, old, time.Now().Add(20*time.Minute), 0)
	c.put204(t, putBody(0, "", "[]"))
	if got := c.rows(t, old, cloudstore.PushOriginRelayRefire); len(got) != 1 {
		t.Fatalf("re-fires = %+v, want the late snooze re-fire kept", got)
	}
	if _, err := c.store.CancelRelayRefire(t.Context(), c.accountID, old); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	c.put204(t, putBody(0, "", fmt.Sprintf(`[{"callback":%q,"med_ids":"1","text":"x"}]`, old)))
	if got := c.rows(t, old, cloudstore.PushOriginRelayRefire); len(got) != 0 {
		t.Fatalf("re-fires = %+v, want nothing inserted past the window", got)
	}
	// A due snooze-end client row of that old slot: the client lists only
	// slots inside the window, so the PUT must not read it as "no longer due".
	c.stem = old
	c.seed(t, c.entry(time.Now().UTC().Add(-time.Second), "Time to take: A", "1"))
	c.put204(t, putBody(0, "", "[]"))
	// Acceptance 13: unchanged, sent at the next tick, no chain after it.
	if got := c.rows(t, old, cloudstore.PushOriginClient); len(got) != 1 || got[0].TGMedIDs != "1" || got[0].TGText != "Time to take: A" {
		t.Fatalf("client rows = %+v, want the old slot's snooze-end row kept unchanged", got)
	}
	c.relay.Tick(t.Context())
	if s := c.sends(); len(s) != 1 || !strings.Contains(s[0], "Time to take: A") {
		t.Fatalf("sends = %v, want the old slot's snooze-end reminder once", s)
	}
	if got := c.rows(t, old, cloudstore.PushOriginRelayRefire); len(got) != 0 {
		t.Fatalf("re-fires = %+v, want no chain past the window", got)
	}
}

// Acceptance 14 (P2-1): the "not listed" deletes stop chainDeleteMargin short of
// the window, where a client clock behind the server's already drops the slot.
func TestChains_DeleteMarginNearTheEdge(t *testing.T) {
	for _, tc := range []struct {
		name    string
		age     time.Duration
		deleted bool
	}{
		{"5h57m: inside the margin", 5*time.Hour + 57*time.Minute, false},
		{"5h20m: before the margin", 5*time.Hour + 20*time.Minute, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newChainFixture(t)
			c.slot = time.Now().UTC().Add(-tc.age).Truncate(time.Second)
			c.stem = fmt.Sprintf("s:%d", c.slot.Unix())
			c.seed(t, c.entry(time.Now().UTC().Add(-time.Second), "Time to take: A", "1"))
			c.arm(t, c.stem, time.Now().Add(30*time.Minute), 777)
			c.put204(t, putBody(0, "", "[]"))
			relay := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire)
			client := c.rows(t, c.stem, cloudstore.PushOriginClient)
			if tc.deleted {
				if len(relay) != 0 || len(client) != 0 {
					t.Fatalf("relay %+v client %+v, want both deleted", relay, client)
				}
				if d := c.deletes(); len(d) != 1 || !strings.Contains(d[0], `"message_id":777`) {
					t.Fatalf("deleteMessage calls = %v, want 777", d)
				}
				return
			}
			if len(relay) != 1 || len(client) != 1 {
				t.Fatalf("relay %+v client %+v, want both kept", relay, client)
			}
			if d := c.deletes(); len(d) != 0 {
				t.Fatalf("deleteMessage calls = %v, want none", d)
			}
		})
	}
}

// P3-3: a chain the PUT starts supersedes the slot's live message, so its
// first send leaves one live reminder.
func TestChains_InsertedChainSupersedesLiveMessage(t *testing.T) {
	c := newChainFixture(t)
	c.seed(t, c.entry(c.slot, "Time to take: A", "1"))
	c.relay.Tick(t.Context()) // live message 1001
	if s := c.sends(); len(s) != 1 {
		t.Fatalf("primary sends = %v, want 1", s)
	}
	if _, err := c.store.CancelRelayRefire(t.Context(), c.accountID, c.stem); err != nil {
		t.Fatalf("cancel: %v", err) // the chain lost, the message still live
	}
	c.put204(t, putBody(0, "", c.listed("1", "Time to take: A")))
	got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire)
	if len(got) != 1 || got[0].SupersedesMessageID != 1001 {
		t.Fatalf("re-fires = %+v, want one superseding 1001", got)
	}
	if _, err := c.db.ExecContext(t.Context(), `UPDATE scheduled_pushes SET fire_at_unix = ? WHERE id = ?`, time.Now().Add(-time.Second).Unix(), got[0].ID); err != nil {
		t.Fatalf("advance: %v", err)
	}
	c.relay.Tick(t.Context())
	if s := c.sends(); len(s) != 1 {
		t.Fatalf("sends = %v, want one", s)
	}
	if d := c.deletes(); len(d) != 1 || !strings.Contains(d[0], `"message_id":1001`) {
		t.Fatalf("deleteMessage calls = %v, want the earlier 1001", d)
	}
}

func TestChains_StemPlannedInHorizonKeepsChain(t *testing.T) { // acceptance 7
	c := newChainFixture(t)
	c.arm(t, c.stem, time.Now().Add(30*time.Minute), 0)
	entry := fmt.Sprintf(`{"fire_at_unix":%d,"delivery":"telegram","tg_text":"Time to take: B","tg_callback":%q,"tg_med_ids":"2"}`, time.Now().Add(15*time.Minute).Unix(), c.stem)
	c.put204(t, putBody(0, entry, "[]"))
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 {
		t.Fatalf("re-fires = %+v, want the chain kept beside the snooze-end entry", got)
	}
}

func TestChains_OtherStemsSurvive(t *testing.T) { // acceptance 8
	c := newChainFixture(t)
	at := time.Now().Add(30 * time.Minute)
	w := "w:6:20261217"
	bp := fmt.Sprintf("bp:%d", c.slot.Unix())
	for _, stem := range []string{w, bp} {
		if err := c.store.InsertRelayRefire(t.Context(), c.accountID, at, "x", stem); err != nil {
			t.Fatalf("insert %s: %v", stem, err)
		}
	}
	c.put204(t, putBody(0, "", "[]"))
	for _, stem := range []string{w, bp} {
		if got := c.rows(t, stem, cloudstore.PushOriginRelayRefire); len(got) != 1 {
			t.Fatalf("%s re-fires = %+v, want kept", stem, got)
		}
	}
}

func TestChains_KeptPrimaryPlusListedSendsOnce(t *testing.T) { // acceptance 9
	c := newChainFixture(t)
	c.seed(t, c.entry(c.slot, "Time to take: A, B", "1,2"))
	c.put204(t, putBody(0, "", c.listed("2", "Time to take: B")))
	c.relay.Tick(t.Context())
	if s := c.sends(); len(s) != 1 || !strings.Contains(s[0], "Time to take: B") || strings.Contains(s[0], "A, B") {
		t.Fatalf("sends = %v, want one message naming B (R-new narrowed the kept row)", s)
	}
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 {
		t.Fatalf("re-fires = %+v, want exactly one after the send", got)
	}
}

func TestChains_UnlistedDueClientRowDropped(t *testing.T) { // R-new
	c := newChainFixture(t)
	c.seed(t, c.entry(c.slot, "Time to take: A", "1"))
	c.put204(t, putBody(0, "", "[]"))
	c.relay.Tick(t.Context())
	if s := c.sends(); len(s) != 0 {
		t.Fatalf("sends = %v, want none for a slot no longer due", s)
	}
}

func TestChains_InvalidItemRejectsWholePut(t *testing.T) { // acceptance 10
	c := newChainFixture(t)
	c.arm(t, c.stem, time.Now().Add(30*time.Minute), 0)
	var many []string
	for i := 0; i <= maxScheduleChains; i++ {
		many = append(many, fmt.Sprintf(`{"callback":"s:%d"}`, 1_800_000_000+i))
	}
	for name, chains := range map[string]string{
		"bad stem":  `[{"callback":"w:6:20261217"}]`,
		"no slot":   `[{"callback":"s:abc"}]`,
		"bad ids":   fmt.Sprintf(`[{"callback":%q,"med_ids":"1;2"}]`, c.stem),
		"long text": fmt.Sprintf(`[{"callback":%q,"text":%q}]`, c.stem, strings.Repeat("x", maxScheduleTGTextLen+1)),
		"over cap":  "[" + strings.Join(many, ",") + "]",
	} {
		if rec := c.putRaw(t, putBody(0, "", chains)); rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400", name, rec.Code)
		}
	}
	if got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire); len(got) != 1 || got[0].TGMedIDs != "1,2" {
		t.Fatalf("re-fires = %+v, want unchanged", got)
	}
}

func TestChains_RestoreAfterLateCancel(t *testing.T) { // acceptance 12
	c := newChainFixture(t)
	// Snooze-end row of the slot came due; the stalled snooze cancel lands now.
	c.seed(t, c.entry(time.Now().UTC().Add(-time.Second), "Time to take: A", "1"))
	c.post(t, "/api/telegram/cancel-refire", fmt.Sprintf(`{"callback":%q}`, c.stem))
	if got := c.rows(t, c.stem, cloudstore.PushOriginClient); len(got) != 0 {
		t.Fatalf("client rows = %+v, want the late cancel to have dropped them", got)
	}
	c.put204(t, putBody(0, "", c.listed("1", "Time to take: A")))
	got := c.rows(t, c.stem, cloudstore.PushOriginRelayRefire)
	if len(got) != 1 || got[0].TGMedIDs != "1" || got[0].TGText != "Time to take: A" {
		t.Fatalf("re-fires = %+v, want one chain restored", got)
	}
	// An hour on: the restored chain sends once.
	if _, err := c.db.ExecContext(t.Context(), `UPDATE scheduled_pushes SET fire_at_unix = ? WHERE id = ?`, time.Now().Add(-time.Second).Unix(), got[0].ID); err != nil {
		t.Fatalf("advance: %v", err)
	}
	c.relay.Tick(t.Context())
	if s := c.sends(); len(s) != 1 || !strings.Contains(s[0], "Time to take: A") {
		t.Fatalf("sends = %v, want the restored reminder once", s)
	}
}
