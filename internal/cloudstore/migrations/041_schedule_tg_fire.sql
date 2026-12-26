-- +goose Up
-- +goose StatementBegin
-- med-xpso: the last plan's last scheduled time, when a reminder at that time
-- goes to Telegram. The "open the app" notice needs that channel and time of
-- day also after the reminder's row is gone (cancelled in the app). Set by every
-- schedule upload together with last_schedule_unix, NULL for an empty or
-- push-only plan and without a linked chat, and cleared 90 days after the upload.
-- last_schedule_tg_upload_unix is the last_schedule_unix it belongs to.
ALTER TABLE sync_state ADD COLUMN last_schedule_tg_fire_unix INTEGER;
ALTER TABLE sync_state ADD COLUMN last_schedule_tg_upload_unix INTEGER;

-- Filled once from the rows still there, sent or not. Only a client row due
-- after the last upload is surely that upload's: an upload deletes the older
-- plan's later rows. If the plan's last reminder was cancelled before, its last
-- one still on file counts. A chat linked (or started again) after that upload, or in the same second,
-- may be a new link, and linking alone must not revive an old plan. Where either is unknown the
-- value stays NULL, and the push rule applies.
-- The index is for this UPDATE only (without it every account reads the whole
-- table before the server listens); kept, it slows the hourly stale query.
CREATE INDEX tmp_041_scheduled_pushes ON scheduled_pushes(account_id, fire_at_unix);
UPDATE sync_state SET last_schedule_tg_fire_unix = (
    SELECT CASE WHEN p.delivery IN ('telegram', 'both') THEN p.fire_at_unix END
    FROM scheduled_pushes p
    WHERE p.account_id = sync_state.account_id AND p.origin = 'client'
      AND p.fire_at_unix > sync_state.last_schedule_unix
    ORDER BY p.fire_at_unix DESC, p.delivery IN ('telegram', 'both') DESC LIMIT 1)
WHERE last_schedule_empty = 0
  AND EXISTS (SELECT 1 FROM tg_bots b WHERE b.account_id = sync_state.account_id
              AND b.chat_id IS NOT NULL AND b.linked_at_unix < sync_state.last_schedule_unix);
UPDATE sync_state SET last_schedule_tg_upload_unix = last_schedule_unix
WHERE last_schedule_tg_fire_unix IS NOT NULL;
DROP INDEX tmp_041_scheduled_pushes;
-- +goose StatementEnd

-- The clearing is in triggers so that it also holds while an older server, which
-- doesn't know the columns, runs on this database after a rollback. A migration
-- that rebuilds tg_bots or sync_state must create them again.

-- The chat is unlinked.
-- +goose StatementBegin
CREATE TRIGGER tg_bots_delete_forgets_plan AFTER DELETE ON tg_bots
BEGIN
    UPDATE sync_state SET last_schedule_tg_fire_unix = NULL, last_schedule_tg_upload_unix = NULL
    WHERE account_id = OLD.account_id;
END;
-- +goose StatementEnd

-- A new bot over a linked one, or another chat. Start pressed again in the same
-- chat changes nothing.
-- +goose StatementBegin
CREATE TRIGGER tg_bots_chat_forgets_plan AFTER UPDATE OF chat_id ON tg_bots
WHEN OLD.chat_id IS NOT NEW.chat_id
BEGIN
    UPDATE sync_state SET last_schedule_tg_fire_unix = NULL, last_schedule_tg_upload_unix = NULL
    WHERE account_id = NEW.account_id;
END;
-- +goose StatementEnd

-- An older server took a plan. This server sets all the columns in one
-- statement, so its own value passes.
-- +goose StatementBegin
CREATE TRIGGER sync_state_schedule_forgets_plan AFTER UPDATE OF last_schedule_unix ON sync_state
WHEN NEW.last_schedule_tg_upload_unix IS NOT NEW.last_schedule_unix
BEGIN
    UPDATE sync_state SET last_schedule_tg_fire_unix = NULL, last_schedule_tg_upload_unix = NULL
    WHERE account_id = NEW.account_id;
END;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP TRIGGER sync_state_schedule_forgets_plan;
DROP TRIGGER tg_bots_chat_forgets_plan;
DROP TRIGGER tg_bots_delete_forgets_plan;
ALTER TABLE sync_state DROP COLUMN last_schedule_tg_upload_unix;
ALTER TABLE sync_state DROP COLUMN last_schedule_tg_fire_unix;
-- +goose StatementEnd
