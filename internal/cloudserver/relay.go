package cloudserver

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/SherClockHolmes/webpush-go"
	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
	"github.com/korjavin/medicationtrackerbot/internal/tgclient"
)

// relaySendTimeout bounds a single subscription's push-service round trip so
// one slow endpoint can't stall an entire tick.
const relaySendTimeout = 10 * time.Second

// maxMedRefireWindow caps how long past a dose slot the relay keeps re-firing an
// unconfirmed med reminder. Derived from the slot instant carried in the "s:"
// callback (no counter): once now - slot exceeds this, the relay stops chaining.
const maxMedRefireWindow = 6 * time.Hour

// The dry-queue sweep's cadence and thresholds. The warning fires at most once
// a day per account (warnCooldown) once the account's scheduled-push queue is
// close to running dry (dryQueueWarnWithin, default 120h) — or has already run
// dry. There is deliberately no sync-recency threshold any more: see
// cloudstore.AccountsNeedingStaleSyncWarning (bd med-2lx).
const (
	staleSweepInterval        = time.Hour
	warnCooldown              = 24 * time.Hour
	defaultDryQueueWarnWithin = 120 * time.Hour
)

// sentIdentityRetention is how long a SENT reminder row keeps the addressing a
// tap resolves against (tg_callback/tg_med_ids/tg_message_id — see MarkPushSent).
// Same 48h the retired slotmeds records used, for the same reason: tapping Confirm
// on yesterday evening's message this morning must still name its meds, long after
// the 6h re-fire chain ended (med-kbpf). It is also exactly Telegram's bot-delete
// window, so the message id it holds is dropped when it stops being deletable
// (med-r3dm).
const sentIdentityRetention = 48 * time.Hour

// staleSyncWarningPayload is the server-composed, content-free push body
// (Task 7): a literal constant, never derived from account data, sent
// outside the NK app-layer encryption path. web/cloud/sw.js recognizes
// kind=="server-warning" and renders it directly instead of attempting an NK
// decrypt.
var staleSyncWarningPayload = mustMarshalStaleSyncWarning()

func mustMarshalStaleSyncWarning() []byte {
	b, err := json.Marshal(struct {
		Kind  string `json:"kind"`
		Title string `json:"title"`
		Body  string `json:"body"`
	}{Kind: "server-warning", Title: "Med Tracker", Body: "Open the app to keep reminders running"})
	if err != nil {
		panic(err) // static literal — cannot fail
	}
	return b
}

// inboxWakePayload is the second server-composed, content-free push (bd
// med-5fo): the server knows the instant a Telegram event lands in an account's
// sealed inbox, and only an unlocked tab can apply it. Same non-NK channel as
// staleSyncWarningPayload — a bare kind tag, no title/body, because sw.js keys
// the (fixed, client-side) notification text off `kind` and never renders
// server-supplied strings here.
var inboxWakePayload = mustMarshalKind("inbox-wake")

// transferClaimedPayload is the third server-composed, content-free push (bd
// med-r1j2.9): a device claimed one of the account's add-device slots, and the
// origin — often backgrounded, its 2 s poll frozen — must come back to compare
// the match code and approve before the slot expires. A bare kind tag like
// inboxWakePayload: no slot id, no platform, no expiry; sw.js renders a fixed
// client-side text and the tap opens the live Approve screen if one is open.
var transferClaimedPayload = mustMarshalKind(transferClaimedKind)

const transferClaimedKind = "transfer_claimed"

func mustMarshalKind(kind string) []byte {
	b, err := json.Marshal(struct {
		Kind string `json:"kind"`
	}{Kind: kind})
	if err != nil {
		panic(err) // static literal — cannot fail
	}
	return b
}

// inboxWakeCooldown coalesces a burst: at most one wake push per account per
// window. A drain is per-ACCOUNT, not per-message, so the tab woken by the
// first message of a burst drains the rest of it too — a later wake would only
// spend the browser's silent-push budget for nothing.
const inboxWakeCooldown = 10 * time.Second

// PushSender delivers one already-encrypted payload to one subscription,
// signed with that subscription's account's own VAPID keypair, and reports
// the push service's HTTP status (or a transport error). Swappable in tests
// for a fake that never hits the network.
type PushSender interface {
	Send(ctx context.Context, sub cloudstore.PushSubscription, keys cloudstore.AccountVAPIDKeys, ct []byte) (statusCode int, err error)
}

// TelegramSender forwards one client-composed reminder to an account's linked
// Telegram bot. Deliberately narrow: the relay hands over bytes it was given
// and learns nothing else about the account. Nil when the deployment has no
// manager bot configured, in which case telegram entries are dropped.
type TelegramSender interface {
	SendReminder(ctx context.Context, accountID, text, callbackStem string) (int64, error)
	// DeleteReminder best-effort deletes a previously-sent reminder message so a
	// re-fire leaves one live message per chain. Account-scoped: it resolves the
	// chat internally, so the relay never touches a chat_id.
	DeleteReminder(ctx context.Context, accountID string, messageID int64) error
}

// WebPushSender is the production PushSender. ct is already NK-encrypted
// app-layer ciphertext (see docs/cloud-crypto.md); webpush-go wraps it in
// RFC 8291 per subscription — the relay composes nothing and can read
// nothing. The VAPID keypair is per-account (passed into Send), not held
// here; Subject/BaseDomain are service-wide (RFC 8292 identifies the relay
// operator, never the user).
type WebPushSender struct {
	Subject    string
	BaseDomain string
}

func (s *WebPushSender) Send(ctx context.Context, sub cloudstore.PushSubscription, keys cloudstore.AccountVAPIDKeys, ct []byte) (int, error) {
	resp, err := webpush.SendNotificationWithContext(ctx, ct, &webpush.Subscription{
		Endpoint: sub.Endpoint,
		Keys:     webpush.Keys{Auth: sub.Auth, P256dh: sub.P256dh},
	}, &webpush.Options{
		HTTPClient:      &http.Client{Timeout: 10 * time.Second},
		Subscriber:      vapidSubjectFor(sub.Endpoint, s.Subject, s.BaseDomain),
		VAPIDPublicKey:  keys.PublicKey,
		VAPIDPrivateKey: keys.PrivateKey,
		TTL:             12 * 3600,
	})
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	return resp.StatusCode, nil
}

// vapidSubjectFor picks the RFC 8292 VAPID subject for one push-service
// endpoint. Apple's push service rejects a mailto: subject and requires an
// https:// one; FCM/Mozilla expect the configured mailto:. Cloud-local copy
// of the switch in internal/webpush/webpush.go (bot mode) — kept separate
// since that version is entangled with bot config.
func vapidSubjectFor(endpoint, subject, baseDomain string) string {
	if strings.Contains(endpoint, "push.apple.com") {
		return "https://" + baseDomain
	}
	return subject
}

// relayStore is the subset of *cloudstore.Repo the blind push relay needs.
type relayStore interface {
	DueScheduledPushes(ctx context.Context, now time.Time) ([]cloudstore.ScheduledPush, error)
	MarkPushSent(ctx context.Context, id int64, sentAt time.Time, tgMessageID int64) error
	PushIsPending(ctx context.Context, id int64) (bool, error)
	List(ctx context.Context, accountID string) ([]cloudstore.PushSubscription, error)
	Disable(ctx context.Context, endpoint string) error
	AccountsNeedingStaleSyncWarning(ctx context.Context, now time.Time, dryQueueWithin, warnCooldown time.Duration) ([]string, error)
	StaleTelegramAccounts(ctx context.Context, now time.Time, dryQueueWithin time.Duration, cutoff time.Time) ([]cloudstore.StaleTelegramAccount, error)
	TelegramPlanAt(ctx context.Context, accountID string) (time.Time, error)
	ForgetTelegramPlans(ctx context.Context, cutoff time.Time) error
	MarkStaleSyncWarned(ctx context.Context, accountID string, now time.Time) error
	AccountVAPIDKeysByID(ctx context.Context, accountID string) (cloudstore.AccountVAPIDKeys, error)
	BotByAccount(ctx context.Context, accountID string) (*cloudstore.TGBot, error)
	LastReminderMessageID(ctx context.Context, accountID, tgCallback string) (int64, error)
	RescheduleRelayRefire(ctx context.Context, accountID string, fireAt time.Time, tgText, tgCallback, tgMedIDs string, supersedesMessageID int64) error
	ScrubSentPushIdentity(ctx context.Context, before time.Time) (int64, error)
	SweepExpiredInviteRequests(ctx context.Context, now time.Time) error
	SweepExpiredShareLinks(ctx context.Context, now time.Time) (int, error)
	ListNativePushTokens(ctx context.Context, accountID string) ([]cloudstore.NativePushToken, error)
	DeleteNativePushToken(ctx context.Context, accountID, platform, token string) error
	SweepDisabledNativePushTokens(ctx context.Context) (int64, error)
}

// Relay is the blind push-firing loop: it never decrypts or composes a
// payload, only forwards each due scheduled_pushes.ct blob to every enabled
// subscription for that account. It also runs Task 7's hourly stale-sync
// sweep, which is the one exception that composes its own (content-free)
// payload server-side.
type Relay struct {
	store              relayStore
	sender             PushSender
	tg                 TelegramSender // nil when no manager bot is configured
	interval           time.Duration
	dryQueueWarnWithin time.Duration

	// Coalescing state for WakeInbox: accountID -> instant of its last wake.
	// ponytail: an unbounded in-memory map (one time.Time per account that ever
	// received Telegram mail) and per-process, so a multi-replica deploy would
	// wake once per replica. Both are fine for single-process cmd/cloud; a
	// sweep or a DB column if either changes.
	wakeMu       sync.Mutex
	lastWake     map[string]time.Time
	wakeCooldown time.Duration
	// trailing marks accounts with a trailing coalesced push wake already
	// scheduled at the cooldown boundary (bd med-j0tc). Entries live only
	// until the timer fires, so unlike lastWake this map stays tiny.
	trailing map[string]bool

	// broker, when set, gets a content-free fan-out on EVERY WakeInbox call —
	// including ones whose push half the cooldown suppresses. An SSE wake
	// costs one in-memory nudge per open tab, not silent-push budget, so it is
	// never coalesced.
	broker *InboxBroker

	// native maps a token platform (cloudstore.NativePushIOS/Android) to its
	// APNs/FCM sender (bd med-erq1.2). A platform with no sender configured is
	// absent, and its tokens are skipped.
	native map[string]NativePushSender

	staleSweepMu sync.Mutex // held for a whole StaleSyncSweep

	// now/after are time.Now/time.AfterFunc, injectable so trailing-wake
	// timing tests don't sleep through the real 10s cooldown.
	now   func() time.Time
	after func(d time.Duration, f func())
}

// NewRelay builds a Relay that ticks every 30s. dryQueueWarnWithin is
// CLOUD_DRY_QUEUE_WARN_HOURS (Task 7); <= 0 uses the 120h default. tg may be
// nil — the relay then serves web-push entries only.
func NewRelay(store relayStore, sender PushSender, tg TelegramSender, dryQueueWarnWithin time.Duration) *Relay {
	if dryQueueWarnWithin <= 0 {
		dryQueueWarnWithin = defaultDryQueueWarnWithin
	}
	return &Relay{
		store:              store,
		sender:             sender,
		tg:                 tg,
		interval:           30 * time.Second,
		dryQueueWarnWithin: dryQueueWarnWithin,
		lastWake:           make(map[string]time.Time),
		wakeCooldown:       inboxWakeCooldown,
		trailing:           make(map[string]bool),
		now:                time.Now,
		after:              func(d time.Duration, f func()) { time.AfterFunc(d, f) },
	}
}

// SetEventBroker wires the SSE fan-out WakeInbox notifies on every call. A
// setter (rather than a NewRelay param) so the ~15 existing call sites don't
// churn; unset leaves WakeInbox push-only, exactly as before.
func (rl *Relay) SetEventBroker(b *InboxBroker) { rl.broker = b }

// SetNativePush wires the APNs/FCM senders the inbox wake and the dry-queue
// warning fan out to after Web Push. Unset (or empty) = Web Push only.
func (rl *Relay) SetNativePush(senders map[string]NativePushSender) { rl.native = senders }

// Run ticks until ctx is cancelled. Call it in its own goroutine, passing the
// same context the HTTP server shuts down on, so the relay stops with it.
func (rl *Relay) Run(ctx context.Context) {
	ticker := time.NewTicker(rl.interval)
	defer ticker.Stop()
	staleTicker := time.NewTicker(staleSweepInterval)
	defer staleTicker.Stop()
	rl.RetentionSweep(ctx) // at startup: a restart must not wait an hour
	// The stale sweep too: restarts less than an hour apart would mean none at
	// all, and a notice past staleNoticeWindow is lost (med-xpso). On its own
	// goroutine, so slow sends don't hold up due reminders after a restart.
	go rl.StaleSyncSweep(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			rl.Tick(ctx)
		case <-staleTicker.C:
			rl.RetentionSweep(ctx)
			rl.StaleSyncSweep(ctx)
		}
	}
}

// RetentionSweep deletes invite requests and share links past their retention
// (med-wz0o), and native push tokens left disabled by older servers (med-lbjc). The insert paths sweep too, but only when a row is created; this
// keeps the documented retention on a quiet server. Both are idempotent DELETEs
// by age, so racing an insert-time sweep is harmless. Exported for tests.
func (rl *Relay) RetentionSweep(ctx context.Context) {
	now := time.Now().UTC()
	if err := rl.store.SweepExpiredInviteRequests(ctx, now); err != nil {
		slog.Error("retention sweep: invite requests", "error", err)
	}
	if n, err := rl.store.SweepExpiredShareLinks(ctx, now); err != nil {
		slog.Error("retention sweep: share links", "error", err)
	} else if n > 0 {
		slog.Info("retention sweep: share links", "deleted", n)
	}
	// bd med-lbjc: dead native tokens disabled before deletion became the rule.
	if n, err := rl.store.SweepDisabledNativePushTokens(ctx); err != nil {
		slog.Error("retention sweep: disabled native push tokens", "error", err)
	} else if n > 0 {
		slog.Info("retention sweep: disabled native push tokens", "deleted", n)
	}
}

// Tick runs one due-push sweep. Exported so tests can drive it without
// waiting on the real ticker interval.
func (rl *Relay) Tick(ctx context.Context) {
	due, err := rl.store.DueScheduledPushes(ctx, time.Now().UTC())
	if err != nil {
		slog.Error("push relay: list due pushes", "error", err)
		return
	}

	subsByAccount := make(map[string][]cloudstore.PushSubscription)
	keysByAccount := make(map[string]cloudstore.AccountVAPIDKeys)
	for _, p := range due {
		// due is a snapshot: a send earlier in this tick may have deleted this
		// row (scheduleMedRefire replaces the slot's pending refire), and
		// sending it anyway would leave the earlier message live (med-xk3h).
		// On a lookup error fall through (fail open): a duplicate reminder is
		// better than a dropped one.
		if pending, err := rl.store.PushIsPending(ctx, p.ID); err == nil && !pending {
			continue
		}
		// An empty delivery is a pre-C3b row: web push, as before.
		delivery := p.Delivery
		if delivery == "" {
			delivery = cloudstore.DeliveryWebPush
		}

		if delivery == cloudstore.DeliveryWebPush || delivery == cloudstore.DeliveryBoth {
			rl.sendWebPush(ctx, p, subsByAccount, keysByAccount)
		}

		var (
			tgMessageID int64
			tgSent      bool
		)
		if delivery == cloudstore.DeliveryTelegram || delivery == cloudstore.DeliveryBoth {
			rl.adoptLiveSlotMessage(ctx, &p)
			tgMessageID, tgSent = rl.sendTelegram(ctx, p)
		}

		// Mark sent whatever happened on either channel: delivery is
		// at-most-once. Retrying a "both" entry because its web-push half hit a
		// lookup error would re-send its Telegram half, and a permanently
		// unlinked chat or revoked token would re-fire forever. A DB outage
		// fails MarkPushSent too, so the row is naturally retried then.
		marked := true
		if err := rl.store.MarkPushSent(ctx, p.ID, time.Now().UTC(), tgMessageID); err != nil {
			slog.Error("push relay: mark sent", "id", p.ID, "error", err)
			marked = false
		}

		// Chain the next re-fire only AFTER p is marked sent.
		// RescheduleRelayRefire deletes every *pending* row for this callback,
		// so chaining first deleted p itself (still pending), and the
		// MarkPushSent above then updated a gone row: delivery was unaffected
		// but sent re-fires vanished from scheduled_pushes, leaving no audit
		// trail (med-ls3i). If the mark failed, p is still pending for the next
		// tick's retry — chaining would delete that retry instead.
		//
		// ponytail: the two writes are not one transaction, so a crash in the
		// gap ends that slot's hourly nag (the reminder itself already sent,
		// and the client's next ReplaceSchedule repopulates client-origin
		// rows). Upgrade path if that ever bites: a store method that marks
		// sent and inserts the successor inside RescheduleRelayRefire's
		// existing tx.
		if tgSent && marked {
			rl.scheduleMedRefire(ctx, p, tgMessageID)
		}

		// Best-effort: delete the prior message in this chain so exactly one live
		// reminder remains. A failed delete (already gone / >48h old) never aborts.
		// Last, because it can take as long as the client's timeout: a tap on the
		// new message counts only once its id is on file (med-f4qe).
		if tgSent && p.SupersedesMessageID != 0 {
			if err := rl.tg.DeleteReminder(ctx, p.AccountID, p.SupersedesMessageID); err != nil {
				slog.Warn("push relay: delete superseded reminder", "accountID", p.AccountID, "error", err)
			}
		}
	}
}

// sendWebPush fans one due entry out to every enabled subscription for its
// account, memoizing the per-account subscription list and VAPID keys across
// the tick.
func (rl *Relay) sendWebPush(
	ctx context.Context,
	p cloudstore.ScheduledPush,
	subsByAccount map[string][]cloudstore.PushSubscription,
	keysByAccount map[string]cloudstore.AccountVAPIDKeys,
) {
	subs, ok := subsByAccount[p.AccountID]
	if !ok {
		var err error
		subs, err = rl.store.List(ctx, p.AccountID)
		if err != nil {
			slog.Error("push relay: list subscriptions", "accountID", p.AccountID, "error", err)
			return
		}
		subsByAccount[p.AccountID] = subs
	}

	keys, ok := keysByAccount[p.AccountID]
	if !ok {
		var err error
		keys, err = rl.store.AccountVAPIDKeysByID(ctx, p.AccountID)
		if err != nil {
			slog.Error("push relay: load VAPID keys", "accountID", p.AccountID, "error", err)
			return
		}
		keysByAccount[p.AccountID] = keys
	}

	if keys.PublicKey == "" || keys.PrivateKey == "" {
		slog.Warn("push relay: account has no VAPID keys, skipping send", "accountID", p.AccountID)
		return
	}
	for _, sub := range subs {
		rl.send(ctx, sub, keys, p.CT)
	}
}

// adoptLiveSlotMessage keeps one live reminder per med slot (med-ru2e): a
// client-origin row (e.g. the snooze-end reminder) carries no
// supersedes_message_id, so fill it from the slot's live message, as a relay
// re-fire already has. Only client-origin s: rows adopt; relay re-fires carry their own id.
func (rl *Relay) adoptLiveSlotMessage(ctx context.Context, p *cloudstore.ScheduledPush) {
	if p.Origin != cloudstore.PushOriginClient || p.SupersedesMessageID != 0 || !strings.HasPrefix(p.TGCallback, tgclient.CallbackSlotPrefix) {
		return
	}
	id, err := rl.store.LastReminderMessageID(ctx, p.AccountID, p.TGCallback)
	if err != nil {
		slog.Warn("push relay: look up live slot message", "accountID", p.AccountID, "error", err)
		return
	}
	p.SupersedesMessageID = id
}

// neutralReminderText fits any reminder: the server no longer knows which one
// it is (med-w6gx.58).
const neutralReminderText = "You have a reminder due now. Open the app to see what it is."

// sendTelegram forwards p.TGText to the account's linked bot. Every failure is
// logged and swallowed: the caller still marks the row sent, so a revoked token
// or an account that never tapped /start cannot re-fire the same reminder on
// every tick forever. Returns the new TG message id and whether the send
// succeeded, so the caller can chain the next re-fire after marking p sent.
//
// An empty text is a row that lost it to an unlink (cloudstore.DeleteBot). With
// no chat linked there is nothing to send and nothing wrong. With one linked
// again and no schedule upload since, the reminder must not vanish: a neutral
// message goes out once, without buttons (the row names no dose to act on),
// and reports not sent, so no repeat is armed and no message id is kept.
func (rl *Relay) sendTelegram(ctx context.Context, p cloudstore.ScheduledPush) (int64, bool) {
	if p.TGText == "" {
		// On a lookup error go on: SendReminder looks the bot up itself.
		if bot, err := rl.store.BotByAccount(ctx, p.AccountID); errors.Is(err, sql.ErrNoRows) || (err == nil && bot.ChatID == nil) {
			return 0, false
		}
	}
	if rl.tg == nil {
		slog.Warn("push relay: telegram entry but no telegram sender configured", "accountID", p.AccountID)
		return 0, false
	}
	if p.TGText == "" {
		slog.Warn("push relay: reminder has no text since an unlink, sending the neutral message", "accountID", p.AccountID, "id", p.ID)
		if _, err := rl.tg.SendReminder(ctx, p.AccountID, neutralReminderText, ""); err != nil {
			slog.Error("push relay: telegram send", "accountID", p.AccountID, "error", err)
		}
		return 0, false
	}
	newID, err := rl.tg.SendReminder(ctx, p.AccountID, p.TGText, p.TGCallback)
	if err != nil {
		slog.Error("push relay: telegram send", "accountID", p.AccountID, "error", err)
		return 0, false
	}
	return newID, true
}

// scheduleMedRefire chains the next re-fire of an unconfirmed med reminder. When
// a med send ("s:<slotUnix>" callback, not a workout "w:" one) succeeds and the
// dose slot is still within maxMedRefireWindow, it schedules the next re-fire at
// now+1h; a Confirm/Snooze tap (which cancels/reschedules the same callback key)
// or crossing the window ends the chain. Both the primary send and each
// relay_refire flow through here, so the hourly nag perpetuates without a
// counter. Zero-knowledge: it copies only the already-cleartext
// tg_text/callback/med-ids — the identity travels the whole chain so the LAST
// re-fire is as tappable as the first (med-kbpf).
func (rl *Relay) scheduleMedRefire(ctx context.Context, p cloudstore.ScheduledPush, supersedesMessageID int64) {
	rest, ok := strings.CutPrefix(p.TGCallback, tgclient.CallbackSlotPrefix)
	if !ok {
		return // not a med dose reminder (e.g. a workout re-fire owns its own chain)
	}
	slotUnix, err := strconv.ParseInt(rest, 10, 64)
	if err != nil {
		return // malformed stem — never render a nag we can't reason about
	}
	now := time.Now().UTC()
	if now.Sub(time.Unix(slotUnix, 0).UTC()) > maxMedRefireWindow {
		return // past the cap: stop nagging
	}
	if err := rl.store.RescheduleRelayRefire(ctx, p.AccountID, now.Add(time.Hour), p.TGText, p.TGCallback, p.TGMedIDs, supersedesMessageID); err != nil {
		slog.Error("push relay: schedule med refire", "accountID", p.AccountID, "error", err)
	}
}

// staleTelegramText is the dry-queue notice in Telegram (bd med-xpso): a fixed
// sentence, never derived from account data.
const staleTelegramText = "Open Med Tracker to keep your reminders running. Taking doses here in Telegram doesn't plan new ones."

const (
	// staleNoticeWindow is how long after the account's hour its notice may
	// still go out: enough for the hourly sweep and a restart, too short to
	// reach into the night. Missed, it waits for the next day.
	staleNoticeWindow = 2 * time.Hour
	// staleTelegramDailyDays: up to this day after the last upload Telegram
	// gets the notice daily, then every 7th day until the app is opened.
	staleTelegramDailyDays = 14
	// staleTelegramMaxDays ends it in Telegram, and the plan's Telegram time is
	// forgotten. The push goes on by the rule for every other account.
	staleTelegramMaxDays = 90
)

// staleNoticeDue decides one sweep for an account with Telegram reminders on.
// Its notice time is once a day, at the time of day of its last planned
// reminder. due: that time has just come and this day's notice has not gone out
// (the 12 hours keep a warning from the hourly push rule off the same half
// day). telegram: Telegram gets it too on this day. The days count from the
// last upload to the notice time, so nothing but last_warned_unix is stored; a
// plan of staleTelegramMaxDays never gets here.
func staleNoticeDue(a cloudstore.StaleTelegramAccount, now time.Time) (due, telegram bool) {
	const day = 24 * time.Hour
	since := now.Sub(a.LastReminder) % day
	if since < 0 { // the last reminder is still ahead
		since += day
	}
	at := now.Add(-since)
	if since >= staleNoticeWindow || !a.LastWarned.Before(at.Add(-day/2)) {
		return false, false
	}
	n := int(at.Sub(a.LastSchedule) / day)
	return true, n <= staleTelegramDailyDays || n%7 == 0
}

// StaleSyncSweep sends the generic dry-queue warning to every account whose
// scheduled-push queue is about to run dry — or already has. With Telegram
// reminders on, the notice goes to the devices and to Telegram together, at the
// account's own hour (staleNoticeDue); every other account gets the push at
// most once per warnCooldown. Exported so tests can drive it without waiting on
// the hourly ticker.
//
// One sweep at a time: a second one would not see the notices the first has
// yet to mark. It is skipped; the next hour catches up.
func (rl *Relay) StaleSyncSweep(ctx context.Context) {
	if !rl.staleSweepMu.TryLock() {
		return
	}
	defer rl.staleSweepMu.Unlock()
	now := rl.now().UTC()
	// Piggy-backed on the same hourly tick: expire the tap addressing left on
	// sent rows (med-kbpf). Nothing here depends on it, so a failure only logs.
	if _, err := rl.store.ScrubSentPushIdentity(ctx, now.Add(-sentIdentityRetention)); err != nil {
		slog.Error("push relay: scrub sent push identity", "error", err)
	}
	tgCutoff := now.AddDate(0, 0, -staleTelegramMaxDays)
	if err := rl.store.ForgetTelegramPlans(ctx, tgCutoff); err != nil {
		slog.Error("push relay: forget old telegram plans", "error", err)
	}
	accountIDs, err := rl.store.AccountsNeedingStaleSyncWarning(ctx, now, rl.dryQueueWarnWithin, warnCooldown)
	if err != nil {
		slog.Error("push relay: list stale-sync accounts", "error", err)
		return
	}

	// On an error (or with no sender) these accounts keep the push rule below.
	var tgAccounts []cloudstore.StaleTelegramAccount
	if rl.tg != nil {
		if tgAccounts, err = rl.store.StaleTelegramAccounts(ctx, now, rl.dryQueueWarnWithin, tgCutoff); err != nil {
			slog.Error("push relay: list stale telegram accounts", "error", err)
		}
	}
	onTelegram := make(map[string]bool, len(tgAccounts))
	for _, a := range tgAccounts {
		onTelegram[a.AccountID] = true
		due, telegram := staleNoticeDue(a, now)
		// The push goes first: a failed Telegram send must not cost it.
		if !due || !rl.samePlan(ctx, a) || !rl.pushStaleWarning(ctx, a.AccountID) {
			continue
		}
		if telegram && rl.samePlan(ctx, a) {
			// Logged and marked all the same: a blocked bot gets one try per
			// notice, not one per sweep.
			if _, err := rl.tg.SendReminder(ctx, a.AccountID, staleTelegramText, ""); err != nil {
				slog.Error("push relay: telegram stale-sync warning", "accountID", a.AccountID, "error", err)
			}
		}
		rl.markStaleWarned(ctx, a.AccountID, now)
	}

	for _, accountID := range accountIDs {
		if !onTelegram[accountID] && rl.pushStaleWarning(ctx, accountID) {
			rl.markStaleWarned(ctx, accountID, now)
		}
	}
}

// samePlan reports whether the Telegram plan the sweep listed still stands. The
// sends before it can take minutes; meanwhile a new plan may have Telegram or
// all reminders off, or the chat may be unlinked.
func (rl *Relay) samePlan(ctx context.Context, a cloudstore.StaleTelegramAccount) bool {
	last, err := rl.store.TelegramPlanAt(ctx, a.AccountID)
	if err != nil {
		slog.Error("push relay: re-read telegram plan for stale-sync warning", "accountID", a.AccountID, "error", err)
		return false
	}
	return last.Equal(a.LastSchedule)
}

// pushStaleWarning sends the dry-queue warning to every device of the account.
// False: a lookup failed and nothing was sent; the next sweep tries again.
func (rl *Relay) pushStaleWarning(ctx context.Context, accountID string) bool {
	subs, err := rl.store.List(ctx, accountID)
	if err != nil {
		slog.Error("push relay: list subscriptions for stale-sync warning", "accountID", accountID, "error", err)
		return false
	}
	if len(subs) > 0 {
		keys, err := rl.store.AccountVAPIDKeysByID(ctx, accountID)
		if err != nil {
			slog.Error("push relay: load VAPID keys for stale-sync warning", "accountID", accountID, "error", err)
			return false
		}
		if keys.PublicKey == "" || keys.PrivateKey == "" {
			slog.Warn("push relay: account has no VAPID keys, skipping stale-sync warning", "accountID", accountID)
		} else {
			for _, sub := range subs {
				rl.send(ctx, sub, keys, staleSyncWarningPayload)
			}
		}
	}
	rl.sendNative(ctx, accountID, nativeKindDryQueue)
	return true
}

func (rl *Relay) markStaleWarned(ctx context.Context, accountID string, now time.Time) {
	if err := rl.store.MarkStaleSyncWarned(ctx, accountID, now); err != nil {
		slog.Error("push relay: mark stale-sync warned", "accountID", accountID, "error", err)
	}
}

// WakeInbox tells an account's devices that sealed mail arrived, by fanning the
// content-free inboxWakePayload out to its push subscriptions (bd med-5fo).
// Without it a tab learns about a Telegram command only from its own poll, and
// a backgrounded page is throttled to ~1/min or frozen outright.
//
// Blocking on purpose (the push send is a network round trip): callers that
// must answer a third party first — the Telegram webhook — detach it, see
// cmd/cloud's SetInboxWaker wiring. Every failure is logged and swallowed; a
// wake that never lands only costs the latency the poller already covers.
func (rl *Relay) WakeInbox(ctx context.Context, accountID string) {
	// SSE first, on every append: open tabs drain now whether or not the push
	// half below survives the cooldown (bd med-j0tc). Privacy-safe: a count,
	// never content.
	if rl.broker != nil {
		slog.Info("inbox: sse fanout", "accountID", accountID, "subscribers", rl.broker.Notify(accountID))
	}
	if !rl.claimWake(accountID, rl.now()) {
		// A wake already went out inside this window, and this append arrived
		// after it — the first wake's drain may already have run. Schedule one
		// trailing coalesced wake at the boundary instead of dropping this
		// event's only nudge on the floor.
		rl.scheduleTrailingWake(accountID)
		return
	}
	// Both channels inside the one claimed window, so a burst coalesces on the
	// phone shells exactly as it does for Web Push (bd med-erq1.2).
	rl.fanWebPush(ctx, accountID, inboxWakePayload, nativeKindInboxWake)
	rl.sendNative(ctx, accountID, nativeKindInboxWake)
}

// NotifyTransferClaimed tells the account's devices that a new device claimed
// an add-device slot (bd med-r1j2.9). The caller fires it once, on the claim
// transition — the store refuses a second claim of the same slot, so this is at
// most one push per slot. No cooldown: every claim is a distinct slot the owner
// must act on. Blocking like WakeInbox; failures are logged and swallowed (the
// origin's own poll still sees the claim once the page runs again).
func (rl *Relay) NotifyTransferClaimed(ctx context.Context, accountID string) {
	rl.fanWebPush(ctx, accountID, transferClaimedPayload, transferClaimedKind)
	rl.sendNative(ctx, accountID, transferClaimedKind)
}

// fanWebPush sends one content-free payload to every push subscription of the
// account; kind only labels the logs.
func (rl *Relay) fanWebPush(ctx context.Context, accountID string, payload []byte, kind string) {
	subs, err := rl.store.List(ctx, accountID)
	if err != nil {
		slog.Error("push relay: list subscriptions for wake", "kind", kind, "accountID", accountID, "error", err)
		return
	}
	if len(subs) == 0 {
		return
	}
	keys, err := rl.store.AccountVAPIDKeysByID(ctx, accountID)
	if err != nil {
		slog.Error("push relay: load VAPID keys for wake", "kind", kind, "accountID", accountID, "error", err)
		return
	}
	if keys.PublicKey == "" || keys.PrivateKey == "" {
		return
	}
	slog.Info("push relay: wake attempt", "kind", kind, "accountID", accountID, "subs", len(subs))
	var sent, failed int
	for _, sub := range subs {
		if rl.send(ctx, sub, keys, payload) {
			sent++
		} else {
			failed++
		}
	}
	slog.Info("push relay: wake result", "kind", kind, "accountID", accountID, "sent", sent, "failed", failed)
}

// sendNative fans the content-free wake `kind` out to the account's APNs/FCM
// tokens, deleting any the provider reports dead (bd med-lbjc: the privacy
// policy promises the row is gone, not parked). Tokens are bearer-like
// device ids, so logs carry only their fingerprint.
func (rl *Relay) sendNative(ctx context.Context, accountID, kind string) {
	if len(rl.native) == 0 {
		return
	}
	toks, err := rl.store.ListNativePushTokens(ctx, accountID)
	if err != nil {
		slog.Error("push relay: list native push tokens", "accountID", accountID, "error", err)
		return
	}
	var sent, failed int
	for _, t := range toks {
		s := rl.native[t.Platform]
		if s == nil {
			continue // that platform's sender is not configured
		}
		sendCtx, cancel := context.WithTimeout(ctx, relaySendTimeout)
		gone, err := s.Send(sendCtx, t.Token, kind)
		cancel()
		switch {
		case err != nil:
			failed++
			slog.Error("push relay: native send failed", "platform", t.Platform, "token_fp", endpointFingerprint(t.Token), "error", err)
		case gone:
			failed++
			// Scoped to the account that was sent to: if the device re-registered
			// the token under another account mid-send, that row is not ours to drop.
			if err := rl.store.DeleteNativePushToken(ctx, accountID, t.Platform, t.Token); err != nil {
				slog.Error("push relay: delete dead native push token", "platform", t.Platform, "token_fp", endpointFingerprint(t.Token), "error", err)
			}
		default:
			sent++
		}
	}
	if sent+failed > 0 {
		slog.Info("push relay: native wake result", "kind", kind, "accountID", accountID, "sent", sent, "failed", failed)
	}
}

// scheduleTrailingWake arranges one coalesced push wake at the cooldown
// boundary for an append that landed inside the window. At most one trailing
// wake is ever pending per account — a burst schedules once, not once per
// message — and when the timer fires it goes through WakeInbox, so it claims
// the (now lapsed) window like any other wake and re-arms normally if a newer
// append beat it there. The fired wake also re-nudges SSE subscribers, which
// is harmless (an empty drain) and heals a tab that missed the first fan-out
// mid-reconnect.
func (rl *Relay) scheduleTrailingWake(accountID string) {
	rl.wakeMu.Lock()
	if rl.trailing[accountID] {
		rl.wakeMu.Unlock()
		return
	}
	remaining := rl.wakeCooldown - rl.now().Sub(rl.lastWake[accountID])
	if remaining <= 0 {
		// The window lapsed between claimWake and here; the next append wakes
		// immediately, so there is nothing to trail.
		rl.wakeMu.Unlock()
		return
	}
	rl.trailing[accountID] = true
	after := rl.after
	rl.wakeMu.Unlock()
	slog.Info("inbox: push wake trailing scheduled", "accountID", accountID, "in_ms", remaining.Milliseconds())
	after(remaining, func() {
		rl.wakeMu.Lock()
		delete(rl.trailing, accountID)
		rl.wakeMu.Unlock()
		// Fresh background context: the webhook request that scheduled this is
		// long gone by the boundary (and the detached WakeInbox already dropped
		// it via WithoutCancel); per-sub sends still carry their own timeout.
		rl.WakeInbox(context.Background(), accountID)
	})
}

// claimWake reports whether accountID may wake now, recording the instant when
// it may. False means a wake already went out within wakeCooldown.
func (rl *Relay) claimWake(accountID string, now time.Time) bool {
	rl.wakeMu.Lock()
	defer rl.wakeMu.Unlock()
	if now.Sub(rl.lastWake[accountID]) < rl.wakeCooldown {
		return false
	}
	rl.lastWake[accountID] = now
	return true
}

// send reports whether the push service accepted the send. Callers that don't
// need the outcome (the scheduled sweeps) ignore it; WakeInbox counts it into
// its attempt/result log pair.
func (rl *Relay) send(ctx context.Context, sub cloudstore.PushSubscription, keys cloudstore.AccountVAPIDKeys, ct []byte) bool {
	sendCtx, cancel := context.WithTimeout(ctx, relaySendTimeout)
	defer cancel()

	status, err := rl.sender.Send(sendCtx, sub, keys, ct)
	if err != nil {
		// err from webpush-go is a raw *url.Error whose Error() embeds the full
		// endpoint URL — unwrap it so the fingerprint stays the only endpoint
		// reference in the log (bd med-yor.16).
		slog.Error("push relay: send failed", "endpoint_fp", endpointFingerprint(sub.Endpoint), "error", urlErrCause(err))
		return false
	}
	if status == http.StatusNotFound || status == http.StatusGone {
		if err := rl.store.Disable(ctx, sub.Endpoint); err != nil {
			slog.Error("push relay: disable subscription", "endpoint_fp", endpointFingerprint(sub.Endpoint), "error", err)
		}
	}
	return true
}
