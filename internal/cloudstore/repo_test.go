package cloudstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

func setupRepo(t *testing.T) *Repo {
	t.Helper()
	d, err := storedb.Open(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = d.Close() })
	r, err := New(d)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return r
}

// linkTestBot gives the account a bot row: without one no Telegram text is
// stored (tgPlaintext).
func linkTestBot(t *testing.T, r *Repo, accountID string) {
	t.Helper()
	if err := r.UpsertBot(t.Context(), TGBot{AccountID: accountID, BotID: 1, BotUsername: "b", TokenCT: []byte("x"), TokenNonce: []byte("y"), Kind: "byo", WebhookSecret: "s", CreatedAt: time.Now().UTC()}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}
}

func TestSubdomainByAccount(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if _, err := r.CreateAccount(ctx, "acc-sub", "brave-otter-xyz789", []byte("h"), now.Add(time.Hour), now, "", "", ""); err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	got, err := r.SubdomainByAccount(ctx, "acc-sub")
	if err != nil {
		t.Fatalf("SubdomainByAccount: %v", err)
	}
	if got != "brave-otter-xyz789" {
		t.Fatalf("subdomain = %q, want brave-otter-xyz789", got)
	}
	if _, err := r.SubdomainByAccount(ctx, "nope"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("unknown account err = %v, want sql.ErrNoRows", err)
	}
}

func TestAccountCredentialEnvelopeRoundtrip(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	tokenHash := []byte("claimtokenhash-32-bytes-of-junk")
	acc, err := r.CreateAccount(ctx, "acc-1", "brave-otter-abc123", tokenHash, now.Add(14*24*time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	if acc.ID != "acc-1" || acc.Subdomain != "brave-otter-abc123" {
		t.Fatalf("unexpected account: %+v", acc)
	}

	got, err := r.AccountBySubdomain(ctx, "brave-otter-abc123")
	if err != nil {
		t.Fatalf("AccountBySubdomain: %v", err)
	}
	if got.ID != acc.ID {
		t.Fatalf("expected account %s, got %s", acc.ID, got.ID)
	}

	claimed, err := r.ConsumeClaimToken(ctx, "brave-otter-abc123", tokenHash, now)
	if err != nil {
		t.Fatalf("ConsumeClaimToken: %v", err)
	}
	if claimed.ID != acc.ID {
		t.Fatalf("expected claimed account %s, got %s", acc.ID, claimed.ID)
	}

	// Single use: replaying the same token must fail.
	if _, err := r.ConsumeClaimToken(ctx, "brave-otter-abc123", tokenHash, now); err != ErrClaimInvalid {
		t.Fatalf("expected ErrClaimInvalid on reuse, got %v", err)
	}

	cred := Credential{
		ID:         []byte{1, 2, 3, 4},
		AccountID:  acc.ID,
		PublicKey:  []byte("pubkey-bytes"),
		Transports: "internal",
		SignCount:  0,
		CreatedAt:  now,
	}
	if err := r.AddCredential(ctx, cred); err != nil {
		t.Fatalf("AddCredential: %v", err)
	}

	creds, err := r.CredentialsByAccount(ctx, acc.ID)
	if err != nil {
		t.Fatalf("CredentialsByAccount: %v", err)
	}
	if len(creds) != 1 {
		t.Fatalf("expected 1 credential, got %d", len(creds))
	}

	if err := r.TouchCredential(ctx, cred.ID, 5, now.Add(time.Minute)); err != nil {
		t.Fatalf("TouchCredential: %v", err)
	}
	creds, err = r.CredentialsByAccount(ctx, acc.ID)
	if err != nil {
		t.Fatalf("CredentialsByAccount after touch: %v", err)
	}
	if creds[0].SignCount != 5 || creds[0].LastAssertedAt == nil {
		t.Fatalf("expected touched credential, got %+v", creds[0])
	}

	env := Envelope{
		AccountID:     acc.ID,
		CredentialRef: "recovery",
		V:             1,
		Nonce:         []byte("nonce-bytes"),
		CT:            []byte("ciphertext-bytes"),
		MAC:           []byte("mac-bytes"),
	}
	if err := r.PutEnvelope(ctx, env); err != nil {
		t.Fatalf("PutEnvelope: %v", err)
	}

	gotEnv, err := r.GetEnvelope(ctx, acc.ID, "recovery")
	if err != nil {
		t.Fatalf("GetEnvelope: %v", err)
	}
	if string(gotEnv.CT) != "ciphertext-bytes" {
		t.Fatalf("unexpected envelope ct: %q", gotEnv.CT)
	}

	// Upsert: same account_id+credential_ref overwrites in place.
	env.CT = []byte("new-ciphertext")
	if err := r.PutEnvelope(ctx, env); err != nil {
		t.Fatalf("PutEnvelope (update): %v", err)
	}
	envs, err := r.ListEnvelopes(ctx, acc.ID)
	if err != nil {
		t.Fatalf("ListEnvelopes: %v", err)
	}
	if len(envs) != 1 || string(envs[0].CT) != "new-ciphertext" {
		t.Fatalf("expected 1 updated envelope, got %+v", envs)
	}

	if err := r.SetRecoveryVerifier(ctx, acc.ID, []byte("verifier-hash")); err != nil {
		t.Fatalf("SetRecoveryVerifier: %v", err)
	}

	if err := r.SetLossAck(ctx, acc.ID, now); err != nil {
		t.Fatalf("SetLossAck: %v", err)
	}
	got, err = r.AccountBySubdomain(ctx, "brave-otter-abc123")
	if err != nil {
		t.Fatalf("AccountBySubdomain after loss-ack: %v", err)
	}
	if got.LossAckAt == nil {
		t.Fatalf("expected loss ack set")
	}

	accounts, err := r.ListAccounts(ctx)
	if err != nil {
		t.Fatalf("ListAccounts: %v", err)
	}
	if len(accounts) != 1 {
		t.Fatalf("expected 1 account, got %d", len(accounts))
	}

	// A push subscription and a future-dated scheduled push must be cascaded
	// away by DeleteAccount. Orphaned scheduled_pushes are re-selected by
	// DueScheduledPushes every relay tick, and AccountVAPIDKeysByID then errors
	// (no account row) so the relay never marks them sent — a permanent wedge.
	if err := r.UpsertPushSubscription(ctx, acc.ID, "https://push.example/endpoint", "p256dh", "auth", now); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{{FireAt: now.Add(time.Hour), CT: []byte("ct")}}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}

	if err := r.DeleteAccount(ctx, "brave-otter-abc123"); err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}
	accounts, err = r.ListAccounts(ctx)
	if err != nil {
		t.Fatalf("ListAccounts after delete: %v", err)
	}
	if len(accounts) != 0 {
		t.Fatalf("expected 0 accounts after delete, got %d", len(accounts))
	}

	subs, err := r.List(ctx, acc.ID)
	if err != nil {
		t.Fatalf("List subscriptions after delete: %v", err)
	}
	if len(subs) != 0 {
		t.Fatalf("expected 0 push subscriptions after delete, got %d", len(subs))
	}
	due, err := r.DueScheduledPushes(ctx, now.Add(48*time.Hour))
	if err != nil {
		t.Fatalf("DueScheduledPushes after delete: %v", err)
	}
	for _, p := range due {
		if p.AccountID == acc.ID {
			t.Fatalf("expected no scheduled pushes for deleted account, found id=%d", p.ID)
		}
	}
}

// TestSetAccountVAPIDKeys_NeverRotates guards the backfill-only invariant
// directly: SetAccountVAPIDKeys must silently no-op on an account that already
// has keys. Rotating a live keypair would orphan every push subscription bound
// to the old subscribe-time key. The existing backfill tests only prove the
// AccountIDsMissingVAPIDKeys filter skips keyed accounts, so dropping the
// `AND vapid_public_key IS NULL` clause would still pass them — this exercises
// the guard head-on.
func TestSetAccountVAPIDKeys_NeverRotates(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if _, err := r.CreateAccount(ctx, "acc-vapid", "vapid-sub", []byte("h"), now.Add(time.Hour), now, "pub-original", "priv-original", ""); err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	// Attempting to set keys on an already-keyed account must leave them intact.
	if err := r.SetAccountVAPIDKeys(ctx, "acc-vapid", "pub-rotated", "priv-rotated"); err != nil {
		t.Fatalf("SetAccountVAPIDKeys: %v", err)
	}
	keys, err := r.AccountVAPIDKeysByID(ctx, "acc-vapid")
	if err != nil {
		t.Fatalf("AccountVAPIDKeysByID: %v", err)
	}
	if keys.PublicKey != "pub-original" || keys.PrivateKey != "priv-original" {
		t.Fatalf("expected keys left untouched, got %+v", keys)
	}
}

func TestResetClaim(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if _, err := r.CreateAccount(ctx, "acc-2", "quiet-fox-def456", []byte("old-hash"), now.Add(time.Hour), now, "", "", ""); err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	newHash := []byte("new-hash")
	if err := r.ResetClaim(ctx, "quiet-fox-def456", newHash, now.Add(24*time.Hour)); err != nil {
		t.Fatalf("ResetClaim: %v", err)
	}

	// The old (pre-reset) token hash must no longer work.
	if _, err := r.ConsumeClaimToken(ctx, "quiet-fox-def456", []byte("old-hash"), now); err != ErrClaimInvalid {
		t.Fatalf("expected ErrClaimInvalid for stale hash, got %v", err)
	}
	// The reset hash works.
	if _, err := r.ConsumeClaimToken(ctx, "quiet-fox-def456", newHash, now); err != nil {
		t.Fatalf("ConsumeClaimToken with reset hash: %v", err)
	}

	// After the account is claimed (token cleared by ConsumeClaimToken above),
	// reset-claim must refuse to reopen it — a stale invite link cannot enroll a
	// fresh passkey onto a live account.
	if err := r.ResetClaim(ctx, "quiet-fox-def456", []byte("another-hash"), now.Add(48*time.Hour)); !errors.Is(err, ErrAlreadyClaimed) {
		t.Fatalf("ResetClaim on claimed account = %v, want ErrAlreadyClaimed", err)
	}

	// A non-existent subdomain still reports ErrNoRows, not ErrAlreadyClaimed.
	if err := r.ResetClaim(ctx, "no-such-sub", []byte("hash"), now.Add(time.Hour)); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("ResetClaim on missing subdomain = %v, want sql.ErrNoRows", err)
	}
}

func TestClaimAndAddCredential(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	tokenHash := []byte("claimtokenhash-32-bytes-of-junk")
	acc, err := r.CreateAccount(ctx, "acc-3", "eager-lynx-jkl012", tokenHash, now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	cred := Credential{ID: []byte{9, 8, 7}, AccountID: acc.ID, PublicKey: []byte("pk"), Transports: "internal", CreatedAt: now}
	env := Envelope{AccountID: acc.ID, CredentialRef: "CQgH", V: 1, Nonce: []byte("nonce"), CT: []byte("ciphertext"), MAC: []byte("mac")}
	claimed, err := r.ClaimAndAddCredential(ctx, acc.Subdomain, tokenHash, cred, env, now)
	if err != nil {
		t.Fatalf("ClaimAndAddCredential: %v", err)
	}
	if claimed.ID != acc.ID {
		t.Fatalf("expected claimed account %s, got %s", acc.ID, claimed.ID)
	}

	// Credential, envelope, and claim consumption all committed together.
	creds, err := r.CredentialsByAccount(ctx, acc.ID)
	if err != nil || len(creds) != 1 {
		t.Fatalf("expected 1 credential, got %d (err %v)", len(creds), err)
	}
	got, err := r.GetEnvelope(ctx, acc.ID, "CQgH")
	if err != nil || string(got.CT) != "ciphertext" {
		t.Fatalf("expected envelope stored atomically, got %+v (err %v)", got, err)
	}
	if _, err := r.ClaimAndAddCredential(ctx, acc.Subdomain, tokenHash, cred, env, now); err != ErrClaimInvalid {
		t.Fatalf("expected ErrClaimInvalid on replay, got %v", err)
	}
}

func TestConsumeClaimToken_ExpiredAndUnknown(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	tokenHash := []byte("expiring-hash")
	if _, err := r.CreateAccount(ctx, "acc-3", "sleepy-owl-ghi789", tokenHash, now.Add(-time.Minute), now.Add(-time.Hour), "", "", ""); err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	if _, err := r.ConsumeClaimToken(ctx, "sleepy-owl-ghi789", tokenHash, now); err != ErrClaimInvalid {
		t.Fatalf("expected ErrClaimInvalid for expired claim, got %v", err)
	}
	if _, err := r.ConsumeClaimToken(ctx, "no-such-subdomain", tokenHash, now); err != ErrClaimInvalid {
		t.Fatalf("expected ErrClaimInvalid for unknown subdomain, got %v", err)
	}
}

func TestClaimedAccountIDForCreator(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	// A claimed account minted by tg:42 (claim_token_hash cleared on consume).
	tokenHash := []byte("claim-hash-for-tg42-account-junk")
	acc, err := r.CreateAccount(ctx, "acc-tg42", "brave-otter-mno345", tokenHash, now.Add(time.Hour), now, "", "", "tg:42")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	if _, err := r.ConsumeClaimToken(ctx, acc.Subdomain, tokenHash, now); err != nil {
		t.Fatalf("ConsumeClaimToken: %v", err)
	}

	// An unclaimed (pending) account minted by tg:99 — must not resolve.
	if _, err := r.CreateAccount(ctx, "acc-tg99", "shy-heron-pqr678", []byte("pending-hash"), now.Add(time.Hour), now, "", "", "tg:99"); err != nil {
		t.Fatalf("CreateAccount pending: %v", err)
	}

	got, err := r.ClaimedAccountIDForCreator(ctx, "tg:42")
	if err != nil {
		t.Fatalf("ClaimedAccountIDForCreator(tg:42): %v", err)
	}
	if got != acc.ID {
		t.Fatalf("tg:42 = %q, want %q", got, acc.ID)
	}

	if got, err := r.ClaimedAccountIDForCreator(ctx, "tg:99"); err != nil || got != "" {
		t.Fatalf("tg:99 (pending) = %q err %v, want empty", got, err)
	}
	if got, err := r.ClaimedAccountIDForCreator(ctx, "tg:404"); err != nil || got != "" {
		t.Fatalf("tg:404 (unknown) = %q err %v, want empty", got, err)
	}
	if got, err := r.ClaimedAccountIDForCreator(ctx, ""); err != nil || got != "" {
		t.Fatalf("empty creator = %q err %v, want empty", got, err)
	}

	// A second claimed account by tg:42 → still resolves (to the oldest).
	tokenHash2 := []byte("claim-hash-for-tg42-second-junkkk")
	acc2, err := r.CreateAccount(ctx, "acc-tg42b", "keen-vole-stu901", tokenHash2, now.Add(time.Hour), now.Add(time.Minute), "", "", "tg:42")
	if err != nil {
		t.Fatalf("CreateAccount second: %v", err)
	}
	if _, err := r.ConsumeClaimToken(ctx, acc2.Subdomain, tokenHash2, now); err != nil {
		t.Fatalf("ConsumeClaimToken second: %v", err)
	}
	if got, err := r.ClaimedAccountIDForCreator(ctx, "tg:42"); err != nil || got != acc.ID {
		t.Fatalf("tg:42 with two claimed = %q err %v, want oldest %q", got, err, acc.ID)
	}
}

// TestDeleteCredentialWithEnvelope_NeverStrandsAccount verifies the "never
// strand the account" invariant is enforced inside DeleteCredentialWithEnvelope
// itself (not just the handler pre-check), so it holds under concurrent
// revocations: deleting down to the last credential is blocked unless a
// recovery envelope remains as an unwrap path.
func TestDeleteCredentialWithEnvelope_NeverStrandsAccount(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if _, err := r.CreateAccount(ctx, "acc-strand", "brave-otter-strand1", []byte("h"), now.Add(time.Hour), now, "", "", ""); err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	credA := Credential{ID: []byte{1}, AccountID: "acc-strand", PublicKey: []byte("pkA"), CreatedAt: now}
	credB := Credential{ID: []byte{2}, AccountID: "acc-strand", PublicKey: []byte("pkB"), CreatedAt: now}
	for _, c := range []Credential{credA, credB} {
		if err := r.AddCredential(ctx, c); err != nil {
			t.Fatalf("AddCredential: %v", err)
		}
	}

	// Removing one of two credentials is fine.
	if err := r.DeleteCredentialWithEnvelope(ctx, "acc-strand", credA.ID); err != nil {
		t.Fatalf("delete first credential: %v", err)
	}
	// Removing the last credential with no recovery envelope must be refused.
	if err := r.DeleteCredentialWithEnvelope(ctx, "acc-strand", credB.ID); err != ErrLastCredential {
		t.Fatalf("delete last credential: got %v, want ErrLastCredential", err)
	}
	// The credential must still be present (the delete rolled back).
	creds, err := r.CredentialsByAccount(ctx, "acc-strand")
	if err != nil || len(creds) != 1 {
		t.Fatalf("expected the last credential to survive, got len %d err %v", len(creds), err)
	}

	// A recovery envelope alone is NOT enough: recovery also needs the verifier
	// row (VerifyRecoveryAttempt fails without it), so deleting the last
	// credential must still be refused to avoid a permanent strand.
	if err := r.PutEnvelope(ctx, Envelope{AccountID: "acc-strand", CredentialRef: "recovery", V: 1, Nonce: []byte("n"), CT: []byte("c"), MAC: []byte("m")}); err != nil {
		t.Fatalf("PutEnvelope(recovery): %v", err)
	}
	if err := r.DeleteCredentialWithEnvelope(ctx, "acc-strand", credB.ID); err != ErrLastCredential {
		t.Fatalf("delete last credential with envelope but no verifier: got %v, want ErrLastCredential", err)
	}

	// With BOTH the recovery envelope and the verifier in place, the recovery
	// path is complete and removing the last credential succeeds.
	if err := r.SetRecoveryVerifier(ctx, "acc-strand", []byte("verifier-hash")); err != nil {
		t.Fatalf("SetRecoveryVerifier: %v", err)
	}
	if err := r.DeleteCredentialWithEnvelope(ctx, "acc-strand", credB.ID); err != nil {
		t.Fatalf("delete last credential with recovery envelope + verifier: %v", err)
	}
}

// TestCredentialExists_ScopedToAccount is the med-yor.12 regression test:
// credentials.id is a global PRIMARY KEY, so once a revoked device's credential
// is deleted its id bytes are free for another account to re-register. If
// CredentialExists ignored account_id, account A's still-valid (unexpired)
// session token — which RequireSession admits solely on "does this credential
// id still exist" — would be resurrected by account B re-registering the same
// id, defeating A's device revocation. The account_id predicate must make the
// existence check owner-specific: false for A, true for B.
func TestCredentialExists_ScopedToAccount(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if _, err := r.CreateAccount(ctx, "acc-A", "brave-otter-aaa111", []byte("hA"), now.Add(time.Hour), now, "", "", ""); err != nil {
		t.Fatalf("CreateAccount A: %v", err)
	}
	if _, err := r.CreateAccount(ctx, "acc-B", "brave-otter-bbb222", []byte("hB"), now.Add(time.Hour), now, "", "", ""); err != nil {
		t.Fatalf("CreateAccount B: %v", err)
	}

	reused := []byte{7, 7, 7, 7}
	// A owns the reused id plus a keeper credential, so revoking the reused one
	// doesn't trip the never-strand guard.
	for _, c := range []Credential{
		{ID: reused, AccountID: "acc-A", PublicKey: []byte("pkA"), CreatedAt: now},
		{ID: []byte{8, 8, 8, 8}, AccountID: "acc-A", PublicKey: []byte("pkKeep"), CreatedAt: now},
	} {
		if err := r.AddCredential(ctx, c); err != nil {
			t.Fatalf("AddCredential (A): %v", err)
		}
	}

	// Revoke A's device, vacating the id's PRIMARY KEY slot.
	if err := r.DeleteCredentialWithEnvelope(ctx, "acc-A", reused); err != nil {
		t.Fatalf("DeleteCredentialWithEnvelope (A revoke): %v", err)
	}
	// B re-registers a credential with the SAME id bytes.
	if err := r.AddCredential(ctx, Credential{ID: reused, AccountID: "acc-B", PublicKey: []byte("pkB"), CreatedAt: now}); err != nil {
		t.Fatalf("AddCredential (B re-register same id): %v", err)
	}

	// A's revoked credential must read as gone for A (its old token is rejected)...
	existsForA, err := r.CredentialExists(ctx, "acc-A", reused)
	if err != nil {
		t.Fatalf("CredentialExists(acc-A): %v", err)
	}
	if existsForA {
		t.Fatal("revoked credential still reported present for acc-A: device revocation is bypassable via cross-account id reuse")
	}
	// ...while B legitimately owns it.
	existsForB, err := r.CredentialExists(ctx, "acc-B", reused)
	if err != nil {
		t.Fatalf("CredentialExists(acc-B): %v", err)
	}
	if !existsForB {
		t.Fatal("re-registered credential not reported present for its real owner acc-B")
	}
}

// TestScheduledPushDeliveryRoundtrip guards the C3b column addition
// (010_push_delivery.sql): a telegram entry carries its plaintext through
// ReplaceSchedule → DueScheduledPushes, and an entry inserted with no delivery
// reads back as webpush so pre-C3b clients keep firing exactly as before.
func TestScheduledPushDeliveryRoundtrip(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-tg", "keen-heron-def456", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)

	past := now.Add(-time.Minute)
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: past, CT: []byte("ct-legacy")}, // no Delivery → webpush
		{FireAt: past, Delivery: DeliveryTelegram, TGText: "Time to take: Lisinopril"},
		{FireAt: past, Delivery: DeliveryBoth, CT: []byte("ct-both"), TGText: "Medication time"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}

	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 3 {
		t.Fatalf("expected 3 due entries, got %d", len(due))
	}

	byDelivery := map[string]ScheduledPush{}
	for _, p := range due {
		byDelivery[p.Delivery] = p
	}
	legacy, ok := byDelivery[DeliveryWebPush]
	if !ok {
		t.Fatalf("entry with no delivery did not default to %q: %+v", DeliveryWebPush, due)
	}
	if string(legacy.CT) != "ct-legacy" || legacy.TGText != "" {
		t.Errorf("legacy entry round-tripped wrong: %+v", legacy)
	}
	tg, ok := byDelivery[DeliveryTelegram]
	if !ok {
		t.Fatalf("missing telegram entry: %+v", due)
	}
	if tg.TGText != "Time to take: Lisinopril" || len(tg.CT) != 0 {
		t.Errorf("telegram entry round-tripped wrong: %+v", tg)
	}
	both, ok := byDelivery[DeliveryBoth]
	if !ok {
		t.Fatalf("missing both entry: %+v", due)
	}
	if string(both.CT) != "ct-both" || both.TGText != "Medication time" {
		t.Errorf("both entry round-tripped wrong: %+v", both)
	}
}

// TestMarkPushSentClearsPayload pins bd med-yor.13: once a scheduled push has
// fired, MarkPushSent must wipe ct/tg_text/tg_callback so Telegram plaintext
// (med name + dose) doesn't linger at rest. Every post-send reader filters on
// sent_at_unix IS NULL, so the emptied row is safe.
func TestMarkPushSentClearsPayload(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-clear", "keen-heron-ghi789", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	past := now.Add(-time.Minute)
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: past, Delivery: DeliveryBoth, CT: []byte("secret-ct"), TGText: "Time to take: Lisinopril", TGCallback: "cb-stem"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}

	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("expected 1 due entry, got %d", len(due))
	}

	if err := r.MarkPushSent(ctx, due[0].ID, now, 0); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}

	var (
		ct         []byte
		tgText     string
		tgCallback string
		sentUnix   sql.NullInt64
	)
	if err := r.db.QueryRowContext(ctx,
		`SELECT ct, tg_text, tg_callback, sent_at_unix FROM scheduled_pushes WHERE id = ?`, due[0].ID).
		Scan(&ct, &tgText, &tgCallback, &sentUnix); err != nil {
		t.Fatalf("read sent row: %v", err)
	}
	if len(ct) != 0 || tgText != "" {
		t.Errorf("sent row still holds content: ct=%q tg_text=%q", ct, tgText)
	}
	// The addressing stays until the retention sweep: a late tap resolves against
	// this row (med-kbpf, MarkPushSent's comment).
	if tgCallback != "cb-stem" {
		t.Errorf("tg_callback = %q, want the stem kept for a late tap", tgCallback)
	}
	if !sentUnix.Valid {
		t.Errorf("sent_at_unix not set after MarkPushSent")
	}
}

// Egress hosts drive the app-document connect-src allowlist; the write path must
// normalize+dedupe (case, whitespace, order) so the persisted list — and thus the
// emitted CSP — is deterministic. An unset account reads back as no hosts, an
// empty write clears to no hosts, and a missing account errors on both sides.
func TestEgressHostsRoundTrip(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	if _, err := r.CreateAccount(ctx, "acc-eg", "egress-sub", []byte("h"), now.Add(time.Hour), now, "", "", ""); err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	// Never set: no hosts, no error.
	got, err := r.EgressHosts(ctx, "acc-eg")
	if err != nil {
		t.Fatalf("EgressHosts (unset): %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("unset account = %v, want no hosts", got)
	}

	// Write with dupes, mixed case, whitespace, and empties → normalized+sorted.
	if err := r.SetEgressHosts(ctx, "acc-eg", []string{"API.OpenAI.com", " fooddb.example.com ", "api.openai.com", "", "api.elevenlabs.io"}); err != nil {
		t.Fatalf("SetEgressHosts: %v", err)
	}
	got, err = r.EgressHosts(ctx, "acc-eg")
	if err != nil {
		t.Fatalf("EgressHosts: %v", err)
	}
	want := []string{"api.elevenlabs.io", "api.openai.com", "fooddb.example.com"}
	if len(got) != len(want) {
		t.Fatalf("hosts = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("hosts = %v, want %v (normalized+deduped+sorted)", got, want)
		}
	}

	// Empty write clears the list back to no hosts (distinct from never-set, same read).
	if err := r.SetEgressHosts(ctx, "acc-eg", nil); err != nil {
		t.Fatalf("SetEgressHosts(nil): %v", err)
	}
	got, err = r.EgressHosts(ctx, "acc-eg")
	if err != nil {
		t.Fatalf("EgressHosts (cleared): %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("cleared account = %v, want no hosts", got)
	}

	// Unknown account errors on both sides.
	if err := r.SetEgressHosts(ctx, "no-such-acc", []string{"x.example.com"}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("SetEgressHosts(unknown) = %v, want sql.ErrNoRows", err)
	}
	if _, err := r.EgressHosts(ctx, "no-such-acc"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("EgressHosts(unknown) = %v, want sql.ErrNoRows", err)
	}
}

// TestReplaceSchedulePreservesRelayRefire pins med-eas.70: a client re-upload
// (ReplaceSchedule) wipes only the account's own client rows and must leave an
// unsent relay_refire row intact, so a pending workout snooze survives the sync.
func TestReplaceSchedulePreservesRelayRefire(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-refire", "keen-heron-ref019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)

	past := now.Add(-time.Minute)
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		// Already due, so only a batch that names its instant replaces it (med-4tkg).
		{FireAt: past, Delivery: DeliveryTelegram, TGText: "client reminder"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule (first): %v", err)
	}
	if err := r.InsertRelayRefire(ctx, acc.ID, past, "workout refire", "w:6:20260720"); err != nil {
		t.Fatalf("InsertRelayRefire: %v", err)
	}

	// A second client upload replaces the batch: the client row is wiped, the
	// relay_refire row survives.
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: past, Delivery: DeliveryTelegram, TGText: "new client reminder", TGCallback: "s:200"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule (second): %v", err)
	}

	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	byText := map[string]ScheduledPush{}
	for _, p := range due {
		byText[p.TGText] = p
	}
	if _, ok := byText["client reminder"]; ok {
		t.Errorf("stale client row survived ReplaceSchedule: %+v", due)
	}
	if _, ok := byText["new client reminder"]; !ok {
		t.Errorf("new client row missing: %+v", due)
	}
	refire, ok := byText["workout refire"]
	if !ok {
		t.Fatalf("relay_refire row wiped by ReplaceSchedule: %+v", due)
	}
	if refire.Delivery != DeliveryTelegram || refire.TGCallback != "w:6:20260720" || len(refire.CT) != 0 {
		t.Errorf("relay_refire round-tripped wrong: %+v", refire)
	}
}

// TestReplaceScheduleKeepsDueStemRows pins med-dmd9: a fenced replace keeps an
// unsent client row that is already due and carries a stem (the client leaves a
// due dose out of its horizon), unless the batch plans the same instant again.
// A due row without a stem is kept too (med-4tkg), future rows are wiped as
// before; a stale fence changes nothing.
func TestReplaceScheduleKeepsDueStemRows(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	acc, err := r.CreateAccount(ctx, "acc-keepdue", "keen-heron-kdu019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)
	if _, err := r.AppendOps(ctx, acc.ID, []OpInput{{RecordTypeTag: "note:n", Nonce: []byte("n"), CT: []byte("c")}, {RecordTypeTag: "note:n", Nonce: []byte("n"), CT: []byte("c")}}, 0, true, now); err != nil {
		t.Fatalf("AppendOps: %v", err)
	}
	slot := now.Add(-5 * time.Second) // T; the PUT lands at T+5s
	snoozeEnd := now.Add(-2 * time.Second)
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: slot, Delivery: DeliveryTelegram, TGText: "Time to take: A, B", TGCallback: "s:100", TGMedIDs: "1,2"},
		{FireAt: snoozeEnd, Delivery: DeliveryTelegram, TGText: "Time to take: C", TGCallback: "s:100", TGMedIDs: "3"},
		{FireAt: slot, Delivery: DeliveryTelegram, TGText: "Low stock"},
		{FireAt: now.Add(time.Hour), Delivery: DeliveryTelegram, TGText: "future", TGCallback: "s:300"},
	}, slot); err != nil {
		t.Fatalf("seed: %v", err)
	}
	texts := func() []string {
		t.Helper()
		due, err := r.DueScheduledPushes(ctx, now.Add(2*time.Hour))
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		var out []string
		for _, p := range due {
			out = append(out, p.TGText)
		}
		return out
	}
	fence := func(seq int64) *ScheduleFence { return &ScheduleFence{BasedOnSeq: seq, Generation: 2} }

	// The PUT without the due slot: all three due rows stay; the future row is
	// wiped.
	next := []ScheduledPushInput{{FireAt: now.Add(2 * time.Hour), Delivery: DeliveryTelegram, TGText: "next", TGCallback: "s:400"}}
	if err := r.ReplaceScheduleFenced(ctx, acc.ID, next, fence(2), true, now); err != nil {
		t.Fatalf("fenced replace: %v", err)
	}
	if got := strings.Join(texts(), "|"); got != "Time to take: A, B|Low stock|Time to take: C|next" {
		t.Fatalf("after replace = %q, want the three due rows kept and the new row", got)
	}

	// A stale fence changes nothing: no delete, no insert.
	if err := r.ReplaceScheduleFenced(ctx, acc.ID, nil, fence(1), true, now); !errors.Is(err, ErrScheduleStale) {
		t.Fatalf("stale replace = %v, want ErrScheduleStale", err)
	}
	if got := strings.Join(texts(), "|"); got != "Time to take: A, B|Low stock|Time to take: C|next" {
		t.Fatalf("after stale replace = %q, want unchanged", got)
	}

	// A batch that plans the slot's instant again replaces the rows kept there,
	// the low-stock one it no longer names too; the snooze-end row at its own
	// time stays.
	replan := []ScheduledPushInput{{FireAt: slot, Delivery: DeliveryTelegram, TGText: "replanned", TGCallback: "s:100", TGMedIDs: "1,2"}}
	if err := r.ReplaceScheduleFenced(ctx, acc.ID, replan, fence(2), true, now); err != nil {
		t.Fatalf("replan replace: %v", err)
	}
	if got := strings.Join(texts(), "|"); got != "replanned|Time to take: C" {
		t.Fatalf("after replan = %q, want the snooze-end row and the replanned row", got)
	}
}

// TestReplaceScheduleKeepsDueStemlessRows pins med-4tkg: an unsent client row
// already due survives a replace without a stem too, and a batch that names its
// instant replaces everything kept there.
func TestReplaceScheduleKeepsDueStemlessRows(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	at := now.Add(-5 * time.Second)
	next := ScheduledPushInput{FireAt: now.Add(2 * time.Hour), CT: []byte("next")}
	push := func(at time.Time, ct string) ScheduledPushInput {
		return ScheduledPushInput{FireAt: at, CT: []byte(ct)}
	}
	stem := func(ct string) ScheduledPushInput {
		return ScheduledPushInput{FireAt: at, CT: []byte(ct), Delivery: DeliveryBoth, TGText: "t", TGCallback: "bp:100"}
	}
	for _, c := range []struct {
		name       string
		seed, put  []ScheduledPushInput
		want, dues string // all unsent rows; those due now
	}{
		{"webpush", []ScheduledPushInput{push(at, "a")}, []ScheduledPushInput{next}, "a|next", "a"},
		{"telegram", []ScheduledPushInput{{FireAt: at, CT: []byte("a"), Delivery: DeliveryTelegram, TGText: "t"}}, []ScheduledPushInput{next}, "a|next", "a"},
		{"both", []ScheduledPushInput{{FireAt: at, CT: []byte("a"), Delivery: DeliveryBoth, TGText: "t"}}, []ScheduledPushInput{next}, "a|next", "a"},
		{"due this very second", []ScheduledPushInput{push(now, "a")}, nil, "a", "a"},
		{"unlisted future row goes", []ScheduledPushInput{push(now.Add(time.Second), "a")}, []ScheduledPushInput{next}, "next", ""},
		{"empty PUT", []ScheduledPushInput{push(at, "a"), push(now.Add(time.Hour), "b")}, nil, "a", "a"},
		{"two at one instant, neither named", []ScheduledPushInput{push(at, "a"), push(at, "b")}, []ScheduledPushInput{next}, "a|b|next", "a|b"},
		{"two at one instant, one named", []ScheduledPushInput{push(at, "a"), push(at, "b")}, []ScheduledPushInput{push(at, "a2")}, "a2", "a2"},
		{"two named again", []ScheduledPushInput{push(at, "a"), push(at, "b")}, []ScheduledPushInput{push(at, "a2"), push(at, "b2")}, "a2|b2", "a2|b2"},
		{"another due instant stays", []ScheduledPushInput{push(at, "a"), push(at.Add(time.Second), "b")}, []ScheduledPushInput{push(at, "a2")}, "a2|b", "a2|b"},
		// The delivery switched between the two uploads.
		{"push only, then both", []ScheduledPushInput{push(at, "a")}, []ScheduledPushInput{stem("a2")}, "a2", "a2"},
		{"both, then push only", []ScheduledPushInput{stem("a")}, []ScheduledPushInput{push(at, "a2")}, "a2", "a2"},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := setupRepo(t)
			ctx := t.Context()
			acc, err := r.CreateAccount(ctx, "acc-stemless", "keen-heron-sls019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
			if err != nil {
				t.Fatalf("CreateAccount: %v", err)
			}
			linkTestBot(t, r, acc.ID)
			if err := r.ReplaceSchedule(ctx, acc.ID, c.seed, at.Add(-time.Minute)); err != nil {
				t.Fatalf("seed: %v", err)
			}
			if err := r.ReplaceSchedule(ctx, acc.ID, c.put, now); err != nil {
				t.Fatalf("replace: %v", err)
			}
			rows := func(until time.Time) string {
				due, err := r.DueScheduledPushes(ctx, until)
				if err != nil {
					t.Fatalf("DueScheduledPushes: %v", err)
				}
				var out []string
				for _, p := range due {
					out = append(out, string(p.CT))
				}
				return strings.Join(out, "|")
			}
			if got := rows(now.Add(3 * time.Hour)); got != c.want {
				t.Errorf("unsent rows = %q, want %q", got, c.want)
			}
			if got := rows(now); got != c.dues {
				t.Errorf("due rows = %q, want %q", got, c.dues)
			}
		})
	}
}

// med-dmd9 rules C and D at the store: CancelClientPushes drops a stem's unsent
// client rows at any fire time and nothing else; RetargetDueClientPush narrows
// only the stem's due unsent client rows.
func TestCancelAndRetargetClientPushes(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	acc, err := r.CreateAccount(ctx, "acc-clientrows", "keen-heron-clr019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: now.Add(-time.Second), Delivery: DeliveryTelegram, TGText: "due", TGCallback: "s:100", TGMedIDs: "1,2"},
		{FireAt: now.Add(time.Hour), Delivery: DeliveryTelegram, TGText: "snooze end", TGCallback: "s:100", TGMedIDs: "1"},
		{FireAt: now.Add(-time.Second), Delivery: DeliveryTelegram, TGText: "other", TGCallback: "s:200", TGMedIDs: "5"},
	}, now); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := r.RescheduleRelayRefire(ctx, acc.ID, now.Add(time.Hour), "refire", "s:100", "1,2", 0); err != nil {
		t.Fatalf("RescheduleRelayRefire: %v", err)
	}
	rows := func() map[string]ScheduledPush {
		t.Helper()
		due, err := r.DueScheduledPushes(ctx, now.Add(2*time.Hour))
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		out := map[string]ScheduledPush{}
		for _, p := range due {
			out[p.Origin+"/"+p.TGCallback+"/"+p.FireAt.Format(time.RFC3339)] = p
		}
		return out
	}
	key := func(origin, stem string, at time.Time) string { return origin + "/" + stem + "/" + at.Format(time.RFC3339) }

	if err := r.RetargetDueClientPush(ctx, acc.ID, "s:100", "Time to take: B", "2", now); err != nil {
		t.Fatalf("RetargetDueClientPush: %v", err)
	}
	got := rows()
	if p := got[key(PushOriginClient, "s:100", now.Add(-time.Second))]; p.TGMedIDs != "2" || p.TGText != "Time to take: B" {
		t.Errorf("due row = %+v, want narrowed to 2", p)
	}
	if p := got[key(PushOriginClient, "s:100", now.Add(time.Hour))]; p.TGMedIDs != "1" || p.TGText != "snooze end" {
		t.Errorf("future snooze-end row = %+v, want untouched", p)
	}
	if p := got[key(PushOriginRelayRefire, "s:100", now.Add(time.Hour))]; p.TGMedIDs != "1,2" {
		t.Errorf("relay row = %+v, want untouched by the client retarget", p)
	}

	// Up to now: the due row goes, the later snooze-end row stays.
	if err := r.CancelClientPushes(ctx, acc.ID, "s:100", now); err != nil {
		t.Fatalf("CancelClientPushes: %v", err)
	}
	got = rows()
	if len(got) != 3 {
		t.Fatalf("after cancel = %v, want the snooze-end row, the s:200 client row and the relay row", got)
	}
	if _, ok := got[key(PushOriginClient, "s:100", now.Add(time.Hour))]; !ok {
		t.Errorf("cancel dropped the later snooze-end row: %v", got)
	}
	if _, ok := got[key(PushOriginClient, "s:200", now.Add(-time.Second))]; !ok {
		t.Errorf("cancel touched another stem: %v", got)
	}
	if _, ok := got[key(PushOriginRelayRefire, "s:100", now.Add(time.Hour))]; !ok {
		t.Errorf("cancel touched the relay row: %v", got)
	}
}

// TestCancelRelayRefire pins med-eas.70: a workout skip cancels only matching
// unsent refires — not sent ones, not other callbacks, not other accounts.
func TestCancelRelayRefire(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-cancel", "keen-heron-can019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	past := now.Add(-time.Minute)
	if err := r.InsertRelayRefire(ctx, acc.ID, past, "snooze A", "w:6:20260720"); err != nil {
		t.Fatalf("InsertRelayRefire A: %v", err)
	}
	if err := r.InsertRelayRefire(ctx, acc.ID, past, "snooze B", "w:7:20260720"); err != nil {
		t.Fatalf("InsertRelayRefire B: %v", err)
	}

	// Cancelling a non-matching callback removes nothing.
	if n, err := r.CancelRelayRefire(ctx, acc.ID, "w:999:20260720"); err != nil || n != 0 {
		t.Fatalf("CancelRelayRefire(non-match) = %d, %v; want 0, nil", n, err)
	}
	// Cancelling the matching callback removes exactly one.
	if n, err := r.CancelRelayRefire(ctx, acc.ID, "w:6:20260720"); err != nil || n != 1 {
		t.Fatalf("CancelRelayRefire(match) = %d, %v; want 1, nil", n, err)
	}

	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 || due[0].TGCallback != "w:7:20260720" {
		t.Fatalf("after cancel, due = %+v; want only w:7 refire", due)
	}

	// A sent refire is never cancelled.
	if err := r.MarkPushSent(ctx, due[0].ID, now, 0); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}
	if n, err := r.CancelRelayRefire(ctx, acc.ID, "w:7:20260720"); err != nil || n != 0 {
		t.Fatalf("CancelRelayRefire(sent) = %d, %v; want 0, nil", n, err)
	}
}

// TestRescheduleRelayRefire pins med-eas.70: re-snoozing the same workout session
// supersedes the pending refire (cancel + insert in one transaction) rather than
// stacking a second pending row — so two snooze taps leave exactly one delivery.
func TestRescheduleRelayRefire(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-resched", "keen-heron-res019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)

	past := now.Add(-time.Minute)
	if err := r.RescheduleRelayRefire(ctx, acc.ID, past, "snooze 1h", "w:6:20260720", "", 111); err != nil {
		t.Fatalf("RescheduleRelayRefire (first): %v", err)
	}
	// Re-snooze the same session: the first refire is superseded, not stacked.
	if err := r.RescheduleRelayRefire(ctx, acc.ID, past, "snooze 2h", "w:6:20260720", "", 222); err != nil {
		t.Fatalf("RescheduleRelayRefire (second): %v", err)
	}

	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 {
		t.Fatalf("after re-snooze, due = %+v; want exactly one refire row", due)
	}
	if due[0].TGText != "snooze 2h" || due[0].TGCallback != "w:6:20260720" || len(due[0].CT) != 0 {
		t.Errorf("refire not superseded correctly: %+v", due[0])
	}
	// med-eas.79: supersedes_message_id threads out via DueScheduledPushes.
	if due[0].SupersedesMessageID != 222 {
		t.Errorf("SupersedesMessageID = %d; want 222 (prior TG message to delete)", due[0].SupersedesMessageID)
	}

	// med-eas.79: a delayed tap from an OLDER message (lower id) must not regress
	// the pending supersedes below the newer one already queued — else the next
	// re-fire would delete an already-gone message and orphan the live one.
	if err := r.RescheduleRelayRefire(ctx, acc.ID, past, "late tap", "w:6:20260720", "", 100); err != nil {
		t.Fatalf("RescheduleRelayRefire (regress): %v", err)
	}
	due, err = r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes (after regress): %v", err)
	}
	if len(due) != 1 || due[0].SupersedesMessageID != 222 {
		t.Fatalf("after older-tap reschedule, supersedes must stay 222, got %+v", due)
	}

	// A client-uploaded (ReplaceSchedule) row carries the DEFAULT 0 — nothing to delete.
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: past, Delivery: DeliveryTelegram, TGText: "orig", TGCallback: "s:9:20260720"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}
	due, err = r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes (after ReplaceSchedule): %v", err)
	}
	for _, p := range due {
		if p.TGCallback == "s:9:20260720" && p.SupersedesMessageID != 0 {
			t.Errorf("client row SupersedesMessageID = %d; want 0 (DEFAULT)", p.SupersedesMessageID)
		}
	}
}

// med-inf4.14: an undo's ensure inserts a re-fire only when none is pending. A
// row armed before it (the relay's send, a Telegram Snooze tap racing the undo)
// keeps its fire time and supersedes id; only the identity is retargeted.
func TestEnsureRelayRefire(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()
	acc, err := r.CreateAccount(ctx, "acc-ensure", "keen-heron-ens014", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)
	past := now.Add(-time.Minute)

	// No pending row: inserted at fireAt, relay-origin, Telegram, supersedes 0.
	if inserted, err := r.EnsureRelayRefire(ctx, acc.ID, "s:100", "Time to take: Zinc", "9", past); err != nil || !inserted {
		t.Fatalf("EnsureRelayRefire (none pending) = %v, %v; want inserted", inserted, err)
	}
	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil || len(due) != 1 || due[0].Origin != PushOriginRelayRefire || due[0].Delivery != DeliveryTelegram ||
		due[0].TGMedIDs != "9" || due[0].TGText != "Time to take: Zinc" || due[0].SupersedesMessageID != 0 || !due[0].FireAt.Equal(past.Truncate(time.Second)) {
		t.Fatalf("ensured row = %+v, %v", due, err)
	}

	// A row armed concurrently: retargeted, never replaced.
	if err := r.RescheduleRelayRefire(ctx, acc.ID, past.Add(-time.Minute), "snoozed", "s:200", "2", 77); err != nil {
		t.Fatalf("RescheduleRelayRefire: %v", err)
	}
	if inserted, err := r.EnsureRelayRefire(ctx, acc.ID, "s:200", "Time to take: Iron, Zinc", "2,9", now.Add(time.Hour)); err != nil || inserted {
		t.Fatalf("EnsureRelayRefire (pending) = %v, %v; want retargeted", inserted, err)
	}
	if due, err = r.DueScheduledPushes(ctx, now); err != nil || len(due) != 2 {
		t.Fatalf("after ensure on a pending row: %+v, %v; want 2 rows", due, err)
	}
	for _, p := range due {
		if p.TGCallback == "s:200" && (p.TGMedIDs != "2,9" || p.SupersedesMessageID != 77 || !p.FireAt.Equal(past.Add(-time.Minute).Truncate(time.Second))) {
			t.Errorf("pending row not kept in place: %+v", p)
		}
	}
}

// med-eas.79: a pending relay re-fire's supersedes id belongs to the chat that
// was linked when it was scheduled. On a bot relink (UpsertBot) or new /start
// (LinkChat) the chat id-space changes, so the pending re-fire must be cleared —
// otherwise the max-preserve compare in RescheduleRelayRefire could mix ids from
// two chats and delete the wrong message.
func TestRelayRefiresClearedOnChatRelink(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-relink", "keen-heron-rel019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	scheduleRefire := func() {
		t.Helper()
		if err := r.RescheduleRelayRefire(ctx, acc.ID, now.Add(-time.Minute), "snooze", "s:9:20260720", "", 5000); err != nil {
			t.Fatalf("RescheduleRelayRefire: %v", err)
		}
	}
	pendingRefires := func() int {
		t.Helper()
		due, err := r.DueScheduledPushes(ctx, now)
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		return len(due)
	}

	bot := TGBot{AccountID: acc.ID, BotID: 1, BotUsername: "b", TokenCT: []byte("x"), TokenNonce: []byte("y"), Kind: "byo", WebhookSecret: "s", CreatedAt: now}
	if err := r.UpsertBot(ctx, bot); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	// LinkChat clears the pending re-fire from the prior chat.
	scheduleRefire()
	if got := pendingRefires(); got != 1 {
		t.Fatalf("before LinkChat, pending re-fires = %d; want 1", got)
	}
	if err := r.LinkChat(ctx, acc.ID, "s", 42, now); err != nil {
		t.Fatalf("LinkChat: %v", err)
	}
	if got := pendingRefires(); got != 0 {
		t.Fatalf("LinkChat did not clear pending re-fires: got %d, want 0", got)
	}

	// UpsertBot (relink) clears too.
	scheduleRefire()
	if got := pendingRefires(); got != 1 {
		t.Fatalf("before relink UpsertBot, pending re-fires = %d; want 1", got)
	}
	if err := r.UpsertBot(ctx, bot); err != nil {
		t.Fatalf("UpsertBot (relink): %v", err)
	}
	if got := pendingRefires(); got != 0 {
		t.Fatalf("UpsertBot relink did not clear pending re-fires: got %d, want 0", got)
	}

	// med-r3dm: a SENT row's tg_message_id outlives the relink for 48h and feeds
	// the same cross-chat compare through LastReminderMessageID — an in-app cancel
	// would hand DeleteReminder an old chat's id and delete whatever the NEW chat
	// has at that number. The relink must zero it too.
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: now.Add(-time.Minute), Delivery: DeliveryTelegram, TGText: "Time to take", TGCallback: "s:9:20260720"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}
	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil || len(due) != 1 {
		t.Fatalf("DueScheduledPushes = %+v, %v; want the seeded row", due, err)
	}
	if err := r.MarkPushSent(ctx, due[0].ID, now, 5000); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}
	if id, err := r.LastReminderMessageID(ctx, acc.ID, "s:9:20260720"); err != nil || id != 5000 {
		t.Fatalf("before relink, LastReminderMessageID = %d, %v; want 5000", id, err)
	}
	if err := r.LinkChat(ctx, acc.ID, "s", 43, now); err != nil {
		t.Fatalf("LinkChat (new chat): %v", err)
	}
	if id, err := r.LastReminderMessageID(ctx, acc.ID, "s:9:20260720"); err != nil || id != 0 {
		t.Fatalf("relink left a prior chat's message id on file: got %d, %v; want 0", id, err)
	}

	// A repeat /start in the SAME chat is not a relink: the message-id space is
	// unchanged, so the live reminder stays deletable and the nag chain survives.
	if err := r.MarkPushSent(ctx, due[0].ID, now, 6000); err != nil {
		t.Fatalf("MarkPushSent (re-stamp): %v", err)
	}
	scheduleRefire()
	if err := r.LinkChat(ctx, acc.ID, "s", 43, now); err != nil {
		t.Fatalf("LinkChat (same chat): %v", err)
	}
	if id, err := r.LastReminderMessageID(ctx, acc.ID, "s:9:20260720"); err != nil || id != 6000 {
		t.Fatalf("repeat /start in the same chat dropped the message id: got %d, %v; want 6000", id, err)
	}
	if got := pendingRefires(); got != 1 {
		t.Fatalf("repeat /start in the same chat cleared the nag chain: pending re-fires = %d, want 1", got)
	}

	// med-xmo1: any other chat is refused, and the chain and message id stay.
	if err := r.LinkChat(ctx, acc.ID, "s", 44, now); !errors.Is(err, ErrChatLinkedElsewhere) {
		t.Fatalf("LinkChat (another chat) = %v, want ErrChatLinkedElsewhere", err)
	}
	if id, err := r.LastReminderMessageID(ctx, acc.ID, "s:9:20260720"); err != nil || id != 6000 {
		t.Fatalf("refused link dropped the message id: got %d, %v; want 6000", id, err)
	}
	if got := pendingRefires(); got != 1 {
		t.Fatalf("refused link cleared the nag chain: pending re-fires = %d, want 1", got)
	}
	if err := r.LinkChat(ctx, "no-such-account", "s", 44, now); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("LinkChat without a bot = %v, want sql.ErrNoRows", err)
	}

	// A new setup has its own secret: a /start of the earlier setup links nothing.
	bot.WebhookSecret = "s2"
	if err := r.UpsertBot(ctx, bot); err != nil {
		t.Fatalf("UpsertBot (new setup): %v", err)
	}
	if err := r.LinkChat(ctx, acc.ID, "s", 43, now); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("LinkChat with the earlier setup's secret = %v, want sql.ErrNoRows", err)
	}
	if got, err := r.BotByAccount(ctx, acc.ID); err != nil || got.ChatID != nil {
		t.Fatalf("new setup = %+v, %v; want no chat linked", got, err)
	}
}

// Of several first /starts at once exactly one chat is linked; the rest are refused.
func TestLinkChatConcurrentFirstLink(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()
	acc, err := r.CreateAccount(ctx, "acc-firstlink", "keen-heron-fst019", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	if err := r.UpsertBot(ctx, TGBot{AccountID: acc.ID, BotID: 1, BotUsername: "b", TokenCT: []byte("x"), TokenNonce: []byte("y"), Kind: "byo", WebhookSecret: "s", CreatedAt: now}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}
	const chats = 8
	errs := make([]error, chats)
	var wg sync.WaitGroup
	for i := range chats {
		wg.Go(func() { errs[i] = r.LinkChat(ctx, acc.ID, "s", int64(100+i), now) })
	}
	wg.Wait()
	winner := int64(0)
	for i, err := range errs {
		switch {
		case err == nil && winner == 0:
			winner = int64(100 + i)
		case !errors.Is(err, ErrChatLinkedElsewhere):
			t.Fatalf("chat %d: err = %v, winner so far %d; want one link, the rest refused", 100+i, err, winner)
		}
	}
	bot, err := r.BotByAccount(ctx, acc.ID)
	if err != nil || winner == 0 || bot.ChatID == nil || *bot.ChatID != winner {
		t.Fatalf("linked bot = %+v, %v; want chat %d", bot, err, winner)
	}
}

// TestAccountsNeedingStaleSyncWarning_EmptyQueue pins bd med-2lx: the dry-queue
// safety net must fire for an account whose queue has gone FULLY dry — the state
// that stranded a production account for 5 days — while staying quiet for
// accounts that never asked for reminders, that still have a live horizon, or
// that have no enabled subscription to warn through. Sync recency is
// deliberately NOT part of the predicate: every account here synced at `now`.
// Every row here keeps last_schedule_unix NULL (scrubbed after setup): this is
// the pre-med-ei2 legacy branch, byte-for-byte.
func TestAccountsNeedingStaleSyncWarning_EmptyQueue(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()
	const dryWithin = 120 * time.Hour
	const cooldown = 24 * time.Hour

	// mkAccount creates an account, gives it a sync_state row dated `now` (so no
	// stale-sync gate could ever explain a warning), and a push subscription.
	mkAccount := func(id, subdomain string) string {
		t.Helper()
		acc, err := r.CreateAccount(ctx, id, subdomain, []byte("hash"), now.Add(time.Hour), now, "", "", "")
		if err != nil {
			t.Fatalf("CreateAccount(%s): %v", id, err)
		}
		if _, err := r.ListOps(ctx, acc.ID, 0, 10, now); err != nil {
			t.Fatalf("ListOps(%s): %v", id, err)
		}
		if err := r.UpsertPushSubscription(ctx, acc.ID, "https://push.example/"+id, "p256dh", "auth", now); err != nil {
			t.Fatalf("UpsertPushSubscription(%s): %v", id, err)
		}
		return acc.ID
	}
	// drainQueue queues one entry firing at fireAt and marks it sent, leaving
	// ZERO unsent rows — an account that used reminders and whose horizon has
	// run out (recently, or long ago).
	drainQueue := func(accountID string, fireAt time.Time) {
		t.Helper()
		if err := r.ReplaceSchedule(ctx, accountID, []ScheduledPushInput{
			{FireAt: fireAt, Delivery: DeliveryTelegram, TGText: "Time to take: X"},
		}, now); err != nil {
			t.Fatalf("ReplaceSchedule(%s): %v", accountID, err)
		}
		due, err := r.DueScheduledPushes(ctx, now)
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		for _, p := range due {
			if p.AccountID != accountID {
				continue
			}
			if err := r.MarkPushSent(ctx, p.ID, now, 0); err != nil {
				t.Fatalf("MarkPushSent(%s): %v", accountID, err)
			}
		}
	}

	dry := mkAccount("acc-dry", "keen-heron-dry001")
	drainQueue(dry, now.Add(-time.Minute))

	never := mkAccount("acc-never", "keen-heron-nev002") // never scheduled anything

	live := mkAccount("acc-live", "keen-heron-liv003")
	if err := r.ReplaceSchedule(ctx, live, []ScheduledPushInput{
		{FireAt: now.Add(dryWithin + 48*time.Hour), Delivery: DeliveryTelegram, TGText: "Time to take: Y"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule(live): %v", err)
	}

	// Reminders switched OFF a month ago: ReplaceSchedule wiped the unsent rows
	// and left the sent history, which looks identical to a rotted horizon. The
	// backward window is what stops that account being nagged daily forever.
	off := mkAccount("acc-off", "keen-heron-off005")
	drainQueue(off, now.Add(-30*24*time.Hour))

	nosub := mkAccount("acc-nosub", "keen-heron-nos004")
	drainQueue(nosub, now.Add(-time.Minute))
	if err := r.Disable(ctx, "https://push.example/acc-nosub"); err != nil {
		t.Fatalf("Disable: %v", err)
	}

	// med-ei2: ReplaceSchedule now stamps the sync_state upload signal, but
	// this test pins the LEGACY (NULL) branch — pre-migration rows that never
	// saw a schedule PUT. Scrub the stamps the setup above wrote.
	if _, err := r.db.ExecContext(ctx, `UPDATE sync_state SET last_schedule_unix = NULL, last_schedule_empty = NULL`); err != nil {
		t.Fatalf("scrub schedule upload signal: %v", err)
	}

	warned := func(at time.Time) map[string]bool {
		t.Helper()
		ids, err := r.AccountsNeedingStaleSyncWarning(ctx, at, dryWithin, cooldown)
		if err != nil {
			t.Fatalf("AccountsNeedingStaleSyncWarning: %v", err)
		}
		set := map[string]bool{}
		for _, id := range ids {
			set[id] = true
		}
		return set
	}

	got := warned(now)
	if !got[dry] {
		t.Errorf("empty-queue account not warned — the med-2lx regression is back: %v", got)
	}
	for _, id := range []string{never, live, off, nosub} {
		if got[id] {
			t.Errorf("account %s must not be warned: %v", id, got)
		}
	}

	// Cooldown still holds: warned once, silent until it elapses.
	if err := r.MarkStaleSyncWarned(ctx, dry, now); err != nil {
		t.Fatalf("MarkStaleSyncWarned: %v", err)
	}
	if warned(now.Add(time.Hour))[dry] {
		t.Errorf("re-warned inside the cooldown")
	}
	if !warned(now.Add(cooldown + time.Hour))[dry] {
		t.Errorf("not re-warned after the cooldown elapsed")
	}
}

// TestAccountsNeedingStaleSyncWarning_ScheduleUploadSignal pins bd med-ei2:
// the sync_state upload signal separates 'reminders deliberately off' from
// 'browser stopped re-uploading'. A last PUT that was EMPTY is deliberately
// off — never warned, however stale; a last PUT that carried entries with a
// stale stamp and a dry queue is a rotted horizon — warned, even outside the
// med-2lx backward window.
func TestAccountsNeedingStaleSyncWarning_ScheduleUploadSignal(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Second)
	const dryWithin = 120 * time.Hour
	const cooldown = 24 * time.Hour

	mkAccount := func(id, subdomain string) string {
		t.Helper()
		acc, err := r.CreateAccount(ctx, id, subdomain, []byte("hash"), now.Add(time.Hour), now, "", "", "")
		if err != nil {
			t.Fatalf("CreateAccount(%s): %v", id, err)
		}
		if _, err := r.ListOps(ctx, acc.ID, 0, 10, now); err != nil {
			t.Fatalf("ListOps(%s): %v", id, err)
		}
		if err := r.UpsertPushSubscription(ctx, acc.ID, "https://push.example/"+id, "p256dh", "auth", now); err != nil {
			t.Fatalf("UpsertPushSubscription(%s): %v", id, err)
		}
		return acc.ID
	}
	// drainQueue uploads one entry firing at fireAt with the PUT itself
	// stamped at stamp, then marks everything sent: an empty queue whose
	// last schedule upload was `stamp`.
	drainQueue := func(accountID string, fireAt, stamp time.Time) {
		t.Helper()
		if err := r.ReplaceSchedule(ctx, accountID, []ScheduledPushInput{
			{FireAt: fireAt, Delivery: DeliveryTelegram, TGText: "Time to take: X"},
		}, stamp); err != nil {
			t.Fatalf("ReplaceSchedule(%s): %v", accountID, err)
		}
		due, err := r.DueScheduledPushes(ctx, now)
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		for _, p := range due {
			if p.AccountID != accountID {
				continue
			}
			if err := r.MarkPushSent(ctx, p.ID, now, 0); err != nil {
				t.Fatalf("MarkPushSent(%s): %v", accountID, err)
			}
		}
	}

	// Reminders switched OFF just now: one entry fired a minute ago, then an
	// empty replace-all (the med-2lx `dry` shape plus the off upload — legacy
	// warns on the shape alone): silent.
	offFresh := mkAccount("acc-off-fresh", "keen-heron-eof006")
	drainQueue(offFresh, now.Add(-time.Minute), now)
	if err := r.ReplaceSchedule(ctx, offFresh, nil, now); err != nil {
		t.Fatalf("ReplaceSchedule(offFresh, empty): %v", err)
	}

	// Reminders switched OFF a month ago and the app abandoned since: sent
	// history on file, last PUT empty and stale. The send-back case — nagging
	// here is exactly what the bead exists to stop: silent.
	abandonedOff := mkAccount("acc-abandoned-off", "keen-heron-eao011")
	drainQueue(abandonedOff, now.Add(-30*24*time.Hour), now.Add(-30*24*time.Hour))
	if err := r.ReplaceSchedule(ctx, abandonedOff, nil, now.Add(-30*24*time.Hour)); err != nil {
		t.Fatalf("ReplaceSchedule(abandonedOff, empty): %v", err)
	}

	// Rotted horizon outside the legacy window: nothing uploaded for a month,
	// last trace a month old (the med-2lx `off` shape — legacy stays silent).
	// The stale stamp says the browser is gone: warned.
	rottedOld := mkAccount("acc-rotted-old", "keen-heron-ero007")
	drainQueue(rottedOld, now.Add(-30*24*time.Hour), now.Add(-30*24*time.Hour))

	// Rotted horizon, last reminder just fired: horizon uploaded a month ago,
	// final entry fired a minute ago, no re-upload since: warned.
	rottedRecent := mkAccount("acc-rotted-recent", "keen-heron-err008")
	drainQueue(rottedRecent, now.Add(-time.Minute), now.Add(-30*24*time.Hour))

	// Active client, short horizon: latest unsent entry an hour out, uploaded
	// just now. The client extends it on the next unlock: silent. (Legacy
	// warns here — forward-dry plus a recent trace.)
	activeShort := mkAccount("acc-active-short", "keen-heron-eas009")
	if err := r.ReplaceSchedule(ctx, activeShort, []ScheduledPushInput{
		{FireAt: now.Add(time.Hour), Delivery: DeliveryTelegram, TGText: "Time to take: Y"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule(activeShort): %v", err)
	}

	// Never scheduled anything, last (empty) upload a month ago: an abandoned
	// account that never wanted reminders is not waiting on a horizon: silent.
	neverStale := mkAccount("acc-never-stale", "keen-heron-ens010")
	if err := r.ReplaceSchedule(ctx, neverStale, nil, now.Add(-30*24*time.Hour)); err != nil {
		t.Fatalf("ReplaceSchedule(neverStale): %v", err)
	}

	ids, err := r.AccountsNeedingStaleSyncWarning(ctx, now, dryWithin, cooldown)
	if err != nil {
		t.Fatalf("AccountsNeedingStaleSyncWarning: %v", err)
	}
	got := map[string]bool{}
	for _, id := range ids {
		got[id] = true
	}
	for _, id := range []string{rottedOld, rottedRecent} {
		if !got[id] {
			t.Errorf("rotted account %s not warned: %v", id, got)
		}
	}
	for _, id := range []string{offFresh, abandonedOff, activeShort, neverStale} {
		if got[id] {
			t.Errorf("account %s must not be warned: %v", id, got)
		}
	}

	// The stamp is the PUT instant and the flag records whether the batch was
	// empty, and the upsert leaves the other sync_state columns alone
	// (rottedRecent synced at `now` but last uploaded a month ago).
	var sched, empty, sync sql.NullInt64
	if err := r.db.QueryRowContext(ctx,
		`SELECT last_schedule_unix, last_schedule_empty, last_sync_unix FROM sync_state WHERE account_id = ?`, rottedRecent).Scan(&sched, &empty, &sync); err != nil {
		t.Fatalf("read sync_state: %v", err)
	}
	if !sched.Valid || sched.Int64 != now.Add(-30*24*time.Hour).Unix() {
		t.Errorf("last_schedule_unix = %+v, want the month-old PUT instant", sched)
	}
	if !empty.Valid || empty.Int64 != 0 {
		t.Errorf("last_schedule_empty = %+v, want 0 (last PUT carried entries)", empty)
	}
	if !sync.Valid || sync.Int64 != now.Unix() {
		t.Errorf("last_sync_unix = %+v, want it untouched at %d", sync, now.Unix())
	}
	if err := r.db.QueryRowContext(ctx,
		`SELECT last_schedule_unix, last_schedule_empty FROM sync_state WHERE account_id = ?`, abandonedOff).Scan(&sched, &empty); err != nil {
		t.Fatalf("read sync_state(abandonedOff): %v", err)
	}
	if !sched.Valid || sched.Int64 != now.Add(-30*24*time.Hour).Unix() {
		t.Errorf("empty-batch last_schedule_unix = %+v, want the PUT stamped", sched)
	}
	if !empty.Valid || empty.Int64 != 1 {
		t.Errorf("empty-batch last_schedule_empty = %+v, want 1", empty)
	}
}

// TestMedIDsForMessage pins med-4j49: when a slot holds a sent reminder and a
// newer future row (a snooze-end reminder) naming different doses, the tapped
// message's own row answers, not the newest row for the callback.
func TestMedIDsForMessage(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-msgids", "keen-heron-msg021", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: now.Add(-time.Minute), Delivery: DeliveryTelegram, TGText: "t", TGCallback: "s:1767225600", TGMedIDs: "2,9"},
		{FireAt: now.Add(10 * time.Minute), Delivery: DeliveryTelegram, TGText: "t", TGCallback: "s:1767225600", TGMedIDs: "2"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}
	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil || len(due) != 1 {
		t.Fatalf("DueScheduledPushes = %+v, %v; want the one past row", due, err)
	}
	if err := r.MarkPushSent(ctx, due[0].ID, now, 41); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}
	if ids, err := r.MedIDsForMessage(ctx, acc.ID, "s:1767225600", 41); err != nil || ids != "2,9" {
		t.Fatalf("MedIDsForMessage(41) = %q, %v; want \"2,9\"", ids, err)
	}
	if ids, err := r.MedIDsForMessage(ctx, acc.ID, "s:1767225600", 42); err != nil || ids != "" {
		t.Fatalf("MedIDsForMessage(unknown message) = %q, %v; want \"\"", ids, err)
	}
	// A confirmed message keeps what it named, and is never handed out for
	// deletion; a new chat, the 48 h sweep and an unlink each drop it.
	if err := r.ForgetSentMessage(ctx, acc.ID, "s:1767225600", 41); err != nil {
		t.Fatalf("ForgetSentMessage: %v", err)
	}
	if ids, err := r.MedIDsForMessage(ctx, acc.ID, "s:1767225600", 41); err != nil || ids != "2,9" {
		t.Fatalf("MedIDsForMessage(confirmed 41) = %q, %v; want \"2,9\"", ids, err)
	}
	if id, err := r.LastReminderMessageID(ctx, acc.ID, "s:1767225600"); err != nil || id != 0 {
		t.Fatalf("LastReminderMessageID(confirmed) = %d, %v; want 0", id, err)
	}
	kept := func() (id int64) {
		t.Helper()
		if err := r.db.QueryRowContext(ctx, `SELECT tg_message_id FROM scheduled_pushes WHERE id = ?`, due[0].ID).Scan(&id); err != nil {
			t.Fatalf("read tg_message_id: %v", err)
		}
		return id
	}
	for name, end := range map[string]func() error{
		"a new chat": func() error { return r.ClearRelayRefires(ctx, acc.ID) },
		"the 48 h sweep": func() error {
			_, err := r.ScrubSentPushIdentity(ctx, now.Add(time.Hour))
			return err
		},
		"an unlink": func() error { return r.DeleteBot(ctx, acc.ID) },
	} {
		if _, err := r.db.ExecContext(ctx, `UPDATE scheduled_pushes SET tg_message_id = -41 WHERE id = ?`, due[0].ID); err != nil {
			t.Fatalf("seed the confirmed id: %v", err)
		}
		if err := end(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if id := kept(); id != 0 {
			t.Errorf("tg_message_id after %s = %d, want 0", name, id)
		}
	}
}

// TestScheduledPushMedIDs pins med-kbpf: the med identity a client uploads on a
// reminder row reaches the relay, is copied down the re-fire chain, is readable
// back by its callback stem while the chain is live, and is wiped on send with
// the rest of the Telegram plaintext.
func TestScheduledPushMedIDs(t *testing.T) {
	r := setupRepo(t)
	ctx := context.Background()
	now := time.Now().UTC()

	acc, err := r.CreateAccount(ctx, "acc-medids", "keen-heron-can021", []byte("hash"), now.Add(time.Hour), now, "", "", "")
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	linkTestBot(t, r, acc.ID)

	past := now.Add(-time.Minute)
	if err := r.ReplaceSchedule(ctx, acc.ID, []ScheduledPushInput{
		{FireAt: past, Delivery: DeliveryTelegram, TGText: "Time to take (2)", TGCallback: "s:1767225600", TGMedIDs: "2,9"},
	}, now); err != nil {
		t.Fatalf("ReplaceSchedule: %v", err)
	}

	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 || due[0].TGMedIDs != "2,9" {
		t.Fatalf("due = %+v, want one row carrying tg_med_ids 2,9", due)
	}

	// The relay chains the next re-fire from the row it just sent: identity rides along.
	if err := r.RescheduleRelayRefire(ctx, acc.ID, past, due[0].TGText, due[0].TGCallback, due[0].TGMedIDs, 7); err != nil {
		t.Fatalf("RescheduleRelayRefire: %v", err)
	}
	if err := r.MarkPushSent(ctx, due[0].ID, now, 7); err != nil {
		t.Fatalf("MarkPushSent: %v", err)
	}
	// The sent row answers a tap on its message.
	if ids, err := r.MedIDsForMessage(ctx, acc.ID, "s:1767225600", 7); err != nil || ids != "2,9" {
		t.Fatalf("MedIDsForMessage after send = %q, %v; want \"2,9\", nil", ids, err)
	}
	refires, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes (refire): %v", err)
	}
	if len(refires) != 1 || refires[0].TGMedIDs != "2,9" {
		t.Fatalf("re-fire = %+v, want one row carrying 2,9", refires)
	}
	if err := r.MarkPushSent(ctx, refires[0].ID, now, 8); err != nil {
		t.Fatalf("MarkPushSent (refire): %v", err)
	}
	// The chain has ended, but the sent rows still answer a late tap — the 48h
	// window that replaces the old slotmeds retention.
	if ids, err := r.MedIDsForMessage(ctx, acc.ID, "s:1767225600", 8); err != nil || ids != "2,9" {
		t.Fatalf("MedIDsForMessage after the chain ends = %q, %v; want \"2,9\", nil", ids, err)
	}

	// A row still inside the window keeps its addressing; past it, the sweep
	// drops it and the tap resolves to nothing.
	if n, err := r.ScrubSentPushIdentity(ctx, now.Add(-48*time.Hour)); err != nil || n != 0 {
		t.Fatalf("ScrubSentPushIdentity(fresh rows) = %d, %v; want 0, nil", n, err)
	}
	if ids, _ := r.MedIDsForMessage(ctx, acc.ID, "s:1767225600", 8); ids != "2,9" {
		t.Fatalf("MedIDsForMessage after scrubbing older rows = %q, want \"2,9\"", ids)
	}
	if n, err := r.ScrubSentPushIdentity(ctx, now.Add(time.Hour)); err != nil || n != 2 {
		t.Fatalf("ScrubSentPushIdentity(past the window) = %d, %v; want 2, nil", n, err)
	}
	if ids, err := r.MedIDsForMessage(ctx, acc.ID, "s:1767225600", 8); err != nil || ids != "" {
		t.Fatalf("MedIDsForMessage after the retention sweep = %q, %v; want \"\", nil", ids, err)
	}
}

// TestStaleTelegramAccounts pins who gets the dry-queue notice in Telegram (bd
// med-xpso): a linked chat, a last upload that was not empty and is older than
// the threshold, its reminders going to Telegram, and a queue about to run dry.
func TestStaleTelegramAccounts(t *testing.T) {
	r := setupRepo(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	const dryWithin = 120 * time.Hour
	const day = 24 * time.Hour

	n := 0
	account := func(name string) string {
		t.Helper()
		n++
		acc, err := r.CreateAccount(ctx, name, fmt.Sprintf("keen-heron-tg%04d", n), []byte("hash"), now.Add(time.Hour), now, "", "", "")
		if err != nil {
			t.Fatalf("CreateAccount(%s): %v", name, err)
		}
		return acc.ID
	}
	linked := func(name string) string {
		t.Helper()
		id := account(name)
		linkTestBot(t, r, id)
		if err := r.LinkChat(ctx, id, "s", 7, now); err != nil {
			t.Fatalf("LinkChat(%s): %v", name, err)
		}
		return id
	}
	upload := func(id string, ago time.Duration, delivery string, fires ...time.Duration) {
		t.Helper()
		var entries []ScheduledPushInput
		for _, f := range fires {
			entries = append(entries, ScheduledPushInput{FireAt: now.Add(f), Delivery: delivery, TGText: "Time to take: X", TGCallback: "s:1"})
		}
		if err := r.ReplaceSchedule(ctx, id, entries, now.Add(-ago)); err != nil {
			t.Fatalf("ReplaceSchedule: %v", err)
		}
	}
	want := map[string]bool{}

	id := linked("telegram")
	upload(id, 6*day, DeliveryTelegram, day, 2*day)
	want[id] = true
	first := id

	id = linked("both, almost 90 days old")
	upload(id, 90*day-time.Second, DeliveryBoth, -83*day, -82*day)
	want[id] = true

	upload(linked("90 days old, not cleared yet"), 90*day, DeliveryBoth, -83*day, -82*day)

	// Linking again alone revives nothing; the app's next upload does.
	id = linked("unlinked and linked again")
	upload(id, 30*day, DeliveryTelegram, -23*day)
	if err := r.DeleteBot(ctx, id); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}
	linkTestBot(t, r, id)
	if err := r.LinkChat(ctx, id, "s", 7, now); err != nil {
		t.Fatalf("LinkChat: %v", err)
	}

	id = linked("only dose due an hour before its plan arrived")
	upload(id, 6*day, DeliveryTelegram, -6*day-time.Hour)
	want[id] = true

	// The notice stays, at this plan's hour and not the older one's; the dose
	// stays cancelled.
	cancelled := linked("only reminder cancelled")
	upload(cancelled, 7*day, DeliveryTelegram, -7*day+time.Minute)
	upload(cancelled, 6*day, DeliveryTelegram, -5*day)
	if err := r.CancelClientPushes(ctx, cancelled, "s:1", now); err != nil {
		t.Fatalf("CancelClientPushes: %v", err)
	}
	due, err := r.DueScheduledPushes(ctx, now)
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	for _, p := range due {
		if p.AccountID == cancelled {
			t.Errorf("the cancelled dose is still due: %+v", p)
		}
	}
	want[cancelled] = true

	// After a rollback the older server moves only last_schedule_unix.
	id = linked("last upload taken by a server without the Telegram columns")
	upload(id, 30*day, DeliveryTelegram, -23*day)
	if _, err := r.db.ExecContext(ctx, `UPDATE sync_state SET last_schedule_unix = ? WHERE account_id = ?`, now.Add(-10*day).Unix(), id); err != nil {
		t.Fatalf("older server's upload: %v", err)
	}

	id = linked("switched to push since, a repeat still in Telegram")
	upload(id, 30*day, DeliveryTelegram, -29*day)
	upload(id, 10*day, DeliveryWebPush, -3*day)
	if err := r.RescheduleRelayRefire(ctx, id, now.Add(time.Hour), "Time to take: X", "s:1", "1", 0); err != nil {
		t.Fatalf("RescheduleRelayRefire: %v", err)
	}

	id = linked("unlinked")
	upload(id, 30*day, DeliveryTelegram, -23*day)
	if err := r.DeleteBot(ctx, id); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}

	id = account("bot without a chat")
	linkTestBot(t, r, id)
	upload(id, 30*day, DeliveryTelegram, -23*day)

	id = linked("reminders switched off")
	upload(id, 30*day, DeliveryTelegram, -23*day)
	upload(id, 20*day, DeliveryTelegram)

	upload(linked("app open 4 days ago"), 4*day, DeliveryTelegram, 3*day)
	upload(linked("queue still long"), 6*day, DeliveryTelegram, 6*day)
	linked("never had a reminder")

	id = linked("no upload since the stamp exists")
	upload(id, 30*day, DeliveryTelegram, -day)
	if _, err := r.db.ExecContext(ctx, `UPDATE sync_state SET last_schedule_unix = NULL, last_schedule_empty = NULL WHERE account_id = ?`, id); err != nil {
		t.Fatalf("scrub stamp: %v", err)
	}

	if err := r.MarkStaleSyncWarned(ctx, first, now); err != nil {
		t.Fatalf("MarkStaleSyncWarned: %v", err)
	}
	accounts, err := r.StaleTelegramAccounts(ctx, now, dryWithin, now.Add(-90*day))
	if err != nil {
		t.Fatalf("StaleTelegramAccounts: %v", err)
	}
	for _, a := range accounts {
		if !want[a.AccountID] {
			t.Errorf("%q must not get a Telegram notice", a.AccountID)
		}
		delete(want, a.AccountID)
		if a.AccountID == cancelled && !a.LastReminder.Equal(now.Add(-5*day)) {
			t.Errorf("cancelled: LastReminder = %v, want the last plan's own", a.LastReminder)
		}
		if a.AccountID == first {
			if exp := (StaleTelegramAccount{AccountID: first, LastSchedule: now.Add(-6 * day), LastReminder: now.Add(2 * day), LastWarned: now}); a != exp {
				t.Errorf("got %+v, want %+v", a, exp)
			}
		} else if !a.LastWarned.IsZero() {
			t.Errorf("%q: LastWarned = %v, want zero", a.AccountID, a.LastWarned)
		}
	}
	for id := range want {
		t.Errorf("%q gets no Telegram notice", id)
	}
}
