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

// med-iiqb: a snoozed workout comes back once on Telegram. The Snooze button arms
// the relay's own re-fire, and the vault's horizon then plans the same second; a
// snooze in the app (or by an assistant) has only the horizon's entry. These drive
// the real webhook, cancel-refire, schedule PUT and relay tick.
func TestWorkoutSnooze_OneTelegramMessage(t *testing.T) {
	const stem = "w:6:20260720"
	for _, delivery := range []string{cloudstore.DeliveryTelegram, cloudstore.DeliveryBoth} {
		setup := func(t *testing.T) (c chainFixture, sender *fakeSender, tick func(), put func(at time.Time), end time.Time) {
			c = newChainFixture(t)
			publishInboxKey(t, c.store, c.accountID)
			if err := c.store.UpsertPushSubscription(t.Context(), c.accountID, "https://push.example.invalid/a", "p256dh", "auth", time.Now().UTC()); err != nil {
				t.Fatalf("UpsertPushSubscription: %v", err)
			}
			sender = &fakeSender{goneFor: map[string]bool{}}
			relay := NewRelay(c.store, sender, c.api, 0)
			tick = func() { relay.Tick(t.Context()) }
			put = func(at time.Time) {
				t.Helper()
				ct := ""
				if delivery == cloudstore.DeliveryBoth {
					ct = `,"ct":"` + base64.StdEncoding.EncodeToString([]byte("push")) + `"`
				}
				c.put204(t, putBody(0, fmt.Sprintf(`{"fire_at_unix":%d,"delivery":%q,"tg_text":"from the vault","tg_callback":%q%s}`, at.Unix(), delivery, stem, ct), "[]"))
			}
			// The button: Snooze 1h.
			if rec := postWebhook(t, c.top, c.childPath, c.secret, workoutCallbackUpdate(stem+":snooze1h", 12345, "Leg day")); rec.Code != http.StatusOK {
				t.Fatalf("snooze tap status = %d", rec.Code)
			}
			refire := c.rows(t, stem, cloudstore.PushOriginRelayRefire)
			if len(refire) != 1 {
				t.Fatalf("re-fires = %+v, want one", refire)
			}
			c.sends()
			return c, sender, tick, put, refire[0].FireAt
		}
		// passed moves every unsent row back by d, as if d had gone by.
		passed := func(t *testing.T, c chainFixture, d time.Duration) {
			t.Helper()
			if _, err := c.db.ExecContext(t.Context(), `UPDATE scheduled_pushes SET fire_at_unix = fire_at_unix - ? WHERE sent_at_unix IS NULL`, int64(d/time.Second)); err != nil {
				t.Fatalf("shift rows: %v", err)
			}
		}
		pushes := 0
		if delivery == cloudstore.DeliveryBoth {
			pushes = 1
		}

		t.Run(delivery+", button snooze, then an upload before and after the message", func(t *testing.T) {
			c, sender, tick, put, end := setup(t)
			put(end)
			// The Web Push half keeps its stem, so start / skip still cancel it.
			if got := c.rows(t, stem, cloudstore.PushOriginClient); len(got) != pushes {
				t.Fatalf("client rows = %+v, want %d with the stem", got, pushes)
			}
			passed(t, c, time.Hour+time.Minute)
			tick()
			if s := c.sends(); len(s) != 1 || !strings.Contains(s[0], "Leg day") {
				t.Fatalf("sends = %v, want the relay's own once", s)
			}
			if len(sender.sent) != pushes {
				t.Fatalf("web pushes = %d, want %d", len(sender.sent), pushes)
			}
			// A device clock a little behind still lists the snooze end.
			put(end.Add(-time.Hour - time.Minute))
			tick()
			if s := c.sends(); len(s) != 0 {
				t.Fatalf("sends after the late upload = %v, want none", s)
			}
		})

		for _, cancelFirst := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s, button snooze, then a longer one in the app, cancel first %v", delivery, cancelFirst), func(t *testing.T) {
				c, sender, tick, put, end := setup(t)
				later := end.Add(time.Hour)
				cancel := func() { c.post(t, "/api/telegram/cancel-refire", fmt.Sprintf(`{"callback":%q}`, stem)) }
				if cancelFirst {
					cancel()
					put(later)
				} else {
					put(later)
					cancel()
				}
				if d := c.deletes(); len(d) != 1 || !strings.Contains(d[0], `"message_id":9`) {
					t.Fatalf("deleteMessage calls = %v, want the live message 9", d)
				}
				passed(t, c, time.Hour+time.Minute) // the button's snooze end
				tick()
				if s := c.sends(); len(s) != 0 || len(sender.sent) != 0 {
					t.Fatalf("at the button's time: sends = %v, web pushes = %d, want none", s, len(sender.sent))
				}
				passed(t, c, time.Hour)
				tick()
				tick()
				if s := c.sends(); len(s) != 1 || !strings.Contains(s[0], "from the vault") {
					t.Fatalf("sends = %v, want one at the new end", s)
				}
				if len(sender.sent) != pushes {
					t.Fatalf("web pushes = %d, want %d", len(sender.sent), pushes)
				}
			})
		}
	}
}
