package cloudstore

import (
	"context"
	"database/sql"
	"errors"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

// InboxEvent is one sealed inbound event awaiting a client drain. CT is an
// mt/v1/inbox sealed box (internal/cloudserver/sealedbox.go) that this process
// wrote and cannot read back — the account's inbox private key lives in the
// vault. CreatedAt is the server's own timestamp, duplicated in the clear here
// so a drain can order events without decrypting them.
type InboxEvent struct {
	ID        int64
	CreatedAt time.Time
	CT        []byte
}

// SetAccountInboxPublicKey publishes the account's X25519 inbox public key.
// Idempotent and last-write-wins: re-running key generation on a fresh device
// would strand events sealed to the previous key, so clients must only publish
// a key they persisted to the vault first.
func (r *Repo) SetAccountInboxPublicKey(ctx context.Context, accountID string, pub []byte) error {
	_, err := r.db.ExecContext(ctx,
		`UPDATE accounts SET inbox_public_key = ? WHERE id = ?`, pub, accountID)
	return err
}

// AccountInboxPublicKey returns the published key, or nil when the account has
// never unlocked a client. A nil key means inbound events cannot be sealed.
func (r *Repo) AccountInboxPublicKey(ctx context.Context, accountID string) ([]byte, error) {
	var pub []byte
	err := r.db.QueryRowContext(ctx,
		`SELECT inbox_public_key FROM accounts WHERE id = ?`, accountID).Scan(&pub)
	if err == sql.ErrNoRows {
		return nil, err
	}
	return pub, err
}

// AppendInboxEvent queues one sealed event for the account.
func (r *Repo) AppendInboxEvent(ctx context.Context, accountID string, ct []byte, now time.Time) error {
	_, err := r.db.ExecContext(ctx,
		`INSERT INTO inbox_events (account_id, created_at_unix, ct) VALUES (?, ?, ?)`,
		accountID, storedb.TimeToUnix(now), ct)
	return err
}

// ListInboxEvents returns the account's pending events oldest-first, bounded by
// limit. Ordering by id (monotonic) rather than created_at_unix keeps two events
// stamped in the same second in their arrival order.
func (r *Repo) ListInboxEvents(ctx context.Context, accountID string, limit int) ([]InboxEvent, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, created_at_unix, ct FROM inbox_events WHERE account_id = ? ORDER BY id LIMIT ?`,
		accountID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var events []InboxEvent
	for rows.Next() {
		var (
			e         InboxEvent
			createdAt int64
		)
		if err := rows.Scan(&e.ID, &createdAt, &e.CT); err != nil {
			return nil, err
		}
		e.CreatedAt = storedb.UnixToTime(createdAt)
		events = append(events, e)
	}
	return events, rows.Err()
}

// DeleteInboxEvent acks one event. Scoped to the account so one account can
// never ack another's event, and a no-op when the row is already gone —
// concurrent drainers on several devices are expected, and the first ack wins.
func (r *Repo) DeleteInboxEvent(ctx context.Context, accountID string, id int64) error {
	_, err := r.db.ExecContext(ctx,
		`DELETE FROM inbox_events WHERE account_id = ? AND id = ?`, accountID, id)
	return err
}

// InboxClaim is the answer to one ClaimInboxEvent call.
type InboxClaim string

const (
	InboxClaimMine      InboxClaim = "mine"      // the caller holds the event until now + ttl
	InboxClaimHeld      InboxClaim = "held"      // another page holds it
	InboxClaimAbandoned InboxClaim = "abandoned" // its holder began to save or to answer and went away: never run it again
	InboxClaimGone      InboxClaim = "gone"      // no such event: acked, or never this account's
)

// ClaimInboxEvent claims or renews one event for holder until now + ttl (bd
// med-w6gx.62). A holder keeps its claim until another one takes it over, also
// past the ttl; a takeover needs an expired claim that is not closed. The holder
// closes it when it is about to save something or to answer. That only succeeds
// while it still holds the event, so a page that lost it does neither.
func (r *Repo) ClaimInboxEvent(ctx context.Context, accountID string, id int64, holder string, closed bool, now time.Time, ttl time.Duration) (InboxClaim, error) {
	claim := InboxClaimHeld
	err := r.db.WithTx(ctx, func(tx storedb.TX) error {
		nowUnix := storedb.TimeToUnix(now)
		res, err := tx.ExecContext(ctx,
			`UPDATE inbox_events
			 SET claim_closed = CASE WHEN ?1 OR (claim_holder = ?2 AND claim_closed = 1) THEN 1 ELSE 0 END,
			     claim_holder = ?2, claim_until_unix = ?3
			 WHERE account_id = ?4 AND id = ?5 AND (
			     claim_holder = ?2
			     OR (NOT ?1 AND (claim_holder IS NULL OR (claim_until_unix <= ?6 AND claim_closed = 0))))`,
			closed, holder, storedb.TimeToUnix(now.Add(ttl)), accountID, id, nowUnix)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n > 0 {
			claim = InboxClaimMine
			return nil
		}
		var abandoned bool
		err = tx.QueryRowContext(ctx,
			`SELECT COALESCE(claim_until_unix <= ? AND claim_closed = 1, 0) FROM inbox_events WHERE account_id = ? AND id = ?`,
			nowUnix, accountID, id).Scan(&abandoned)
		if errors.Is(err, sql.ErrNoRows) {
			claim = InboxClaimGone
			return nil
		}
		// A page that asks to close has lost the event, whatever became of it.
		if err == nil && abandoned && !closed {
			claim = InboxClaimAbandoned
		}
		return err
	})
	return claim, err
}

// ClearInboxEvents drops every pending event for the account, returning the
// count removed. This is the recovery escape hatch (med-eas.51): a permanently
// un-appliable sealed event (its ops exceed maxOpCTLen and wedge sync forever)
// can only be cleared here — it DISCARDS those un-applied events, same as
// resetLocalSync discards un-synced local writes. Scoped to the account.
func (r *Repo) ClearInboxEvents(ctx context.Context, accountID string) (int64, error) {
	res, err := r.db.ExecContext(ctx,
		`DELETE FROM inbox_events WHERE account_id = ?`, accountID)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
