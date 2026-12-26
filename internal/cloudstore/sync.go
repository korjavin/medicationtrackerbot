package cloudstore

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"strings"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

// ErrQuotaExceeded is returned by AppendOps when appending the batch would
// push the account's total oplog+snapshot storage past its quota.
var ErrQuotaExceeded = errors.New("cloudstore: account storage quota exceeded")

// ErrSnapshotSeqAhead is returned by PutSnapshot when snapshot_seq is greater
// than the account's last assigned oplog seq — the client would be
// compacting ops the server never assigned, which can only mean a stale or
// corrupt client view.
var ErrSnapshotSeqAhead = errors.New("cloudstore: snapshot_seq is ahead of last_seq")

// ErrUpdateRequired is the writer gate (bd med-wi09.8): the account's ledger
// cut is set and a writer that did not declare ledger v2 tried to push a
// dose-ledger-tagged op or a snapshot. Nothing is written.
var ErrUpdateRequired = errors.New("cloudstore: ledger v2 writer required")

// LedgerCutTag is the record type whose first op sets the account's ledger
// cut; GatedRecordTypes are the types a pre-v2 writer may no longer push once
// the cut is set. Both match the plaintext record_type_tag prefix before ':'
// — the server never reads ciphertext.
//
// intake is NOT gated (bd med-wi09.12, HIGH-1): an old bundle's dose writes
// keep landing after the cut. Its PENDING placeholders are rev 0 and its
// TAKEN/SKIPPED rev 1, ranked legacy by the client's intake reducer
// (medintake.js mergeIntake), so they never promote or undo a v2 action; a
// TAKEN from an old device is real evidence and must not be lost to a 426.
const LedgerCutTag = "ledgercut"

var GatedRecordTypes = map[string]bool{
	"medication": true, "settings": true, "tzplan": true,
	"stock": true, "medsched": true, "tztransition": true,
}

// RecordType returns the "<type>" half of a "<type>:<recordId>" tag (the
// whole tag when it has no ':').
func RecordType(tag string) string {
	if i := strings.IndexByte(tag, ':'); i >= 0 {
		return tag[:i]
	}
	return tag
}

// LedgerCut is the account's ledger cut, or nil fields when none is set.
type LedgerCut struct {
	Seq *int64
	At  *string
}

func ledgerCutSet(ctx context.Context, tx storedb.TX, accountID string) (bool, error) {
	var seq sql.NullInt64
	err := tx.QueryRowContext(ctx, `SELECT ledger_cut_seq FROM accounts WHERE id = ?`, accountID).Scan(&seq)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	return seq.Valid, nil
}

// GetLedgerCut returns the account's ledger cut (nil fields when unset).
func (r *Repo) GetLedgerCut(ctx context.Context, accountID string) (LedgerCut, error) {
	var (
		seq sql.NullInt64
		at  sql.NullString
		out LedgerCut
	)
	err := r.db.QueryRowContext(ctx, `SELECT ledger_cut_seq, ledger_cut_at FROM accounts WHERE id = ?`, accountID).Scan(&seq, &at)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	if seq.Valid {
		out.Seq = &seq.Int64
	}
	if at.Valid {
		out.At = &at.String
	}
	return out, nil
}

// Snapshot is an account's latest compacted state: all oplog rows with
// seq <= SnapshotSeq have been folded into it and deleted.
type Snapshot struct {
	AccountID   string
	SnapshotSeq int64
	Nonce       []byte
	CT          []byte
	CreatedAt   time.Time
}

// Op is one row of an account's encrypted oplog. seq is assigned by the
// server (contiguous, per account) — record_type_tag/nonce/ct are opaque
// ciphertext the server never inspects.
type Op struct {
	AccountID          string
	Seq                int64
	DeviceCredentialID []byte
	RecordTypeTag      string
	Nonce              []byte
	CT                 []byte
	CreatedAt          time.Time
}

// OpInput is one op in a POST /api/sync/ops batch, before seq assignment.
type OpInput struct {
	DeviceCredentialID []byte
	RecordTypeTag      string
	Nonce              []byte
	CT                 []byte
}

// AppendOps assigns contiguous seq values to ops — continuing from the
// account's last_seq — and inserts them in a single transaction, so two
// concurrent batches (e.g. from two devices) can never be assigned
// overlapping seqs: SQLite's single-writer transaction serializes the
// read-then-bump of sync_state.last_seq. quotaBytes <= 0 disables the quota
// check; otherwise the batch is rejected with ErrQuotaExceeded (no partial
// write) if it would push the account's total oplog+snapshot ciphertext past
// quotaBytes.
//
// Ledger cut (bd med-wi09.8), in the same transaction: once the account's cut
// is set, a batch carrying any GatedRecordTypes op from a writer without
// ledgerV2 is rejected whole with ErrUpdateRequired; the first LedgerCutTag op
// ever appended sets the cut to its assigned seq and the server time, and
// later ones never move it.
func (r *Repo) AppendOps(ctx context.Context, accountID string, ops []OpInput, quotaBytes int64, ledgerV2 bool, now time.Time) ([]int64, error) {
	seqs := make([]int64, len(ops))
	err := r.db.WithTx(ctx, func(tx storedb.TX) error {
		if !ledgerV2 {
			gated := false
			for _, op := range ops {
				gated = gated || GatedRecordTypes[RecordType(op.RecordTypeTag)]
			}
			if gated {
				cut, err := ledgerCutSet(ctx, tx, accountID)
				if err != nil {
					return err
				}
				if cut {
					return ErrUpdateRequired
				}
			}
		}

		var lastSeq int64
		err := tx.QueryRowContext(ctx, `SELECT last_seq FROM sync_state WHERE account_id = ?`, accountID).Scan(&lastSeq)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}

		if quotaBytes > 0 {
			var used int64
			if err := tx.QueryRowContext(ctx,
				`SELECT COALESCE((SELECT SUM(LENGTH(nonce)+LENGTH(ct)) FROM oplog WHERE account_id = ?), 0)
				      + COALESCE((SELECT SUM(LENGTH(nonce)+LENGTH(ct)) FROM snapshots WHERE account_id = ?), 0)`,
				accountID, accountID).Scan(&used); err != nil {
				return err
			}
			var incoming int64
			for _, op := range ops {
				incoming += int64(len(op.Nonce) + len(op.CT))
			}
			if used+incoming > quotaBytes {
				return ErrQuotaExceeded
			}
		}

		for i, op := range ops {
			lastSeq++
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO oplog (account_id, seq, device_credential_id, record_type_tag, nonce, ct, created_at_unix) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				accountID, lastSeq, op.DeviceCredentialID, op.RecordTypeTag, op.Nonce, op.CT, storedb.TimeToUnix(now)); err != nil {
				return err
			}
			seqs[i] = lastSeq
			if RecordType(op.RecordTypeTag) == LedgerCutTag {
				res, err := tx.ExecContext(ctx,
					`UPDATE accounts SET ledger_cut_seq = ?, ledger_cut_at = ? WHERE id = ? AND ledger_cut_seq IS NULL`,
					lastSeq, now.UTC().Format(time.RFC3339), accountID)
				if err != nil {
					return err
				}
				if n, _ := res.RowsAffected(); n > 0 {
					slog.InfoContext(ctx, "sync: ledger cut set", "accountID", accountID, "seq", lastSeq)
				}
			}
		}

		_, err = tx.ExecContext(ctx,
			`INSERT INTO sync_state (account_id, last_seq, last_sync_unix) VALUES (?, ?, ?)
			 ON CONFLICT(account_id) DO UPDATE SET last_seq = excluded.last_seq, last_sync_unix = excluded.last_sync_unix`,
			accountID, lastSeq, storedb.TimeToUnix(now))
		return err
	})
	if err != nil {
		return nil, err
	}
	return seqs, nil
}

// ListOps returns oplog rows for accountID with seq > since, ordered by seq
// and capped at limit, and touches sync_state.last_sync_unix — every sync API
// call (read or write) refreshes it, so Task 7's stale-sync warning sees an
// accurate last-successful-sync timestamp even for read-only clients.
func (r *Repo) ListOps(ctx context.Context, accountID string, since int64, limit int, now time.Time) ([]Op, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT account_id, seq, device_credential_id, record_type_tag, nonce, ct, created_at_unix
		 FROM oplog WHERE account_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
		accountID, since, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var ops []Op
	for rows.Next() {
		var (
			o           Op
			createdUnix int64
		)
		if err := rows.Scan(&o.AccountID, &o.Seq, &o.DeviceCredentialID, &o.RecordTypeTag, &o.Nonce, &o.CT, &createdUnix); err != nil {
			return nil, err
		}
		o.CreatedAt = storedb.UnixToTime(createdUnix)
		ops = append(ops, o)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO sync_state (account_id, last_seq, last_sync_unix) VALUES (?, 0, ?)
		 ON CONFLICT(account_id) DO UPDATE SET last_sync_unix = excluded.last_sync_unix`,
		accountID, storedb.TimeToUnix(now)); err != nil {
		return nil, err
	}
	return ops, nil
}

// CompactionFloor returns the account's current snapshot seq — every oplog row
// with seq <= it has been compacted away — or 0 when no snapshot exists. A
// client whose sync cursor sits below the floor was compacted past (another
// device snapshotted while it was away) and must re-bootstrap from the snapshot
// instead of an incremental tail that would silently skip the folded ops.
func (r *Repo) CompactionFloor(ctx context.Context, accountID string) (int64, error) {
	var floor int64
	err := r.db.QueryRowContext(ctx,
		`SELECT COALESCE((SELECT snapshot_seq FROM snapshots WHERE account_id = ?), 0)`, accountID).Scan(&floor)
	return floor, err
}

// PutSnapshot upserts the account's compaction snapshot and deletes every
// oplog row it now supersedes (seq <= snapshotSeq), in one transaction so a
// concurrent ListOps/AppendOps never observes the snapshot without the
// matching compaction or vice versa. Rejects snapshotSeq > last_seq with
// ErrSnapshotSeqAhead — the client can only compact ops the server actually
// assigned. Once the account's ledger cut is set, a writer without ledgerV2
// gets ErrUpdateRequired and nothing changes (bd med-wi09.8).
func (r *Repo) PutSnapshot(ctx context.Context, accountID string, snapshotSeq int64, nonce, ct []byte, ledgerV2 bool, now time.Time) error {
	if err := r.putSnapshot(ctx, accountID, snapshotSeq, nonce, ct, ledgerV2, now); err != nil {
		return err
	}
	// Return the pages freed by the compaction DELETE (and any inbox/feedback
	// deletes since the last one) to the OS; the DB runs auto_vacuum=INCREMENTAL
	// (storedb.Open). Best-effort: a failure leaves free pages for next time.
	if err := r.incrementalVacuum(ctx); err != nil {
		slog.WarnContext(ctx, "incremental_vacuum after snapshot failed", "account_id", accountID, "err", err)
	}
	return nil
}

// incrementalVacuum frees the whole freelist. The pragma is a stepped
// statement (one page per step), so the rows must be drained — a bare Exec
// stops after the first step and frees almost nothing.
func (r *Repo) incrementalVacuum(ctx context.Context) error {
	rows, err := r.db.QueryContext(ctx, `PRAGMA incremental_vacuum`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
	}
	return rows.Err()
}

func (r *Repo) putSnapshot(ctx context.Context, accountID string, snapshotSeq int64, nonce, ct []byte, ledgerV2 bool, now time.Time) error {
	return r.db.WithTx(ctx, func(tx storedb.TX) error {
		if !ledgerV2 {
			cut, err := ledgerCutSet(ctx, tx, accountID)
			if err != nil {
				return err
			}
			if cut {
				return ErrUpdateRequired
			}
		}
		var lastSeq int64
		err := tx.QueryRowContext(ctx, `SELECT last_seq FROM sync_state WHERE account_id = ?`, accountID).Scan(&lastSeq)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if snapshotSeq > lastSeq {
			return ErrSnapshotSeqAhead
		}

		// The compaction floor must be monotonic. Two devices that both cross
		// the snapshot threshold near-simultaneously can upload snapshots at
		// different seqs; if a lower one overwrites a higher one, the DELETE
		// below has already dropped the oplog rows the lower snapshot doesn't
		// cover, permanently losing those records. Ignore a snapshot at or
		// below the current floor — it's already superseded.
		var existing sql.NullInt64
		if err := tx.QueryRowContext(ctx, `SELECT snapshot_seq FROM snapshots WHERE account_id = ?`, accountID).Scan(&existing); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if existing.Valid && snapshotSeq <= existing.Int64 {
			return nil
		}

		if _, err := tx.ExecContext(ctx,
			`INSERT INTO snapshots (account_id, snapshot_seq, nonce, ct, created_at_unix) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(account_id) DO UPDATE SET snapshot_seq = excluded.snapshot_seq, nonce = excluded.nonce, ct = excluded.ct, created_at_unix = excluded.created_at_unix`,
			accountID, snapshotSeq, nonce, ct, storedb.TimeToUnix(now)); err != nil {
			return err
		}

		if _, err := tx.ExecContext(ctx, `DELETE FROM oplog WHERE account_id = ? AND seq <= ?`, accountID, snapshotSeq); err != nil {
			return err
		}

		_, err = tx.ExecContext(ctx,
			`INSERT INTO sync_state (account_id, last_seq, last_sync_unix) VALUES (?, ?, ?)
			 ON CONFLICT(account_id) DO UPDATE SET last_sync_unix = excluded.last_sync_unix`,
			accountID, lastSeq, storedb.TimeToUnix(now))
		return err
	})
}

// AccountsNeedingStaleSyncWarning returns account IDs whose scheduled-push
// queue has run — or is about to run — dry: the latest UNSENT entry fires
// within dryQueueWithin of now, and the account hasn't already been warned
// within warnCooldown (the dry-queue safety net — docs/cloud-mode.md).
//
// The horizon is computed in the browser and uploaded as a replace-all batch;
// the server cannot extend it. Two things follow, both learned the hard way
// (bd med-2lx, a production account that missed 5 morning doses in silence):
//
//  1. An EMPTY queue is the loudest case, not an invisible one. The old query
//     INNER JOINed a subquery over unsent rows, so an account with zero unsent
//     rows produced no row to join against and could never be warned — the net
//     worked only in the narrow band where the queue was nearly-but-not-yet
//     dry. The MAX() is now a correlated subquery COALESCEd to 0, so "no unsent
//     rows" collapses to 0 and always trips the dryQueueWithin test.
//  2. Sync recency is the wrong signal, so it is gone. Every Telegram inbox
//     drain flushes ops through the sync API, which touches last_sync_unix
//     (AppendOps/ListOps/GetSnapshot/PutSnapshot above), so an account alive
//     enough to tap Confirm in Telegram always looks freshly synced while its
//     reminder horizon rots away to nothing.
//
// Because an empty queue now qualifies, the predicate has to exclude accounts
// that are not waiting on a horizon at all — otherwise every account ever
// created is nagged, forever. The first guard is a live (non-disabled) push
// subscription to warn THROUGH; with none there is no delivery channel anyway.
//
// The second guard is where med-ei2 splits the predicate in two. The med-2lx
// backward window — the account's most recent scheduled push, sent or not,
// fires no longer than dryQueueWithin BEHIND now — was a PROXY for 'the
// client was recently here', and it fails both ways: it nags for a few days
// after a user switches reminders off on purpose (ReplaceSchedule deletes
// the unsent rows but leaves the sent history, which looks exactly like a
// horizon that rotted), and it stays silent on a real dry queue whose last
// trace is older than the window. The exact signal is the last schedule PUT
// itself — when it happened AND whether it was empty:
//
//   - last_schedule_unix IS NULL (no schedule PUT observed since the columns
//     landed): the med-2lx window, byte-for-byte. Reminders were live within
//     the last window, so an exhausted horizon is news; NULL — never
//     scheduled anything — fails it.
//   - last_schedule_unix IS NOT NULL: the PUT decides directly. A last PUT
//     that was EMPTY is 'reminders deliberately off' — never warned,
//     however stale the stamp (switching reminders off and then abandoning
//     the app must not nag). A last PUT that carried entries with a stamp
//     older than dryQueueWithin and a dry queue is 'browser stopped
//     re-uploading', a rotted horizon — warned even outside the old window,
//     as long as the account ever scheduled anything (one that never did is
//     not waiting on a horizon at all). A fresh stamp is an active client
//     that extends its horizon on the next unlock — silent either way.
//
// For a legacy NULL account the window is what keeps this honest for a user
// who turned reminders off on purpose: nobody can tell that apart from a
// rotted horizon from outside the vault, so the warning is bounded instead —
// a few daily nags after the last reminder, then silence. An account that
// has been quiet for longer than a full window is not waiting for this push.
//
// ponytail: up to three correlated MAX() subqueries per sync_state row, and
// scheduled_pushes is indexed on (sent_at_unix, fire_at_unix), not account_id —
// so this re-scans that table per account. Fine at self-hosted scale on an
// HOURLY sweep (accounts × a few days of queue); if the sweep ever shows up in
// a profile, add an idx_scheduled_pushes_account(account_id, fire_at_unix)
// migration rather than contorting the query.
func (r *Repo) AccountsNeedingStaleSyncWarning(ctx context.Context, now time.Time, dryQueueWithin, warnCooldown time.Duration) ([]string, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT ss.account_id
		 FROM sync_state ss
		 WHERE COALESCE((SELECT MAX(fire_at_unix) FROM scheduled_pushes
		                 WHERE account_id = ss.account_id AND sent_at_unix IS NULL), 0) <= ?
		   AND (EXISTS (SELECT 1 FROM push_subscriptions WHERE account_id = ss.account_id AND disabled = 0)
		        OR EXISTS (SELECT 1 FROM native_push_tokens WHERE account_id = ss.account_id AND disabled = 0))
		   AND (ss.last_warned_unix IS NULL OR ss.last_warned_unix <= ?)
		   AND ((ss.last_schedule_unix IS NULL
		         AND (SELECT MAX(fire_at_unix) FROM scheduled_pushes WHERE account_id = ss.account_id) >= ?)
		        OR (ss.last_schedule_unix IS NOT NULL
		            AND ss.last_schedule_unix <= ?
		            AND ss.last_schedule_empty = 0
		            AND (SELECT MAX(fire_at_unix) FROM scheduled_pushes WHERE account_id = ss.account_id) IS NOT NULL))`,
		storedb.TimeToUnix(now.Add(dryQueueWithin)),
		storedb.TimeToUnix(now.Add(-warnCooldown)),
		storedb.TimeToUnix(now.Add(-dryQueueWithin)),
		storedb.TimeToUnix(now.Add(-dryQueueWithin)))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var accountIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		accountIDs = append(accountIDs, id)
	}
	return accountIDs, rows.Err()
}

// StaleTelegramAccount is an account with Telegram reminders on whose queue is
// about to run dry or has (bd med-xpso).
type StaleTelegramAccount struct {
	AccountID    string
	LastSchedule time.Time // the last schedule upload
	// LastReminder is the last reminder of that upload. Its time of day is the
	// only hint at the person's waking hours: the server knows no time zone.
	LastReminder time.Time
	LastWarned   time.Time // zero when never warned
}

// StaleTelegramAccounts returns every account that has a linked Telegram chat
// and Telegram reminders on, and that meets the dry-queue conditions of
// AccountsNeedingStaleSyncWarning's exact branch: last upload not empty and
// older than dryQueueWithin, queue dry within it. Plans uploaded at cutoff or
// before are too old, also when ForgetTelegramPlans has not run. No cooldown: the caller
// decides when to warn. Telegram is on when a reminder at the last upload's
// last scheduled time goes there, whether or not its row was cancelled since. An account whose last
// plan is unknown (no last_schedule_tg_fire_unix, or one from another upload)
// is left out.
//
// ponytail: scans scheduled_pushes per account, see the note above.
func (r *Repo) StaleTelegramAccounts(ctx context.Context, now time.Time, dryQueueWithin time.Duration, cutoff time.Time) ([]StaleTelegramAccount, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT ss.account_id, ss.last_schedule_unix, ss.last_schedule_tg_fire_unix, COALESCE(ss.last_warned_unix, 0)
		 FROM sync_state ss
		 JOIN tg_bots b ON b.account_id = ss.account_id AND b.chat_id IS NOT NULL
		 WHERE ss.last_schedule_tg_fire_unix IS NOT NULL
		   AND ss.last_schedule_tg_upload_unix = ss.last_schedule_unix
		   AND ss.last_schedule_unix <= ?
		   AND ss.last_schedule_unix > ?
		   AND ss.last_schedule_empty = 0
		   AND COALESCE((SELECT MAX(fire_at_unix) FROM scheduled_pushes
		                 WHERE account_id = ss.account_id AND sent_at_unix IS NULL), 0) <= ?
		 ORDER BY ss.account_id`,
		storedb.TimeToUnix(now.Add(-dryQueueWithin)),
		storedb.TimeToUnix(cutoff),
		storedb.TimeToUnix(now.Add(dryQueueWithin)))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []StaleTelegramAccount
	for rows.Next() {
		var (
			a                      StaleTelegramAccount
			schedule, fire, warned int64
		)
		if err := rows.Scan(&a.AccountID, &schedule, &fire, &warned); err != nil {
			return nil, err
		}
		a.LastSchedule, a.LastReminder = storedb.UnixToTime(schedule), storedb.UnixToTime(fire)
		if warned != 0 {
			a.LastWarned = storedb.UnixToTime(warned)
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// ForgetTelegramPlans clears the Telegram reminder time of every plan uploaded
// at cutoff or before: no Telegram notice is left to need it.
func (r *Repo) ForgetTelegramPlans(ctx context.Context, cutoff time.Time) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE sync_state SET last_schedule_tg_fire_unix = NULL, last_schedule_tg_upload_unix = NULL
		 WHERE last_schedule_tg_fire_unix IS NOT NULL AND last_schedule_unix <= ?`, storedb.TimeToUnix(cutoff))
	return err
}

// TelegramPlanAt is the upload time of the account's current Telegram plan, or
// the Unix epoch when it has none (any more).
func (r *Repo) TelegramPlanAt(ctx context.Context, accountID string) (time.Time, error) {
	var unix int64
	err := r.db.QueryRowContext(ctx, `SELECT COALESCE(last_schedule_tg_upload_unix, 0) FROM sync_state WHERE account_id = ?`, accountID).Scan(&unix)
	return storedb.UnixToTime(unix), err
}

// MarkStaleSyncWarned records that accountID was just sent the dry-queue
// warning push, so AccountsNeedingStaleSyncWarning skips it until warnCooldown
// elapses.
func (r *Repo) MarkStaleSyncWarned(ctx context.Context, accountID string, now time.Time) error {
	_, err := r.db.ExecContext(ctx, `UPDATE sync_state SET last_warned_unix = ? WHERE account_id = ?`, storedb.TimeToUnix(now), accountID)
	return err
}

// GetSnapshot returns the account's latest snapshot, or (nil, nil) when none
// has been uploaded yet, and touches sync_state.last_sync_unix like the other
// sync endpoints.
func (r *Repo) GetSnapshot(ctx context.Context, accountID string, now time.Time) (*Snapshot, error) {
	var (
		s           Snapshot
		createdUnix int64
	)
	s.AccountID = accountID
	err := r.db.QueryRowContext(ctx,
		`SELECT snapshot_seq, nonce, ct, created_at_unix FROM snapshots WHERE account_id = ?`, accountID).
		Scan(&s.SnapshotSeq, &s.Nonce, &s.CT, &createdUnix)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	s.CreatedAt = storedb.UnixToTime(createdUnix)

	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO sync_state (account_id, last_seq, last_sync_unix) VALUES (?, 0, ?)
		 ON CONFLICT(account_id) DO UPDATE SET last_sync_unix = excluded.last_sync_unix`,
		accountID, storedb.TimeToUnix(now)); err != nil {
		return nil, err
	}
	return &s, nil
}
