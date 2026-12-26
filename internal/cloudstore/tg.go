package cloudstore

import (
	"context"
	"database/sql"
	"errors"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

// ErrPendingInvalid is returned by ConsumePendingByUsername when no pending
// provisioning row matches the suggested username (unknown, already consumed,
// or expired). The manager webhook maps this to "drop the update" — an edited
// username or a replayed managed_bot update lands here.
var ErrPendingInvalid = errors.New("cloudstore: no matching pending telegram provisioning")

// ErrChatLinkedElsewhere is returned by LinkChat when the bot is already linked
// to a different chat; the link is left as it was.
var ErrChatLinkedElsewhere = errors.New("cloudstore: bot is already linked to another chat")

// TGBot is one account's linked Telegram bot. TokenCT/TokenNonce hold the bot
// token sealed at rest (AES-GCM under an HKDF-derived key — see
// internal/cloudserver); the plaintext never lives in a column. ChatID/LinkedAt
// stay nil until the user opens the bot and taps /start.
type TGBot struct {
	AccountID     string
	BotID         int64
	BotUsername   string
	TokenCT       []byte
	TokenNonce    []byte
	Kind          string // "managed" | "byo"
	ChatID        *int64
	WebhookSecret string
	CreatedAt     time.Time
	LinkedAt      *time.Time
	// ProxyMigratedAt is nil until the bot's webhook + session live on the local
	// Bot API proxy. See migration 016 + MarkProxyMigrated.
	ProxyMigratedAt *time.Time
}

// CreatePending inserts a short-lived managed-bot provisioning row keyed by the
// suggested username (whose random suffix is the pairing key). It first sweeps
// expired rows (TTL 1h) so abandoned/repeated provisions don't accumulate — the
// opportunistic cleanup the schema comment promises, no background job needed.
func (r *Repo) CreatePending(ctx context.Context, suggestedUsername, accountID string, createdAt, expiresAt time.Time) error {
	if _, err := r.db.ExecContext(ctx,
		`DELETE FROM tg_pending WHERE expires_at_unix <= ?`, storedb.TimeToUnix(createdAt)); err != nil {
		return err
	}
	_, err := r.db.ExecContext(ctx,
		`INSERT INTO tg_pending (suggested_username, account_id, created_at_unix, expires_at_unix) VALUES (?, ?, ?, ?)`,
		suggestedUsername, accountID, storedb.TimeToUnix(createdAt), storedb.TimeToUnix(expiresAt))
	return err
}

// ConsumePendingByUsername atomically matches and deletes the pending row for
// suggestedUsername, returning the account that started the flow. Single use:
// enforced by DELETE ... RETURNING so a replayed managed_bot update can't bind
// twice. Returns ErrPendingInvalid for unknown/expired/already-consumed rows.
func (r *Repo) ConsumePendingByUsername(ctx context.Context, suggestedUsername string, now time.Time) (accountID string, err error) {
	err = r.db.QueryRowContext(ctx,
		`DELETE FROM tg_pending WHERE suggested_username = ? AND expires_at_unix > ? RETURNING account_id`,
		suggestedUsername, storedb.TimeToUnix(now)).Scan(&accountID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrPendingInvalid
	}
	if err != nil {
		return "", err
	}
	return accountID, nil
}

// PendingAccountByUsername returns the account that started a managed-bot flow
// for suggestedUsername *without* consuming the row, so the manager webhook can
// run its fallible Telegram work (token fetch, webhook set) first and delete the
// pending row only once everything succeeds — a 500 then lets Telegram retry the
// whole bind instead of stranding the flow. Returns ErrPendingInvalid for
// unknown/expired rows.
func (r *Repo) PendingAccountByUsername(ctx context.Context, suggestedUsername string, now time.Time) (string, error) {
	var accountID string
	err := r.db.QueryRowContext(ctx,
		`SELECT account_id FROM tg_pending WHERE suggested_username = ? AND expires_at_unix > ?`,
		suggestedUsername, storedb.TimeToUnix(now)).Scan(&accountID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrPendingInvalid
	}
	return accountID, err
}

// DeletePendingByAccount clears an account's pending managed-bot provisioning
// row (the "start over" path from the pending page). Idempotent — deleting
// zero rows is success.
func (r *Repo) DeletePendingByAccount(ctx context.Context, accountID string) error {
	_, err := r.db.ExecContext(ctx, `DELETE FROM tg_pending WHERE account_id = ?`, accountID)
	return err
}

// PendingUsernameByAccount returns the suggested username of the account's live
// provisioning row (empty string if none), so the status endpoint can rebuild
// the create-bot deep link — the pending page must keep showing that link,
// including after a reload. sql.ErrNoRows is folded into ("", nil).
func (r *Repo) PendingUsernameByAccount(ctx context.Context, accountID string, now time.Time) (string, error) {
	var suggested string
	err := r.db.QueryRowContext(ctx,
		`SELECT suggested_username FROM tg_pending WHERE account_id = ? AND expires_at_unix > ?`,
		accountID, storedb.TimeToUnix(now)).Scan(&suggested)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return suggested, err
}

// UpsertBot inserts or replaces an account's linked bot. Re-linking (a fresh
// managed provision or BYO token) rotates every field and clears any prior
// chat link — the new bot must be /start'ed again.
func (r *Repo) UpsertBot(ctx context.Context, b TGBot) error {
	err := r.db.WithTx(ctx, func(tx storedb.TX) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO tg_bots (account_id, bot_id, bot_username, token_ct, token_nonce, kind, webhook_secret, created_at_unix)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(account_id) DO UPDATE SET bot_id = excluded.bot_id, bot_username = excluded.bot_username,
		   token_ct = excluded.token_ct, token_nonce = excluded.token_nonce, kind = excluded.kind,
		   webhook_secret = excluded.webhook_secret, created_at_unix = excluded.created_at_unix,
		   chat_id = NULL, linked_at_unix = NULL`,
			b.AccountID, b.BotID, b.BotUsername, b.TokenCT, b.TokenNonce, b.Kind, b.WebhookSecret, storedb.TimeToUnix(b.CreatedAt)); err != nil {
			return err
		}
		return forgetTelegramPlan(ctx, tx, b.AccountID)
	})
	if err != nil {
		return err
	}
	// The old chat is gone; any pending re-fire's supersedes id belongs to it.
	return r.ClearRelayRefires(ctx, b.AccountID)
}

// UpsertManagedBotIfPending is the manager-webhook variant of UpsertBot that
// atomically gates the write on the pending row still existing. The single
// INSERT ... SELECT ... WHERE EXISTS is serialized against the "start over"
// DELETE (DeletePendingByAccount) by SQLite's writer, so a reset that lands
// mid-bind either wins (pending gone → no row written, returns false) or loses
// (bot written, and the reset's own status re-fetch then sees bot_created).
// This closes the peek-then-write race a plain UpsertBot would leave open. It
// does NOT consume the pending row — the caller sets the child webhook first and
// only writes the bot row here once that succeeds, so a failed SetWebhook 500s
// with the pending retry anchor still intact; the caller deletes it last.
func (r *Repo) UpsertManagedBotIfPending(ctx context.Context, b TGBot, suggestedUsername string, now time.Time) (bool, error) {
	written := false
	err := r.db.WithTx(ctx, func(tx storedb.TX) error {
		written = false
		res, err := tx.ExecContext(ctx,
			`INSERT INTO tg_bots (account_id, bot_id, bot_username, token_ct, token_nonce, kind, webhook_secret, created_at_unix)
		 SELECT ?, ?, ?, ?, ?, ?, ?, ?
		 WHERE EXISTS (SELECT 1 FROM tg_pending WHERE suggested_username = ? AND expires_at_unix > ?)
		 ON CONFLICT(account_id) DO UPDATE SET bot_id = excluded.bot_id, bot_username = excluded.bot_username,
		   token_ct = excluded.token_ct, token_nonce = excluded.token_nonce, kind = excluded.kind,
		   webhook_secret = excluded.webhook_secret, created_at_unix = excluded.created_at_unix,
		   chat_id = NULL, linked_at_unix = NULL`,
			b.AccountID, b.BotID, b.BotUsername, b.TokenCT, b.TokenNonce, b.Kind, b.WebhookSecret, storedb.TimeToUnix(b.CreatedAt),
			suggestedUsername, storedb.TimeToUnix(now))
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil || n == 0 {
			return err
		}
		written = true
		return forgetTelegramPlan(ctx, tx, b.AccountID)
	})
	return written && err == nil, err
}

const tgBotColumns = `account_id, bot_id, bot_username, token_ct, token_nonce, kind, chat_id, webhook_secret, created_at_unix, linked_at_unix, proxy_migrated_at_unix`

func scanTGBot(scan func(dest ...any) error) (*TGBot, error) {
	var (
		b           TGBot
		chatID      sql.NullInt64
		createdUnix int64
		linkedAt    sql.NullInt64
		migratedAt  sql.NullInt64
	)
	if err := scan(&b.AccountID, &b.BotID, &b.BotUsername, &b.TokenCT, &b.TokenNonce, &b.Kind, &chatID, &b.WebhookSecret, &createdUnix, &linkedAt, &migratedAt); err != nil {
		return nil, err
	}
	if chatID.Valid {
		b.ChatID = &chatID.Int64
	}
	b.CreatedAt = storedb.UnixToTime(createdUnix)
	b.LinkedAt = storedb.NullableUnixToTimePtr(linkedAt)
	b.ProxyMigratedAt = storedb.NullableUnixToTimePtr(migratedAt)
	return &b, nil
}

// MarkProxyMigrated records that a bot's webhook + session now live on the local
// Bot API proxy — either because it was created while the proxy was enabled, or
// because `cloud admin migrate-bots-to-proxy` ran the logOut→setWebhook dance for
// it. Idempotent: re-stamping an already-migrated bot is harmless. Returns
// sql.ErrNoRows if the account has no bot.
func (r *Repo) MarkProxyMigrated(ctx context.Context, accountID string, at time.Time) error {
	result, err := r.db.ExecContext(ctx,
		`UPDATE tg_bots SET proxy_migrated_at_unix = ? WHERE account_id = ?`,
		storedb.TimeToUnix(at), accountID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// BotsNeedingProxyMigration returns every linked bot not yet on the proxy
// (proxy_migrated_at_unix IS NULL) — the pre-proxy bots whose file_ids the local
// server rejects. Drives `cloud admin migrate-bots-to-proxy`.
func (r *Repo) BotsNeedingProxyMigration(ctx context.Context) ([]TGBot, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+tgBotColumns+` FROM tg_bots WHERE proxy_migrated_at_unix IS NULL ORDER BY account_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var bots []TGBot
	for rows.Next() {
		b, err := scanTGBot(rows.Scan)
		if err != nil {
			return nil, err
		}
		bots = append(bots, *b)
	}
	return bots, rows.Err()
}

// BotByAccount returns an account's linked bot, or sql.ErrNoRows if none.
func (r *Repo) BotByAccount(ctx context.Context, accountID string) (*TGBot, error) {
	row := r.db.QueryRowContext(ctx, `SELECT `+tgBotColumns+` FROM tg_bots WHERE account_id = ?`, accountID)
	return scanTGBot(row.Scan)
}

// BotByChatID returns the bot whose /start-linked chat is chatID, or
// sql.ErrNoRows if none. A Telegram private chat id equals the user's own id
// regardless of which bot the chat is with, so this is how the MANAGER bot
// recognizes a sender who already runs a child bot (bd med-eas.62). Most
// recently linked wins if one person owns several accounts.
func (r *Repo) BotByChatID(ctx context.Context, chatID int64) (*TGBot, error) {
	row := r.db.QueryRowContext(ctx,
		`SELECT `+tgBotColumns+` FROM tg_bots WHERE chat_id = ? ORDER BY linked_at_unix DESC LIMIT 1`, chatID)
	return scanTGBot(row.Scan)
}

// BotByWebhookRef returns the bot addressed by a child-webhook ref (the
// account id embedded in /tg/bot/<ref>/<secret>). The caller compares the
// path secret against WebhookSecret in memory — the DB never indexes on it.
func (r *Repo) BotByWebhookRef(ctx context.Context, ref string) (*TGBot, error) {
	row := r.db.QueryRowContext(ctx, `SELECT `+tgBotColumns+` FROM tg_bots WHERE account_id = ?`, ref)
	return scanTGBot(row.Scan)
}

// LinkChat records the chat_id the bot was /start'ed from (the end of the
// managed/BYO flow). A linked bot stays with its linked chat: only an unlinked
// bot, or the linked chat itself, can be (re)linked; any other chat gets
// ErrChatLinkedElsewhere and changes nothing. Moving a bot to another chat goes
// through DeleteBot or UpsertBot. webhookSecret names the setup the /start was
// authenticated for (every new setup has its own): sql.ErrNoRows if the account
// has no bot, or has been set up anew since.
func (r *Repo) LinkChat(ctx context.Context, accountID, webhookSecret string, chatID int64, linkedAt time.Time) error {
	// Read the chat this account was on BEFORE the update: only a change of chat
	// invalidates the stored Telegram message ids. A repeat /start in the SAME
	// chat (users do this) must keep them, or it would throw away the live
	// reminder's id and with it the ability to delete that message on an in-app
	// confirm/complete — and the pending nag chain along with it (med-r3dm).
	// ponytail: read-then-write, not one transaction. This read only decides the
	// clearing; who may link is decided by the conditional UPDATE below. Two
	// concurrent first /starts from one chat can at worst clear the chain twice.
	var prevChat sql.NullInt64
	switch err := r.db.QueryRowContext(ctx, `SELECT chat_id FROM tg_bots WHERE account_id = ? AND webhook_secret = ?`, accountID, webhookSecret).Scan(&prevChat); {
	case errors.Is(err, sql.ErrNoRows):
		return sql.ErrNoRows
	case err != nil:
		return err
	}

	result, err := r.db.ExecContext(ctx,
		`UPDATE tg_bots SET chat_id = ?, linked_at_unix = ? WHERE account_id = ? AND webhook_secret = ? AND (chat_id IS NULL OR chat_id = ?)`,
		chatID, storedb.TimeToUnix(linkedAt), accountID, webhookSecret, chatID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		// The row was there a moment ago, so another chat holds it (or it was
		// replaced in between; either way nothing was linked).
		return ErrChatLinkedElsewhere
	}
	if prevChat.Valid && prevChat.Int64 == chatID {
		return nil // same chat, same message-id space: nothing to invalidate
	}
	// A new chat may have a lower message-id space; drop pending re-fires whose
	// supersedes ids reference whatever chat was linked before this /start, and
	// the sent rows' own message ids with them.
	return r.ClearRelayRefires(ctx, accountID)
}

// DeleteBot removes an account's linked bot row (the DELETE /api/telegram
// unlink path) and, in the same transaction, the readable reminder text that
// waited for it (med-w6gx.58): pending relay re-fires go, every other row keeps
// its delivery, ct, fire time and stem (a "both" row still sends its web push)
// but loses tg_text and tg_med_ids. Sent rows too: if the same bot is linked
// again, a tap on a message from before the unlink names no dose and records
// none (cloudserver callbackAckOutOfDate). tgPlaintext keeps later writes from
// putting them back.
func (r *Repo) DeleteBot(ctx context.Context, accountID string) error {
	return r.db.WithTx(ctx, func(tx storedb.TX) error {
		if err := clearRelayRefires(ctx, tx, accountID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE scheduled_pushes SET tg_text = '', tg_med_ids = '' WHERE account_id = ?`,
			accountID); err != nil {
			return err
		}
		if err := forgetTelegramPlan(ctx, tx, accountID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM tg_bots WHERE account_id = ?`, accountID)
		return err
	})
}

// forgetTelegramPlan clears what ReplaceScheduleChains kept of the last plan
// (med-xpso). Every write that ends a chat link calls it in its own transaction.
func forgetTelegramPlan(ctx context.Context, tx storedb.TX, accountID string) error {
	_, err := tx.ExecContext(ctx,
		`UPDATE sync_state SET last_schedule_tg_fire_unix = NULL, last_schedule_tg_upload_unix = NULL WHERE account_id = ?`, accountID)
	return err
}

// tgPlaintext empties vals (a row's tg_text / tg_med_ids about to be stored)
// when the account has no bot: a device that has not learned of an unlink, or a
// send or tap in flight across it, must not put readable text back
// (med-w6gx.58). Every write of those columns goes through it, inside the
// write's own transaction, so an unlink before or after it ends with no text.
func tgPlaintext(ctx context.Context, tx storedb.TX, accountID string, vals ...*string) error {
	var linked bool
	if err := tx.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM tg_bots WHERE account_id = ?)`, accountID).Scan(&linked); err != nil {
		return err
	}
	if !linked {
		for _, v := range vals {
			*v = ""
		}
	}
	return nil
}

// SetTGSkipped records that the user skipped Telegram setup so the stateless
// wizard never re-nags.
func (r *Repo) SetTGSkipped(ctx context.Context, accountID string, skippedAt time.Time) error {
	result, err := r.db.ExecContext(ctx, `UPDATE accounts SET tg_skipped_unix = ? WHERE id = ?`, storedb.TimeToUnix(skippedAt), accountID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return sql.ErrNoRows
	}
	return nil
}
