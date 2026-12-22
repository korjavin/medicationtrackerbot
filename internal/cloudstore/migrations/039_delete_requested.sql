-- +goose Up
-- +goose StatementBegin
-- med-w6gx.46: when someone who cannot sign in asked the operator to delete
-- this account. NULL = no open request. Written and read only by the operator's
-- CLI (`cloud admin delete-request` / `delete-due` / `inspect`), never by the
-- server; nothing about who asked is stored. Goes away with the account row.
ALTER TABLE accounts ADD COLUMN delete_requested_unix INTEGER;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE accounts DROP COLUMN delete_requested_unix;
-- +goose StatementEnd
