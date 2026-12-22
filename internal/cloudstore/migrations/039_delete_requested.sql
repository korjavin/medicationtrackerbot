-- +goose Up
-- +goose StatementBegin
-- med-w6gx.46: when someone who cannot sign in asked the operator to delete
-- this account. NULL = no open request. Set and read by the operator's CLI
-- (`cloud admin delete-request` / `delete-due` / `inspect` / `delete`). The
-- server only clears it, when a passkey that signed in since is removed.
-- Nothing about who asked is stored. Goes away with the account row.
ALTER TABLE accounts ADD COLUMN delete_requested_unix INTEGER;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE accounts DROP COLUMN delete_requested_unix;
-- +goose StatementEnd
