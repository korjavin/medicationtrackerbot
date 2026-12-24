-- +goose Up
-- +goose StatementBegin
-- med-w6gx.62: which open page is working on a queued free-text message, so two
-- pages do not both run it. claim_holder is random per page load and names no
-- account or device. NULL = never claimed (every other kind of event stays so).
-- claim_until_unix is the server's clock; a renew overwrites it, nothing is
-- counted. claim_closed = 1 once the holder is about to save something or to
-- answer: such an event is never run again. All three go away with the row on ack.
ALTER TABLE inbox_events ADD COLUMN claim_holder TEXT;
-- +goose StatementEnd
-- +goose StatementBegin
ALTER TABLE inbox_events ADD COLUMN claim_until_unix INTEGER;
-- +goose StatementEnd
-- +goose StatementBegin
ALTER TABLE inbox_events ADD COLUMN claim_closed INTEGER;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE inbox_events DROP COLUMN claim_closed;
-- +goose StatementEnd
-- +goose StatementBegin
ALTER TABLE inbox_events DROP COLUMN claim_until_unix;
-- +goose StatementEnd
-- +goose StatementBegin
ALTER TABLE inbox_events DROP COLUMN claim_holder;
-- +goose StatementEnd
