package cloudstore

import (
	"context"
	"database/sql"
	"errors"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

// Deletion on request for someone who cannot sign in (bd med-w6gx.46,
// docs/cloud-operations-security.md §4). The functions here are the operator
// CLI's; the server touches the date in one place only, when a passkey is
// removed (cancelDeleteRequestSignedInWith). Enforced by
// TestDeleteRequest_OnlyTheCLITouchesTheDate (cmd/cloud).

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
	// Due is true only with a clear "no" and a finished window.
	Due bool
}

// evaluate fills in everything that follows from the dates. A deletion cannot
// be undone, so every doubt ends in "yes" or "unclear", never in Due.
func (d *DeleteRequest) evaluate(accountCreated time.Time, creds []Credential, now time.Time) {
	d.DueAt = DeleteRequestDue(d.RequestedAt)
	d.SignedIn = SignedInUnclear
	switch {
	case d.RequestedAt.Unix() <= 0:
		d.Unclear = "the request date is not a real date"
		return
	case now.Before(d.RequestedAt):
		d.Unclear = "this server's clock is behind the request date"
		return
	case d.RequestedAt.Before(accountCreated):
		d.Unclear = "the request date is before the account was created"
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
	// No passkey left is a "no" as well: removing one that signed in since the
	// request cancels it (cancelDeleteRequestSignedInWith), and a recovery would
	// have created a new one.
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

// cancelDeleteRequestSignedInWith clears accountID's request date if the passkey
// about to be removed was created or last used at or after it: the row is the
// only proof of that sign-in, and the account would become due without it. Call
// it in the removing transaction, before the DELETE. A NULL on either side
// compares as false, so nothing else is cleared.
func cancelDeleteRequestSignedInWith(ctx context.Context, tx storedb.TX, accountID string, credentialID []byte) error {
	_, err := tx.ExecContext(ctx,
		`UPDATE accounts SET delete_requested_unix = NULL
		  WHERE id = ? AND EXISTS (SELECT 1 FROM credentials c
		    WHERE c.id = ? AND c.account_id = accounts.id
		      AND (c.created_at_unix >= accounts.delete_requested_unix
		        OR c.last_asserted_at_unix >= accounts.delete_requested_unix))`,
		accountID, credentialID)
	return err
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
func (r *Repo) DeleteRequests(ctx context.Context, now time.Time) (reqs []DeleteRequest, err error) {
	err = r.db.WithTx(ctx, func(tx storedb.TX) error {
		reqs, err = deleteRequests(ctx, tx, now)
		return err
	})
	return reqs, err
}

// deleteRequests needs a transaction: the server may remove a passkey, and with
// it the request, between the two reads. The request would then show "no".
func deleteRequests(ctx context.Context, q storedb.TX, now time.Time) ([]DeleteRequest, error) {
	type row struct {
		req     DeleteRequest
		created time.Time
	}
	rows, err := q.QueryContext(ctx,
		`SELECT id, subdomain, created_at_unix, delete_requested_unix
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
		if err := rows.Scan(&f.req.AccountID, &f.req.Subdomain, &created, &requested); err != nil {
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
		creds, err := credentialsByAccount(ctx, q, f.req.AccountID)
		if err != nil {
			return nil, err
		}
		f.req.evaluate(f.created, creds, now)
		out = append(out, f.req)
	}
	return out, nil
}

// DeleteRequestBySubdomain returns the account's open request, or
// sql.ErrNoRows when none is set.
func (r *Repo) DeleteRequestBySubdomain(ctx context.Context, subdomain string, now time.Time) (req *DeleteRequest, err error) {
	err = r.db.WithTx(ctx, func(tx storedb.TX) error {
		req, err = deleteRequestBySubdomain(ctx, tx, subdomain, now)
		return err
	})
	return req, err
}

// ErrDeleteRequestNotDue: the account has an open request that does not allow a
// deletion (now), or lost the one the operator was shown.
var ErrDeleteRequestNotDue = errors.New("the delete request is not due")

// DeleteAccountUnlessRequested is DeleteAccount for the operator's delete
// command: it refuses with ErrDeleteRequestNotDue while an open request is not
// Due. shown says whether the operator confirmed with an open request on
// screen, as `delete --requested` always does; if that is gone by now, a sign-in
// or a cancel came in between. The check and the delete share one transaction (BEGIN IMMEDIATE, see
// storedb.Open), so no sign-in can land between them.
func (r *Repo) DeleteAccountUnlessRequested(ctx context.Context, subdomain string, shown bool, now time.Time) error {
	return r.db.WithTx(ctx, func(tx storedb.TX) error {
		var accountID string
		if err := tx.QueryRowContext(ctx, `SELECT id FROM accounts WHERE subdomain = ?`, subdomain).Scan(&accountID); err != nil {
			return err
		}
		req, err := deleteRequestBySubdomain(ctx, tx, subdomain, now)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			if shown {
				return ErrDeleteRequestNotDue
			}
		case err != nil:
			return err
		case !req.Due:
			return ErrDeleteRequestNotDue
		}
		return deleteAccountTx(ctx, tx, accountID)
	})
}

func deleteRequestBySubdomain(ctx context.Context, q storedb.TX, subdomain string, now time.Time) (*DeleteRequest, error) {
	// ponytail: scans the few open requests; a WHERE clause if there are ever many.
	reqs, err := deleteRequests(ctx, q, now)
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
