-- +goose Up
-- +goose StatementBegin
-- med-xpso: the last plan's last reminder, when it goes to Telegram. The
-- "open the app" notice needs that channel and time of day also after the
-- reminder's row is gone (cancelled in the app). Set by every schedule upload
-- together with last_schedule_unix, NULL for an empty or push-only plan, and
-- cleared 90 days after the upload.
-- last_schedule_tg_upload_unix is the last_schedule_unix it belongs to: a
-- server without these columns moves only last_schedule_unix, and the value
-- then no longer counts.
ALTER TABLE sync_state ADD COLUMN last_schedule_tg_fire_unix INTEGER;
ALTER TABLE sync_state ADD COLUMN last_schedule_tg_upload_unix INTEGER;

-- Filled once from the rows still there. Only a client row due after the last
-- upload is surely that upload's: an upload deletes the older plan's later
-- rows. Without such a row the value stays NULL, and the push rule applies.
UPDATE sync_state SET last_schedule_tg_fire_unix = (
    SELECT CASE WHEN p.delivery IN ('telegram', 'both') THEN p.fire_at_unix END
    FROM scheduled_pushes p
    WHERE p.account_id = sync_state.account_id AND p.origin = 'client'
      AND p.fire_at_unix > sync_state.last_schedule_unix
    ORDER BY p.fire_at_unix DESC, p.id DESC LIMIT 1)
WHERE last_schedule_empty = 0;
UPDATE sync_state SET last_schedule_tg_upload_unix = last_schedule_unix
WHERE last_schedule_tg_fire_unix IS NOT NULL;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE sync_state DROP COLUMN last_schedule_tg_upload_unix;
ALTER TABLE sync_state DROP COLUMN last_schedule_tg_fire_unix;
-- +goose StatementEnd
