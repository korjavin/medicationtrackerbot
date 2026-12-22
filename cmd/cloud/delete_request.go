package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudserver"
	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// Deletion on request for someone who cannot sign in (bd med-w6gx.46). The rule
// and the operator's steps: docs/cloud-operations-security.md §4.

const deleteRequestUsage = "usage: cloud admin delete-request [--cancel] <subdomain>"

// writtenDate is the date as people read it, in the warning and the mail reply.
func writtenDate(t time.Time) string {
	return t.UTC().Format("2 January 2006") + " (UTC)"
}

// deleteWarning is the one message the account's linked Telegram chat gets. It
// never says who asked or how.
func deleteWarning(productName string, due time.Time) string {
	return fmt.Sprintf(`Someone asked us to delete your %s account. If it was you, do nothing: the account and its data are deleted on or after %s.

If it wasn't you, sign in with your passkey before that date and the request is cancelled. Opening the app where you're already signed in doesn't count. To be sure, open Settings → Devices & connectors → Add a device in the app and tap "Unlock with passkey". When a code appears, you're done: go back without using it, and never send it to anyone. No device is added.`,
		productName, writtenDate(due))
}

// signedInText is yes, no, or unclear with the fact that is missing.
func signedInText(r *cloudstore.DeleteRequest) string {
	if r.SignedIn == cloudstore.SignedInUnclear {
		return fmt.Sprintf("%s (%s)", r.SignedIn, r.Unclear)
	}
	return string(r.SignedIn)
}

func deleteRequestLine(r *cloudstore.DeleteRequest) string {
	return fmt.Sprintf("delete requested %s, due %s, signed in since: %s",
		r.RequestedAt.Format(time.RFC3339), r.DueAt.Format(time.RFC3339), signedInText(r))
}

// printDeleteRefused says why `delete` stops at the open request, and the way
// out, which --requested leaves out: there the account must stay. nil: the
// request the operator confirmed on is no longer there.
func printDeleteRefused(subdomain string, r *cloudstore.DeleteRequest, requested bool) {
	if r == nil {
		fmt.Fprintf(os.Stderr, "refused, nothing deleted: the delete request for %s was cancelled while you confirmed. Check with: cloud admin inspect %s\n", subdomain, subdomain)
		return
	}
	reason := "it is not due yet"
	switch r.SignedIn {
	case cloudstore.SignedInYes:
		reason = "someone signed in since the request"
	case cloudstore.SignedInUnclear:
		reason = "it is unclear whether someone signed in since the request: " + r.Unclear
	}
	if requested {
		fmt.Fprintf(os.Stderr, "refused, nothing deleted: %s\n", reason)
		return
	}
	fmt.Fprintf(os.Stderr, "refused, nothing deleted: %s. To delete anyway: cloud admin delete-request --cancel %s, then cloud admin delete %s\n", reason, subdomain, subdomain)
}

var subdomainRE = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?$`)

// requestedSubdomain takes the address as people write it in a mail: the
// subdomain, or the host or URL of an account on our own base domain.
func requestedSubdomain(input, baseDomain string) (string, bool) {
	s := strings.ToLower(strings.TrimSpace(input))
	if subdomainRE.MatchString(s) {
		return s, true
	}
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil {
		return "", false
	}
	sub, ours := strings.CutSuffix(u.Hostname(), "."+strings.ToLower(baseDomain))
	return sub, ours && subdomainRE.MatchString(sub)
}

func adminDeleteRequest(ctx context.Context, store *cloudstore.Repo, cfg config, args []string, now time.Time) int {
	cancel := len(args) == 2 && args[0] == "--cancel"
	if cancel {
		args = args[1:]
	}
	// Strict on purpose: "<subdomain> --cancel" must not start a window.
	if len(args) != 1 || args[0] == "" || strings.HasPrefix(args[0], "-") {
		fmt.Fprintln(os.Stderr, deleteRequestUsage)
		return 1
	}
	subdomain, ok := requestedSubdomain(args[0], cfg.baseDomain)
	if !ok {
		fmt.Fprintf(os.Stderr, "not an account address on %s: %q. Nothing was changed\n", cfg.baseDomain, args[0])
		return 1
	}
	if cancel {
		return adminCancelDeleteRequest(ctx, store, subdomain)
	}

	// No date, no reply: it is printed only once the request is stored, or the
	// address is known to have no account (the mail reply is the same for both).
	replyDate := "date for the mail reply: " + writtenDate(cloudstore.DeleteRequestDue(now))

	created, err := store.SetDeleteRequest(ctx, subdomain, now)
	if errors.Is(err, sql.ErrNoRows) {
		fmt.Fprintf(os.Stderr, "no such subdomain: %s\nNOTHING WAS RECORDED. Check the spelling against the mail before you reply. If it is wrong here, run the command again; if it is the same, send the usual reply\n", subdomain)
		fmt.Println(replyDate)
		return 1
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "delete-request failed: %v\nThe request is NOT recorded: run the command again before you reply\n", err)
		return 1
	}
	req, err := store.DeleteRequestBySubdomain(ctx, subdomain, now)
	if err != nil {
		fmt.Fprintf(os.Stderr, "delete-request failed: %v\nThe request could not be read back: run the command again before you reply\n", err)
		return 1
	}
	fmt.Println(replyDate)
	if !created {
		fmt.Println("already requested, dates unchanged")
	}
	fmt.Println(deleteRequestLine(req))

	// The warning names the due date and says a sign-in cancels: do not send it
	// when either is no longer true.
	switch {
	case req.SignedIn == cloudstore.SignedInYes:
		fmt.Println("warning not sent: someone signed in since the request; run delete-request --cancel, then delete-request again if this is a new request")
		return 0
	case req.SignedIn == cloudstore.SignedInUnclear:
		fmt.Printf("warning not sent: %s\n", req.Unclear)
		return 1
	case !now.Before(req.DueAt):
		fmt.Println("warning not sent: the window is over; see delete-due")
		return 0
	}

	// The same client setup as the server's (main.go). ConfigureProxy only
	// concerns the manager bot and webhooks, which this never touches.
	tgAPI := cloudserver.NewTelegramAPI(store, cfg.sessionSecret, cfg.managerBotToken, cfg.baseDomain, cfg.tgAPIBaseURL, cfg.feedbackAgeRecipient, cfg.claimTTL)
	_, err = tgAPI.SendReminder(ctx, req.AccountID, deleteWarning(cloudserver.ProductName(), req.DueAt), "")
	switch {
	case errors.Is(err, cloudserver.ErrNoLinkedChat):
		fmt.Println("no Telegram linked")
		return 0
	case err != nil:
		fmt.Println("Telegram send failed")
		fmt.Fprintf(os.Stderr, "the request stays; run the command again to retry the warning: %v\n", err)
		return 1
	}
	fmt.Println("warning sent")
	return 0
}

func adminCancelDeleteRequest(ctx context.Context, store *cloudstore.Repo, subdomain string) int {
	had, err := store.ClearDeleteRequest(ctx, subdomain)
	if errors.Is(err, sql.ErrNoRows) {
		fmt.Fprintf(os.Stderr, "no such subdomain: %s\n", subdomain)
		return 1
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "delete-request --cancel failed: %v\n", err)
		return 1
	}
	if had {
		fmt.Printf("cancelled the delete request for %s\n", subdomain)
	} else {
		fmt.Printf("no delete request for %s\n", subdomain)
	}
	return 0
}

func adminDeleteDue(ctx context.Context, store *cloudstore.Repo, now time.Time) int {
	reqs, err := store.DeleteRequests(ctx, now)
	if err != nil {
		fmt.Fprintf(os.Stderr, "delete-due failed: %v\n", err)
		return 1
	}
	if len(reqs) == 0 {
		fmt.Println("no delete requests")
		return 0
	}
	w := tabwriter.NewWriter(os.Stdout, 0, 2, 2, ' ', 0)
	fmt.Fprintln(w, "subdomain\trequested\tdue\tdue today\tsigned in since")
	anyDue := false
	for i := range reqs {
		r := &reqs[i]
		due := "no"
		if r.Due {
			due, anyDue = "yes", true
		}
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n",
			r.Subdomain, r.RequestedAt.Format(time.RFC3339), r.DueAt.Format(time.RFC3339), due, signedInText(r))
	}
	w.Flush()
	if anyDue {
		fmt.Println("\ndue today: cloud admin delete --requested <subdomain>")
	}
	return 0
}
