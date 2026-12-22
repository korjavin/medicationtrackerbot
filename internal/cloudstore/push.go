package cloudstore

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

// PushSubscription is one row in the push_subscriptions table — a web-push
// endpoint the blind relay (Task 5) fans out to for an account. Disabled
// rows are kept (not deleted) so a re-subscribe on the same endpoint upserts
// cleanly, mirroring internal/store/push's enabled-flag convention.
type PushSubscription struct {
	AccountID string
	Endpoint  string
	P256dh    string
	Auth      string
	CreatedAt time.Time
	Disabled  bool
}

// UpsertPushSubscription inserts a subscription, or refreshes its keys and
// re-enables it if the endpoint was previously disabled (HTTP 410).
func (r *Repo) UpsertPushSubscription(ctx context.Context, accountID, endpoint, p256dh, auth string, now time.Time) error {
	_, err := r.db.ExecContext(ctx,
		`INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth, created_at_unix, disabled) VALUES (?, ?, ?, ?, ?, 0)
		 ON CONFLICT(endpoint) DO UPDATE SET account_id = excluded.account_id, p256dh = excluded.p256dh, auth = excluded.auth, disabled = 0`,
		accountID, endpoint, p256dh, auth, storedb.TimeToUnix(now))
	return err
}

// DeletePushSubscription hard-removes a subscription, scoped to accountID so
// a session can only delete its own account's endpoints.
func (r *Repo) DeletePushSubscription(ctx context.Context, accountID, endpoint string) error {
	_, err := r.db.ExecContext(ctx, `DELETE FROM push_subscriptions WHERE account_id = ? AND endpoint = ?`, accountID, endpoint)
	return err
}

// List returns accountID's enabled push subscriptions — the account-keyed
// shape the relay sender (Task 5) fans out to, mirroring
// internal/webpush.SubscriptionStore's List/Disable pair without literally
// implementing it (that interface is keyed by the bot's int64 user id).
func (r *Repo) List(ctx context.Context, accountID string) ([]PushSubscription, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT account_id, endpoint, p256dh, auth, created_at_unix, disabled FROM push_subscriptions WHERE account_id = ? AND disabled = 0`,
		accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var subs []PushSubscription
	for rows.Next() {
		var (
			s           PushSubscription
			createdUnix int64
			disabled    int
		)
		if err := rows.Scan(&s.AccountID, &s.Endpoint, &s.P256dh, &s.Auth, &createdUnix, &disabled); err != nil {
			return nil, err
		}
		s.CreatedAt = storedb.UnixToTime(createdUnix)
		s.Disabled = disabled != 0
		subs = append(subs, s)
	}
	return subs, rows.Err()
}

// GetByEndpoint returns accountID's enabled subscription for endpoint, or nil
// if it doesn't exist, belongs to another account, or is disabled — the
// lookup the test-push handler uses to resolve "the calling device's own
// subscription" without ever touching another account's rows.
func (r *Repo) GetByEndpoint(ctx context.Context, accountID, endpoint string) (*PushSubscription, error) {
	var (
		s           PushSubscription
		createdUnix int64
		disabled    int
	)
	err := r.db.QueryRowContext(ctx,
		`SELECT account_id, endpoint, p256dh, auth, created_at_unix, disabled FROM push_subscriptions WHERE account_id = ? AND endpoint = ? AND disabled = 0`,
		accountID, endpoint).Scan(&s.AccountID, &s.Endpoint, &s.P256dh, &s.Auth, &createdUnix, &disabled)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	s.CreatedAt = storedb.UnixToTime(createdUnix)
	s.Disabled = disabled != 0
	return &s, nil
}

// Disable marks a subscription inactive (called by the relay sender on HTTP
// 410) without deleting it, so a later re-subscribe on the same endpoint
// upserts cleanly via UpsertPushSubscription.
func (r *Repo) Disable(ctx context.Context, endpoint string) error {
	_, err := r.db.ExecContext(ctx, `UPDATE push_subscriptions SET disabled = 1 WHERE endpoint = ?`, endpoint)
	return err
}

// Delivery channels for a scheduled push. DeliveryWebPush is the zero-value
// behavior (and the column default), so pre-C3b rows and older clients keep
// firing over web push only.
const (
	DeliveryWebPush  = "webpush"
	DeliveryTelegram = "telegram"
	DeliveryBoth     = "both"
)

// ValidDelivery reports whether s is a known delivery channel.
func ValidDelivery(s string) bool {
	return s == DeliveryWebPush || s == DeliveryTelegram || s == DeliveryBoth
}

// Row ownership for scheduled_pushes (med-eas.70). Client-uploaded rows are
// wiped-and-replaced by ReplaceSchedule; relay-inserted workout snooze re-fires
// (PushOriginRelayRefire) survive that wipe so a pending snooze isn't erased by
// the next client sync.
const (
	PushOriginClient      = "client"
	PushOriginRelayRefire = "relay_refire"
)

// ScheduledPush is one row in the scheduled_pushes table — a client-scheduled
// blind push (fire_at, ct) the relay sender fires without ever decrypting.
// SentAt is nil until the relay has attempted delivery.
//
// TGText is the one field the relay CAN read: for Telegram deliveries the
// client composes the message itself, at its chosen verbosity, and hands the
// relay the exact bytes to forward. CT stays opaque either way.
type ScheduledPush struct {
	ID         int64
	AccountID  string
	FireAt     time.Time
	CT         []byte
	SentAt     *time.Time
	Delivery   string
	TGText     string
	TGCallback string
	// TGMedIDs is the comma-separated list of medication record ids the client
	// named in this reminder's text ("" on non-med rows). Cleartext to the relay
	// like TGText — and strictly less than TGText already carries at 'detailed'
	// verbosity (the names) — so a Telegram Confirm tap can seal the identity of
	// the doses it confirms instead of the browser guessing them from a time band
	// (med-kbpf). CT stays opaque.
	TGMedIDs string
	// SupersedesMessageID is the prior Telegram message_id this send should delete
	// (0 = nothing to delete). A TG artifact, never vault/ct data (med-eas.79).
	SupersedesMessageID int64
	// Origin is PushOriginClient or PushOriginRelayRefire.
	Origin string
}

// ScheduledPushInput is one entry of a PUT /api/push/schedule replace-all
// batch, before insertion. An empty Delivery is stored as DeliveryWebPush.
type ScheduledPushInput struct {
	FireAt     time.Time
	CT         []byte
	Delivery   string
	TGText     string
	TGCallback string
	TGMedIDs   string
}

// ReplaceSchedule replaces accountID's unsent schedule with entries in one
// transaction (delete-then-insert), matching the client scheduler's
// replace-all semantics. Already-sent entries are left untouched so the
// relay's send history survives a client re-schedule, and so are unsent rows
// already due (med-dmd9, med-4tkg, see ReplaceScheduleChains). It also stamps the
// med-ei2 upload signal — sync_state.last_schedule_unix with now plus
// sync_state.last_schedule_empty with whether this batch was empty (1) or
// carried entries (0) — so the dry-queue predicate can tell 'reminders
// deliberately off' from 'browser stopped re-uploading'.
func (r *Repo) ReplaceSchedule(ctx context.Context, accountID string, entries []ScheduledPushInput, now time.Time) error {
	return r.ReplaceScheduleFenced(ctx, accountID, entries, nil, true, now)
}

// ScheduleFence is what a fenced PUT /api/push/schedule says it was built
// from (med-wi09.14): Generation is the dose-ledger generation (the X-Ledger
// number, 2 today) and BasedOnSeq the account seq the device had pulled with
// an empty pending queue.
type ScheduleFence struct {
	BasedOnSeq int64
	Generation int64
}

// ErrScheduleStale: the fenced PUT was built from an older acknowledged seq
// than the stored horizon under the same generation. Nothing was changed.
var ErrScheduleStale = errors.New("cloudstore: schedule built from a stale seq")

// ReplaceScheduleFenced is ReplaceSchedule with relay fencing. A nil fence
// (a legacy client) replaces as before and leaves the stored fence alone.
// Otherwise the fence is compared and stored in the same upsert that stamps
// last_schedule_unix, before anything is deleted: a different generation
// always wins and overwrites both values (the stored generation is only the
// epoch the seq compare runs in — never a reason to refuse, so a rollback
// cannot fence every device out); the same generation needs based_on_seq >=
// the stored seq (equal = renewal), else ErrScheduleStale.
//
// Writer gate (bd med-wi09.22): a writer without ledgerV2 on an account with
// a ledger cut gets ErrUpdateRequired and nothing changes. The cut is read in
// this transaction, as in AppendOps, so a cut committed concurrently cannot
// let a pre-v2 horizon replace a v2 one.
func (r *Repo) ReplaceScheduleFenced(ctx context.Context, accountID string, entries []ScheduledPushInput, fence *ScheduleFence, ledgerV2 bool, now time.Time) error {
	_, err := r.ReplaceScheduleChains(ctx, accountID, entries, fence, nil, ledgerV2, now)
	return err
}

// ScheduleChain is one item of a PUT's chains list (med-93k0): the med slot
// Callback ("s:<slotUnix>", SlotUnix parsed by the caller) has a dose still
// due, named by MedIDs, with the Telegram body Text (never empty: the caller
// substitutes its generic text).
type ScheduleChain struct {
	Callback string
	SlotUnix int64
	MedIDs   string
	Text     string
}

// ScheduleChains is the chain state a schedule PUT carries. Window is how far
// past its slot a chain may run (the relay's re-fire cap): inserts, retargets
// and keeps act inside it. DeleteWindow (shorter) bounds the deletes that act
// on "not listed", so a client clock ahead of the server's, which already drops
// a slot near the 6 h edge, cannot end a chain the relay still runs. A new
// chain is inserted only for a slot at or after InsertNotBefore (no deploy
// catch-up).
type ScheduleChains struct {
	Items           []ScheduleChain
	Window          time.Duration
	DeleteWindow    time.Duration
	InsertNotBefore time.Time
}

// ChainsResult reports what a replace did with its chains.
type ChainsResult struct {
	// Stale: chains were given and the fence passed, but the PUT was built
	// before the account's latest seq, so they were not applied.
	Stale bool
	// DeleteMessageIDs are the live Telegram messages of the chains this
	// replace ended, read before the delete; the caller deletes them after
	// the commit, best effort.
	DeleteMessageIDs []int64
}

// ReplaceScheduleChains is ReplaceScheduleFenced that also sets the account's
// med re-fire chains from chains (med-93k0). nil chains (an older client) does
// no chain work. Chains apply only on a fenced replace whose based_on_seq has
// reached sync_state.last_seq (the upload saw everything the server holds);
// otherwise the horizon is still replaced and, for a passed fence, the result
// says Stale. Applying, in this transaction after the kept-row step:
//   - an unsent, already due client row of an s: stem inside the window is
//     narrowed to its listed ids and text, or deleted when its stem is not
//     listed (the late-cancel guard med-dmd9 left open);
//   - each listed stem inside the window gets EnsureRelayRefire semantics,
//     but inserts only for a slot at or after InsertNotBefore;
//   - each pending relay_refire row of an s: stem inside the window that is
//     not listed and not planned by this batch is deleted, its live message
//     id returned for the caller to delete.
//
// The two deletes act only inside the shorter DeleteWindow. Rows of a slot
// past the window are never touched: a Telegram Snooze late in the window
// arms a re-fire past it, and it must fire.
//
// For an account with no Telegram bot the entries' and chains' text and med
// ids are stored empty (tgPlaintext); everything else is the same.
func (r *Repo) ReplaceScheduleChains(ctx context.Context, accountID string, entries []ScheduledPushInput, fence *ScheduleFence, chains *ScheduleChains, ledgerV2 bool, now time.Time) (ChainsResult, error) {
	var res ChainsResult
	err := r.db.WithTx(ctx, func(tx storedb.TX) error {
		res = ChainsResult{}
		if !ledgerV2 {
			cut, err := ledgerCutSet(ctx, tx, accountID)
			if err != nil {
				return err
			}
			if cut {
				return ErrUpdateRequired
			}
		}
		// Stamp the upload itself (med-ei2): every replace-all PUT records when
		// the client last pushed a schedule and whether the batch was empty,
		// so the dry-queue predicate can tell 'reminders deliberately off'
		// (last PUT empty, however stale) from 'browser stopped re-uploading'
		// (last PUT carried entries, stamp gone stale, queue dry). Same lazy
		// upsert shape as the last_sync_unix touches in sync.go.
		empty := 0
		if len(entries) == 0 {
			empty = 1
		}
		if fence == nil {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO sync_state (account_id, last_seq, last_schedule_unix, last_schedule_empty) VALUES (?, 0, ?, ?)
				 ON CONFLICT(account_id) DO UPDATE SET last_schedule_unix = excluded.last_schedule_unix,
				 last_schedule_empty = excluded.last_schedule_empty`,
				accountID, storedb.TimeToUnix(now), empty); err != nil {
				return err
			}
		} else {
			// The stored seq is capped at the account's last_seq (a new row has
			// last_seq 0, so it stores 0): after a DB restore a device whose
			// cursor is ahead of the server cannot pin the fence above what any
			// freshly pulled device can reach. The body's raw seq is compared
			// against that capped value, so the ahead device is accepted and a
			// fresh one ties (breakage F3, Archie 5808).
			res, err := tx.ExecContext(ctx,
				`INSERT INTO sync_state (account_id, last_seq, last_schedule_unix, last_schedule_empty, schedule_seq, schedule_generation) VALUES (?, 0, ?, ?, 0, ?)
				 ON CONFLICT(account_id) DO UPDATE SET last_schedule_unix = excluded.last_schedule_unix,
				 last_schedule_empty = excluded.last_schedule_empty,
				 schedule_seq = MIN(?, sync_state.last_seq), schedule_generation = excluded.schedule_generation
				 WHERE excluded.schedule_generation != sync_state.schedule_generation
				    OR ? >= sync_state.schedule_seq`,
				accountID, storedb.TimeToUnix(now), empty, fence.Generation, fence.BasedOnSeq, fence.BasedOnSeq)
			if err != nil {
				return err
			}
			if n, err := res.RowsAffected(); err != nil {
				return err
			} else if n == 0 {
				return ErrScheduleStale
			}
		}
		// Only wipe the account's own client rows: relay-inserted workout snooze
		// re-fires (origin = 'relay_refire') must survive a client re-upload so a
		// pending snooze isn't erased by the next sync.
		//
		// A client row already due is kept, with a stem (med-dmd9) or without
		// (med-4tkg: every "Push only" row): the client leaves a due reminder out
		// of its horizon, so a PUT landing between its time and the relay's next
		// tick would otherwise lose it, and a dose's Telegram re-fire chain with
		// it. The next tick sends it. An in-app take cancels a row with a stem
		// through CancelRefire; one without a stem has no cancel path, so a
		// reminder answered in those seconds still goes out once (accepted cost).
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM scheduled_pushes WHERE account_id = ? AND sent_at_unix IS NULL AND origin = ? AND fire_at_unix > ?`,
			accountID, PushOriginClient, storedb.TimeToUnix(now)); err != nil {
			return err
		}
		// A batch that plans a kept row's instant again (a client clock behind the
		// server's) is the whole truth for that instant: everything kept there
		// goes, so each reminder sends once, also when the delivery switched in
		// between and only one of the two rows has a stem. Match the instant,
		// never the stem: a slot holds several rows by design (a snoozed dose
		// fires at its own snooze end under the slot's stem). All deletes run
		// before any insert, so the batch never deletes its own rows. Only an
		// entry already due can match a kept row; later ones are skipped.
		for _, e := range entries {
			if e.FireAt.After(now) {
				continue
			}
			if _, err := tx.ExecContext(ctx,
				`DELETE FROM scheduled_pushes WHERE account_id = ? AND sent_at_unix IS NULL AND origin = ? AND fire_at_unix = ?`,
				accountID, PushOriginClient, storedb.TimeToUnix(e.FireAt)); err != nil {
				return err
			}
		}
		// Copies, so tgPlaintext never empties the caller's own values.
		entries := slices.Clone(entries)
		var plain []*string
		for i := range entries {
			plain = append(plain, &entries[i].TGText, &entries[i].TGMedIDs)
		}
		if chains != nil {
			c := *chains
			c.Items = slices.Clone(c.Items)
			for i := range c.Items {
				plain = append(plain, &c.Items[i].Text, &c.Items[i].MedIDs)
			}
			chains = &c
		}
		if err := tgPlaintext(ctx, tx, accountID, plain...); err != nil {
			return err
		}
		if chains != nil && fence != nil {
			var lastSeq int64
			if err := tx.QueryRowContext(ctx, `SELECT last_seq FROM sync_state WHERE account_id = ?`, accountID).Scan(&lastSeq); err != nil {
				return err
			}
			if fence.BasedOnSeq < lastSeq {
				res.Stale = true
			} else {
				ids, err := applyChains(ctx, tx, accountID, entries, chains, now)
				if err != nil {
					return err
				}
				res.DeleteMessageIDs = ids
			}
		}
		refires, err := workoutRefires(ctx, tx, accountID, entries)
		if err != nil {
			return err
		}
		for _, e := range entries {
			delivery := e.Delivery
			if delivery == "" {
				delivery = DeliveryWebPush
			}
			// A Telegram workout Snooze armed a relay re-fire, and the vault then
			// plans the same snooze end (med-iiqb): Telegram gets the re-fire
			// only, also when it was sent moments ago; Web Push has just this row.
			if delivery != DeliveryWebPush && refires[stemAt{e.TGCallback, storedb.TimeToUnix(e.FireAt)}] {
				if delivery == DeliveryTelegram {
					continue
				}
				delivery, e.TGText = DeliveryWebPush, ""
			}
			// ct is NOT NULL, and a telegram-only entry has no ciphertext: a nil
			// []byte binds as NULL, an empty one as a zero-length blob.
			ct := e.CT
			if ct == nil {
				ct = []byte{}
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_text, tg_callback, tg_med_ids) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				accountID, storedb.TimeToUnix(e.FireAt), ct, delivery, e.TGText, e.TGCallback, e.TGMedIDs); err != nil {
				return err
			}
		}
		return nil
	})
	return res, err
}

// medSlotPrefix is tgclient.CallbackSlotPrefix (cloudstore does not import
// tgclient): the med dose stem "s:<slotUnix>".
const medSlotPrefix = "s:"

// workoutPrefix is the workout stem's, "w:<groupId>:<YYYYMMDD>" (tgclient).
const workoutPrefix = "w:"

// stemAt is one reminder: its callback stem and its fire second.
type stemAt struct {
	stem     string
	fireUnix int64
}

// workoutRefires returns the account's relay re-fires, pending or sent, that an
// upload's workout entries can match (med-iiqb). One query for the whole batch:
// scheduled_pushes keeps its sent rows, so a lookup per entry would hold the
// write transaction for seconds. A row is never sent before its fire time, so
// the earliest entry bounds the sent ones and both halves use
// idx_scheduled_pushes_due.
func workoutRefires(ctx context.Context, tx storedb.TX, accountID string, entries []ScheduledPushInput) (map[stemAt]bool, error) {
	var earliest int64
	found := false
	for _, e := range entries {
		if !strings.HasPrefix(e.TGCallback, workoutPrefix) {
			continue
		}
		if at := storedb.TimeToUnix(e.FireAt); !found || at < earliest {
			earliest, found = at, true
		}
	}
	if !found {
		return nil, nil
	}
	rows, err := tx.QueryContext(ctx, workoutRefiresQuery, earliest, accountID, PushOriginRelayRefire)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[stemAt]bool{}
	for rows.Next() {
		var k stemAt
		if err := rows.Scan(&k.stem, &k.fireUnix); err != nil {
			return nil, err
		}
		out[k] = true
	}
	return out, rows.Err()
}

const workoutRefiresQuery = `SELECT tg_callback, fire_at_unix FROM scheduled_pushes
	WHERE (sent_at_unix IS NULL OR sent_at_unix >= ?) AND account_id = ? AND origin = ? AND tg_callback LIKE 'w:%'`

// inChainWindow reports whether stem is a med slot stem whose slot is at most
// window in the past (a future slot counts as inside).
func inChainWindow(stem string, window time.Duration, now time.Time) bool {
	rest, ok := strings.CutPrefix(stem, medSlotPrefix)
	if !ok {
		return false
	}
	slotUnix, err := strconv.ParseInt(rest, 10, 64)
	return err == nil && now.Sub(time.Unix(slotUnix, 0)) <= window
}

// applyChains is ReplaceScheduleChains' chain step; see there. It runs after
// the kept-row deletes and before the batch inserts, so it never touches the
// batch's own rows.
func applyChains(ctx context.Context, tx storedb.TX, accountID string, entries []ScheduledPushInput, chains *ScheduleChains, now time.Time) ([]int64, error) {
	listed := make(map[string]ScheduleChain, len(chains.Items))
	for _, c := range chains.Items {
		listed[c.Callback] = c
	}
	planned := make(map[string]bool, len(entries))
	for _, e := range entries {
		planned[e.TGCallback] = true
	}
	nowUnix := storedb.TimeToUnix(now)

	// Due client rows (med-dmd9 keeps them until the relay sends them): the
	// listed ones carry the vault's current ids and text, the rest are no
	// longer due.
	stems, err := queryStems(ctx, tx,
		`SELECT DISTINCT tg_callback FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND sent_at_unix IS NULL AND fire_at_unix <= ? AND tg_callback LIKE 's:%'`,
		accountID, PushOriginClient, nowUnix)
	if err != nil {
		return nil, err
	}
	for _, stem := range stems {
		c, ok := listed[stem]
		if ok && inChainWindow(stem, chains.Window, now) {
			_, err = tx.ExecContext(ctx,
				`UPDATE scheduled_pushes SET tg_text = ?, tg_med_ids = ? WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL AND fire_at_unix <= ?`,
				c.Text, c.MedIDs, accountID, PushOriginClient, stem, nowUnix)
		} else if !ok && inChainWindow(stem, chains.DeleteWindow, now) {
			_, err = tx.ExecContext(ctx,
				`DELETE FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL AND fire_at_unix <= ?`,
				accountID, PushOriginClient, stem, nowUnix)
		}
		if err != nil {
			return nil, err
		}
	}

	// Running chains no longer listed end, with their live message.
	stems, err = queryStems(ctx, tx,
		`SELECT DISTINCT tg_callback FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND sent_at_unix IS NULL AND tg_callback LIKE 's:%'`,
		accountID, PushOriginRelayRefire)
	if err != nil {
		return nil, err
	}
	var deleteIDs []int64
	for _, stem := range stems {
		if _, ok := listed[stem]; ok || planned[stem] || !inChainWindow(stem, chains.DeleteWindow, now) {
			continue
		}
		msgID, err := liveMessageID(ctx, tx, accountID, stem)
		if err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
			accountID, PushOriginRelayRefire, stem); err != nil {
			return nil, err
		}
		if msgID != 0 {
			deleteIDs = append(deleteIDs, msgID)
		}
	}

	// Listed chains run: a pending re-fire keeps its fire time, a missing one
	// starts an hour out (EnsureRelayRefire), only for a slot past the cutoff.
	for _, c := range chains.Items {
		if !inChainWindow(c.Callback, chains.Window, now) {
			continue
		}
		res, err := tx.ExecContext(ctx,
			`UPDATE scheduled_pushes SET tg_text = ?, tg_med_ids = ? WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
			c.Text, c.MedIDs, accountID, PushOriginRelayRefire, c.Callback)
		if err != nil {
			return nil, err
		}
		if n, err := res.RowsAffected(); err != nil {
			return nil, err
		} else if n > 0 || time.Unix(c.SlotUnix, 0).Before(chains.InsertNotBefore) {
			continue
		}
		// The new chain supersedes the slot's live message, so its first send
		// leaves one live reminder (as a relay re-fire does).
		live, err := liveMessageID(ctx, tx, accountID, c.Callback)
		if err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_text, tg_callback, tg_med_ids, origin, supersedes_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			accountID, storedb.TimeToUnix(now.Add(time.Hour)), []byte{}, DeliveryTelegram, c.Text, c.Callback, c.MedIDs, PushOriginRelayRefire, live); err != nil {
			return nil, err
		}
	}
	return deleteIDs, nil
}

// liveMessageID is LastReminderMessageID inside a transaction.
func liveMessageID(ctx context.Context, tx storedb.TX, accountID, stem string) (int64, error) {
	var id int64
	err := tx.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(CASE WHEN sent_at_unix IS NULL THEN supersedes_message_id ELSE tg_message_id END), 0)
		 FROM scheduled_pushes WHERE account_id = ? AND tg_callback = ?`,
		accountID, stem).Scan(&id)
	return id, err
}

func queryStems(ctx context.Context, tx storedb.TX, query string, args ...any) ([]string, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// DueScheduledPushes returns unsent entries across every account whose
// fire_at has passed — the relay sender's per-tick query.
func (r *Repo) DueScheduledPushes(ctx context.Context, now time.Time) ([]ScheduledPush, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, account_id, fire_at_unix, ct, delivery, tg_text, tg_callback, tg_med_ids, supersedes_message_id, origin FROM scheduled_pushes WHERE sent_at_unix IS NULL AND fire_at_unix <= ? ORDER BY fire_at_unix`,
		storedb.TimeToUnix(now))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var due []ScheduledPush
	for rows.Next() {
		var (
			p        ScheduledPush
			fireUnix int64
		)
		if err := rows.Scan(&p.ID, &p.AccountID, &fireUnix, &p.CT, &p.Delivery, &p.TGText, &p.TGCallback, &p.TGMedIDs, &p.SupersedesMessageID, &p.Origin); err != nil {
			return nil, err
		}
		p.FireAt = storedb.UnixToTime(fireUnix)
		due = append(due, p)
	}
	return due, rows.Err()
}

// MarkPushSent marks a scheduled push as sent so later ticks skip it, and clears
// the CONTENT in the same UPDATE so fired Telegram plaintext (med name + dose in
// tg_text) and the NK ciphertext don't accumulate at rest (bd med-yor.13).
//
// tg_callback and tg_med_ids deliberately SURVIVE the send: they are the tap's
// addressing, not its content — the callback is the slot instant already stored
// in fire_at_unix, and the med ids are opaque numbers. A Confirm tapped on
// yesterday evening's message this morning is answered from this sent row
// (MedIDsForCallback), long after the re-fire chain ended; without them that tap
// would resolve to nothing (med-kbpf). ScrubSentPushIdentity drops them once
// they are too old to be tapped. ct/tg_text are NOT NULL, so they clear to empty
// rather than SQL NULL.
//
// tgMessageID is the message_id this row's Telegram send produced (0 = web-push
// only, or the send failed). It is recorded for the same window and the same
// reason as the addressing: an in-app confirm/complete must be able to DELETE the
// message that is still live in the chat, and for w:/bp:/wt: stems no re-fire row
// ever carries that id as supersedes_message_id (med-r3dm).
func (r *Repo) MarkPushSent(ctx context.Context, id int64, sentAt time.Time, tgMessageID int64) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE scheduled_pushes SET sent_at_unix = ?, ct = X'', tg_text = '', tg_message_id = ? WHERE id = ?`,
		storedb.TimeToUnix(sentAt), tgMessageID, id)
	return err
}

// LastReminderMessageID returns the newest Telegram message_id still on file for
// (accountID, tgCallback) — the one live reminder message for that stem — or 0
// when nothing is on file. It reads a PENDING re-fire's supersedes_message_id
// (the message that re-fire would have deleted when it fired) and a SENT row's
// own tg_message_id, and takes the max of both.
//
// Sent rows keep their addressing for sentIdentityRetention (MarkPushSent leaves
// tg_callback alone), so this still resolves after the re-fire chain has ended.
// The max is sound for the same reason RescheduleRelayRefire's max-preserve is:
// message ids are monotonic per chat, and ClearRelayRefires runs on every relink
// — dropping pending re-fires AND zeroing sent rows' tg_message_id — so every id
// compared here comes from the currently-linked chat's id-space.
func (r *Repo) LastReminderMessageID(ctx context.Context, accountID, tgCallback string) (int64, error) {
	var id int64
	err := r.db.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(CASE WHEN sent_at_unix IS NULL THEN supersedes_message_id ELSE tg_message_id END), 0)
		 FROM scheduled_pushes WHERE account_id = ? AND tg_callback = ?`,
		accountID, tgCallback).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return id, err
}

// ForgetSentMessage zeroes tg_message_id on the sent row(s) that delivered
// messageID for (accountID, tgCallback). A Confirm tap rewrites that message
// into the static receipt and drops its buttons, so it is no longer a live
// reminder: LastReminderMessageID must not hand it out for deletion (med-ru2e).
func (r *Repo) ForgetSentMessage(ctx context.Context, accountID, tgCallback string, messageID int64) error {
	if messageID == 0 {
		return nil
	}
	_, err := r.db.ExecContext(ctx,
		`UPDATE scheduled_pushes SET tg_message_id = 0 WHERE account_id = ? AND tg_callback = ? AND tg_message_id = ? AND sent_at_unix IS NOT NULL`,
		accountID, tgCallback, messageID)
	return err
}

// ScrubSentPushIdentity drops the tap addressing (tg_callback/tg_med_ids) and the
// sent message id (tg_message_id) from rows sent before `before` — the hourly
// sweep's retention pass for what MarkPushSent leaves behind. The retention window
// is also Telegram's 48h bot-delete limit, so a message id is dropped exactly when
// it stops being deletable (med-r3dm). Returns rows affected.
func (r *Repo) ScrubSentPushIdentity(ctx context.Context, before time.Time) (int64, error) {
	res, err := r.db.ExecContext(ctx,
		`UPDATE scheduled_pushes SET tg_callback = '', tg_med_ids = '', tg_message_id = 0 WHERE sent_at_unix IS NOT NULL AND sent_at_unix < ?`,
		storedb.TimeToUnix(before))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// InsertRelayRefire schedules one relay-owned Telegram re-fire (med-eas.70): a
// workout snooze tap re-delivers the reminder ~1h/2h later even if the PWA never
// reopens. It copies ONLY already-cleartext fields the relay could see when it
// handled the tap (tg_text/tg_callback at a new fire_at) — ct is empty and the
// relay never reads or produces it, preserving the zero-knowledge invariant.
func (r *Repo) InsertRelayRefire(ctx context.Context, accountID string, fireAt time.Time, tgText, tgCallback string) error {
	return r.db.WithTx(ctx, func(tx storedb.TX) error {
		if err := tgPlaintext(ctx, tx, accountID, &tgText); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx,
			`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_text, tg_callback, origin) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			accountID, storedb.TimeToUnix(fireAt), []byte{}, DeliveryTelegram, tgText, tgCallback, PushOriginRelayRefire)
		return err
	})
}

// RescheduleRelayRefire atomically supersedes any pending relay re-fire for
// (accountID, tgCallback) with a fresh one: the cancel + insert run in a single
// transaction so two concurrent workout snooze taps for the same session can't
// both delete-then-insert and leave duplicate pending re-fire rows (med-eas.70).
// Copies only already-cleartext fields (empty ct), preserving zero-knowledge.
// supersedesMessageID is the prior TG message_id this re-fire should delete when it
// sends (0 = none) — a TG artifact, not vault data (med-eas.79). tgMedIDs carries
// the med identity of the reminder down the chain ("" for non-med re-fires), so a
// tap on the LAST re-fire still knows which doses it confirms (med-kbpf).
//
// The supersedes id never regresses: a delayed snooze tap from an older message
// (its callback processed after the relay already queued a newer re-fire) must
// not overwrite a higher pending supersedes id with a lower one, which would
// delete an already-gone message and leave the newer reminder live (violating
// one-live-reminder-per-chain). TG message ids are monotonic per chat, so we
// keep max(existing pending, new) inside the transaction. This compare is only
// sound because pending re-fires never outlive their chat: ClearRelayRefires
// wipes them on every bot relink / new /start, so both ids here always come from
// the same chat's id-space (med-eas.79).
func (r *Repo) RescheduleRelayRefire(ctx context.Context, accountID string, fireAt time.Time, tgText, tgCallback, tgMedIDs string, supersedesMessageID int64) error {
	return r.db.WithTx(ctx, func(tx storedb.TX) error {
		if err := tgPlaintext(ctx, tx, accountID, &tgText, &tgMedIDs); err != nil {
			return err
		}
		var pending sql.NullInt64
		if err := tx.QueryRowContext(ctx,
			`SELECT MAX(supersedes_message_id) FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
			accountID, PushOriginRelayRefire, tgCallback).Scan(&pending); err != nil {
			return err
		}
		if pending.Valid && pending.Int64 > supersedesMessageID {
			supersedesMessageID = pending.Int64
		}
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
			accountID, PushOriginRelayRefire, tgCallback); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx,
			`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_text, tg_callback, tg_med_ids, origin, supersedes_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			accountID, storedb.TimeToUnix(fireAt), []byte{}, DeliveryTelegram, tgText, tgCallback, tgMedIDs, PushOriginRelayRefire, supersedesMessageID)
		return err
	})
}

// MedIDsForMessage returns the medication ids of the SENT row that delivered
// Telegram message messageID under tgCallback — the exact reminder tapped. A
// slot can hold several rows with different ids at once (a snooze-end reminder
// beside a narrowed re-fire, med-4j49), so the message pins the identity; ""
// (no error) when no sent row matches and the caller falls back to
// MedIDsForCallback.
func (r *Repo) MedIDsForMessage(ctx context.Context, accountID, tgCallback string, messageID int64) (string, error) {
	var ids string
	err := r.db.QueryRowContext(ctx,
		`SELECT tg_med_ids FROM scheduled_pushes WHERE account_id = ? AND tg_callback = ? AND tg_message_id = ? AND sent_at_unix IS NOT NULL AND tg_med_ids <> '' ORDER BY id DESC LIMIT 1`,
		accountID, tgCallback, messageID).Scan(&ids)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return ids, err
}

// RetargetRelayRefire narrows the pending relay re-fire for (accountID,
// tgCallback) to tgMedIDs and tgText, keeping its fire time and supersedes id —
// an in-app snooze of some of a slot's doses keeps nagging the rest on schedule
// (med-4j49). Reports whether a pending row existed.
func (r *Repo) RetargetRelayRefire(ctx context.Context, accountID, tgCallback, tgText, tgMedIDs string) (bool, error) {
	found := false
	err := r.db.WithTx(ctx, func(tx storedb.TX) error {
		if err := tgPlaintext(ctx, tx, accountID, &tgText, &tgMedIDs); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx,
			`UPDATE scheduled_pushes SET tg_text = ?, tg_med_ids = ? WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
			tgText, tgMedIDs, accountID, PushOriginRelayRefire, tgCallback)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		found = n > 0
		return err
	})
	return found, err
}

// EnsureRelayRefire is RetargetRelayRefire that, when no pending re-fire exists,
// inserts one at fireAt (an undo of a taken dose, med-inf4.14). One transaction,
// so a row the relay or a Telegram tap arms concurrently is retargeted at its own
// fire time, never replaced. Reports whether it inserted.
func (r *Repo) EnsureRelayRefire(ctx context.Context, accountID, tgCallback, tgText, tgMedIDs string, fireAt time.Time) (bool, error) {
	inserted := false
	err := r.db.WithTx(ctx, func(tx storedb.TX) error {
		if err := tgPlaintext(ctx, tx, accountID, &tgText, &tgMedIDs); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx,
			`UPDATE scheduled_pushes SET tg_text = ?, tg_med_ids = ? WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
			tgText, tgMedIDs, accountID, PushOriginRelayRefire, tgCallback)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n > 0 {
			return err
		}
		_, err = tx.ExecContext(ctx,
			`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, tg_text, tg_callback, tg_med_ids, origin, supersedes_message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
			accountID, storedb.TimeToUnix(fireAt), []byte{}, DeliveryTelegram, tgText, tgCallback, tgMedIDs, PushOriginRelayRefire)
		inserted = err == nil
		return err
	})
	return inserted, err
}

// CancelClientPushes drops accountID's unsent client rows for tgCallback that
// fire at or before upTo — the app saying nothing in that slot is due, so a due
// row the schedule replace kept must not send (med-dmd9). The caller's bound
// (cloudserver clientRowBound) is now, or the slot instant when the slot is
// near: the slot's own row goes even while still future (a take just before
// the slot), but a later snooze-end row, which a PUT racing ahead of this
// cancel may have just uploaded, survives. Separate
// from CancelRelayRefire on purpose: a Telegram tap on one message must not
// delete another dose's just-due snooze-end row in the same slot.
func (r *Repo) CancelClientPushes(ctx context.Context, accountID, tgCallback string, upTo time.Time) error {
	_, err := r.db.ExecContext(ctx,
		`DELETE FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL AND fire_at_unix <= ?`,
		accountID, PushOriginClient, tgCallback, storedb.TimeToUnix(upTo))
	return err
}

// RetargetDueClientPush narrows accountID's unsent client rows for tgCallback
// that fire at or before upTo to tgMedIDs and tgText, as RetargetRelayRefire
// does for the relay row: a partial take must not send the taken dose's name
// from a row the schedule replace kept (med-dmd9). The caller passes the same
// bound as CancelClientPushes, so later rows (another dose's snooze end) are
// left alone. ct cannot be narrowed.
func (r *Repo) RetargetDueClientPush(ctx context.Context, accountID, tgCallback, tgText, tgMedIDs string, upTo time.Time) error {
	return r.db.WithTx(ctx, func(tx storedb.TX) error {
		if err := tgPlaintext(ctx, tx, accountID, &tgText, &tgMedIDs); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx,
			`UPDATE scheduled_pushes SET tg_text = ?, tg_med_ids = ? WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL AND fire_at_unix <= ?`,
			tgText, tgMedIDs, accountID, PushOriginClient, tgCallback, storedb.TimeToUnix(upTo))
		return err
	})
}

// MedIDsForCallback returns the comma-separated medication ids stored on the most
// recent row for (accountID, tgCallback) — the reminder the user is tapping. That
// is the pending re-fire the relay armed after the send while the chain is alive,
// and the sent row itself once it has ended: MarkPushSent keeps the addressing,
// and ScrubSentPushIdentity only drops it past the retention window. Empty string
// (no error) when nothing is on file (med-kbpf).
func (r *Repo) MedIDsForCallback(ctx context.Context, accountID, tgCallback string) (string, error) {
	var ids string
	err := r.db.QueryRowContext(ctx,
		`SELECT tg_med_ids FROM scheduled_pushes WHERE account_id = ? AND tg_callback = ? AND tg_med_ids <> '' ORDER BY id DESC LIMIT 1`,
		accountID, tgCallback).Scan(&ids)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return ids, err
}

// ClearRelayRefires drops ALL pending (unsent) relay re-fires for accountID.
// Called when the account's chat linkage changes (bot relink / new /start): a
// pending re-fire's supersedes_message_id and tg_text belong to the OLD chat's
// message id-space, which is meaningless in a new chat. Clearing them keeps the
// max-preserve compare in RescheduleRelayRefire strictly same-chat (Telegram
// message ids are only monotonic per chat), so a stale high id can never win the
// max() against a fresh low id and make the delete target the wrong message
// (med-eas.79).
//
// It also zeroes tg_message_id on the account's SENT rows, which outlive the
// relink for sentIdentityRetention and would otherwise feed exactly the same
// cross-chat id into LastReminderMessageID — an in-app cancel would then hand
// DeleteReminder an old chat's message id and delete whatever the NEW chat
// happens to have at that number (med-r3dm). Same invariant, second column.
func (r *Repo) ClearRelayRefires(ctx context.Context, accountID string) error {
	return clearRelayRefires(ctx, r.db, accountID)
}

func clearRelayRefires(ctx context.Context, tx storedb.TX, accountID string) error {
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND sent_at_unix IS NULL`,
		accountID, PushOriginRelayRefire); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx,
		`UPDATE scheduled_pushes SET tg_message_id = 0 WHERE account_id = ? AND sent_at_unix IS NOT NULL AND tg_message_id <> 0`,
		accountID)
	return err
}

// CancelRelayRefire drops any pending (unsent) relay re-fire for accountID whose
// callback stem matches tgCallback — used when a workout skip tap should stop a
// scheduled snooze re-fire. Returns rows affected.
func (r *Repo) CancelRelayRefire(ctx context.Context, accountID, tgCallback string) (int64, error) {
	res, err := r.db.ExecContext(ctx,
		`DELETE FROM scheduled_pushes WHERE account_id = ? AND origin = ? AND tg_callback = ? AND sent_at_unix IS NULL`,
		accountID, PushOriginRelayRefire, tgCallback)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// PushIsPending reports whether the scheduled push id still exists unsent. The
// relay Tick iterates a snapshot, and a send earlier in the same tick can delete
// a later snapshot row (RescheduleRelayRefire), so it re-checks before sending.
func (r *Repo) PushIsPending(ctx context.Context, id int64) (bool, error) {
	var n int
	err := r.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM scheduled_pushes WHERE id = ? AND sent_at_unix IS NULL`, id).Scan(&n)
	return n > 0, err
}
