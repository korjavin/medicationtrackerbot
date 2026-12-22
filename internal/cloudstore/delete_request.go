package cloudstore

import (
	"context"
	"database/sql"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

// Deletion on request for someone who cannot sign in (bd med-w6gx.46,
// docs/cloud-operations-security.md §4). Every function here is the operator
// CLI's: the server neither writes nor reads the date
// (TestDeleteRequest_OnlyTheCLITouchesTheDate, cmd/cloud).

// DeleteRequestDays is how long an account is kept after someone asked us to
// delete it. The CLI, the Telegram warning and the /delete-account page take
// the number from here; TestDeleteWindow_DocsNameTheConstant (cloudserver)
// names the docs to update with it.
const DeleteRequestDays = 180

// DeleteRequestDue is the end of the window that starts at requested.
func DeleteRequestDue(requested time.Time) time.Time {
	return requested.Add(DeleteRequestDays * 24 * time.Hour)
}

// SignedInSince is the answer to "did anyone sign in after the request?".
type SignedInSince string

const (
	SignedInYes     SignedInSince = "yes"
	SignedInNo      SignedInSince = "no"
	SignedInUnclear SignedInSince = "unclear"
)

// DeleteRequest is one account's open deletion request.
type DeleteRequest struct {
	Subdomain   string
	AccountID   string
	RequestedAt time.Time
	DueAt       time.Time
	SignedIn    SignedInSince
	// Unclear names the fact that is missing or contradictory.
	Unclear string
	// DateUnclear: the request date itself cannot be trusted, so neither can DueAt.
	DateUnclear bool
	// Due is true only with a clear "no" and a finished window.
	Due bool
}

// evaluate fills in everything that follows from the dates. A deletion cannot
// be undone, so every doubt ends in "yes" or "unclear", never in Due.
func (d *DeleteRequest) evaluate(accountCreated time.Time, claimed bool, creds []Credential, now time.Time) {
	d.DueAt = DeleteRequestDue(d.RequestedAt)
	d.SignedIn = SignedInUnclear
	switch {
	case d.RequestedAt.Unix() <= 0:
		d.Unclear, d.DateUnclear = "the request date is not a real date", true
		return
	case now.Before(d.RequestedAt):
		d.Unclear, d.DateUnclear = "this server's clock is behind the request date", true
		return
	case d.RequestedAt.Before(accountCreated):
		d.Unclear, d.DateUnclear = "the request date is before the account was created", true
		return
	}
	for _, c := range creds {
		// Stamps are whole seconds, so an equal one may be the later event.
		if !c.CreatedAt.Before(d.RequestedAt) || (c.LastAssertedAt != nil && !c.LastAssertedAt.Before(d.RequestedAt)) {
			d.SignedIn = SignedInYes
			return
		}
	}
	for _, c := range creds {
		// A NULL last_asserted_at_unix is a fact, not a gap: a sign-in that
		// cannot be stamped fails (webauthn.go LoginFinish). 0 is never written.
		if c.CreatedAt.Unix() <= 0 {
			d.Unclear = "a passkey has no creation date"
			return
		}
		if c.LastAssertedAt != nil && c.LastAssertedAt.Unix() <= 0 {
			d.Unclear = "a passkey has no valid last sign-in date"
			return
		}
	}
	if claimed && len(creds) == 0 {
		d.Unclear = "no passkey is left on the account, and its sign-in dates went with it"
		return
	}
	d.SignedIn = SignedInNo
	d.Due = !now.Before(d.DueAt)
}

// SetDeleteRequest records now as the request date, unless one is already set:
// the window never restarts. Reports whether it set the date; sql.ErrNoRows if
// the subdomain does not exist.
func (r *Repo) SetDeleteRequest(ctx context.Context, subdomain string, now time.Time) (bool, error) {
	return r.updateDeleteRequest(ctx, subdomain,
		`UPDATE accounts SET delete_requested_unix = ? WHERE subdomain = ? AND delete_requested_unix IS NULL`,
		storedb.TimeToUnix(now), subdomain)
}

// ClearDeleteRequest cancels the request. Reports whether there was one;
// sql.ErrNoRows if the subdomain does not exist.
func (r *Repo) ClearDeleteRequest(ctx context.Context, subdomain string) (bool, error) {
	return r.updateDeleteRequest(ctx, subdomain,
		`UPDATE accounts SET delete_requested_unix = NULL WHERE subdomain = ? AND delete_requested_unix IS NOT NULL`,
		subdomain)
}

func (r *Repo) updateDeleteRequest(ctx context.Context, subdomain, query string, args ...any) (bool, error) {
	result, err := r.db.ExecContext(ctx, query, args...)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return false, err
	}
	if n == 0 {
		_, err = r.AccountBySubdomain(ctx, subdomain)
	}
	return n > 0, err
}

// DeleteRequests returns every open request, oldest first, as of now.
func (r *Repo) DeleteRequests(ctx context.Context, now time.Time) ([]DeleteRequest, error) {
	type row struct {
		req     DeleteRequest
		created time.Time
		claimed bool
	}
	rows, err := r.db.QueryContext(ctx,
		`SELECT id, subdomain, created_at_unix, claim_token_hash IS NULL, delete_requested_unix
		   FROM accounts WHERE delete_requested_unix IS NOT NULL ORDER BY delete_requested_unix, subdomain`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var found []row
	for rows.Next() {
		var (
			f                  row
			created, requested int64
		)
		if err := rows.Scan(&f.req.AccountID, &f.req.Subdomain, &created, &f.claimed, &requested); err != nil {
			return nil, err
		}
		f.created, f.req.RequestedAt = storedb.UnixToTime(created), storedb.UnixToTime(requested)
		found = append(found, f)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	var out []DeleteRequest
	for _, f := range found {
		creds, err := r.CredentialsByAccount(ctx, f.req.AccountID)
		if err != nil {
			return nil, err
		}
		f.req.evaluate(f.created, f.claimed, creds, now)
		out = append(out, f.req)
	}
	return out, nil
}

// DeleteRequestBySubdomain returns the account's open request, or
// sql.ErrNoRows when none is set.
func (r *Repo) DeleteRequestBySubdomain(ctx context.Context, subdomain string, now time.Time) (*DeleteRequest, error) {
	// ponytail: scans the few open requests; a WHERE clause if there are ever many.
	reqs, err := r.DeleteRequests(ctx, now)
	if err != nil {
		return nil, err
	}
	for i := range reqs {
		if reqs[i].Subdomain == subdomain {
			return &reqs[i], nil
		}
	}
	return nil, sql.ErrNoRows
}
