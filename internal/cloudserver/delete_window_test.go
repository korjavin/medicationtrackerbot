package cloudserver

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/descope/virtualwebauthn"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// bd med-w6gx.46: a sign-in cancels a deletion request, so every way back into
// an account must leave a date: an unlock stamps its passkey, from the web and
// the iPhone app (the account's https origin) and from the Android app (its
// apk-key-hash origin, webauthn.go SetAndroidAppOrigins); a recovery with the
// code creates a new passkey. A refused unlock leaves none. virtualwebauthn
// stands in for the authenticator, as in webauthn_test.go.
func TestSignIn_AlwaysLeavesADate(t *testing.T) {
	const secret = "test-session-secret-at-least-32-bytes-long"
	for _, origin := range []string{"", testAndroidOrigin} {
		store := setupStore(t)
		account, claimToken := setupInvite(t, store)
		host := account.Subdomain + ".localhost"
		api := NewWebAuthnAPI(store, secret)
		api.SetAndroidAppOrigins(testAndroidFP)
		mux := http.NewServeMux()
		api.RegisterRoutes(mux)
		NewRecoveryAPI(store).RegisterRoutes(mux)
		NewEnvelopeAPI(store, secret).RegisterRoutes(mux)
		h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
		creds := func(want int) []cloudstore.Credential {
			t.Helper()
			got, err := store.CredentialsByAccount(t.Context(), account.ID)
			if err != nil || len(got) != want {
				t.Fatalf("%d passkeys (%v), want %d", len(got), err, want)
			}
			return got
		}

		rp := virtualwebauthn.RelyingParty{Name: "Med Tracker Cloud", ID: host, Origin: origin}
		if origin == "" {
			rp.Origin = "http://" + host
		}
		authenticator, cred := registerCredential(t, h, host, claimToken)
		login := func(rp virtualwebauthn.RelyingParty) *httptest.ResponseRecorder {
			opts, cookie := beginLogin(t, h, host)
			return finishLogin(t, h, host, cookie, virtualwebauthn.CreateAssertionResponse(rp, authenticator, cred, *opts))
		}

		bad := rp
		bad.Origin = "https://evil.example.invalid"
		if rec := login(bad); rec.Code == http.StatusOK || creds(1)[0].LastAssertedAt != nil {
			t.Fatalf("origin %q: a refused unlock: status %d, stamp %v", origin, rec.Code, creds(1)[0].LastAssertedAt)
		}
		start := time.Now().Truncate(time.Second)
		rec := login(rp)
		if at := creds(1)[0].LastAssertedAt; rec.Code != http.StatusOK || at == nil || at.Before(start) {
			t.Fatalf("origin %q: unlock: status %d, stamp %v, want one from %v on", origin, rec.Code, at, start)
		}

		var session *http.Cookie
		for _, c := range rec.Result().Cookies() {
			if c.Name == SessionCookieName {
				session = c
			}
		}
		verifier := []byte("recovery-verifier-bytes")
		setRecoveryVerifier(t, h, host, session, verifier)
		var recovered recoverResponse
		if err := json.Unmarshal(postRecover(h, host, verifier).Body.Bytes(), &recovered); err != nil {
			t.Fatal(err)
		}
		creds(1) // the code alone gives no way in
		start = time.Now().Truncate(time.Second)
		newCred := virtualwebauthn.NewCredential(virtualwebauthn.KeyTypeEC2)
		opts, cookie, code := beginRegistrationWithEnrollmentToken(t, h, host, recovered.EnrollmentToken)
		if code != http.StatusOK {
			t.Fatalf("register/begin after recovery = %d", code)
		}
		if rec := finishRegistration(t, h, host, cookie, virtualwebauthn.CreateAttestationResponse(rp, virtualwebauthn.NewAuthenticator(), newCred, *opts)); rec.Code != http.StatusOK {
			t.Fatalf("register/finish after recovery = %d, %s", rec.Code, rec.Body)
		}
		for _, c := range creds(2) {
			if string(c.ID) == string(newCred.ID) && !c.CreatedAt.Before(start) {
				newCred.ID = nil
			}
		}
		if newCred.ID != nil {
			t.Errorf("origin %q: recovery left no passkey created from %v on", origin, start)
		}
	}
}

// bd med-w6gx.46: the page takes the deletion window from
// cloudstore.DeleteRequestDays; the policy and the operations doc name it in
// prose. After changing the constant, update the files this test names.
func TestDeleteWindow_DocsNameTheConstant(t *testing.T) {
	want := strconv.Itoa(cloudstore.DeleteRequestDays)
	days := regexp.MustCompile(`([0-9]+|\{\{DELETE_DAYS\}\})[\s-]+days?\b`)
	for _, tc := range []struct{ file, from, to, number string }{
		{"delete-account.md", "\nCan't sign in?", "\n\n", "{{DELETE_DAYS}}"},
		{"privacy-policy.md", "\n- **If you can't sign in:**", "\n- **", want},
		{"cloud-operations-security.md", "\n### Deleting an account for someone who cannot sign in\n", "\n### ", want},
	} {
		src, err := os.ReadFile("../../docs/" + tc.file)
		if err != nil {
			t.Fatal(err)
		}
		_, rest, ok := strings.Cut(string(src), tc.from)
		text, _, ok2 := strings.Cut(rest, tc.to)
		if !ok || !ok2 {
			t.Fatalf("docs/%s: no text from %q to %q", tc.file, tc.from, tc.to)
		}
		found := days.FindAllStringSubmatch(text, -1)
		if len(found) == 0 {
			t.Errorf("docs/%s: the deletion window is not named, want %s days", tc.file, tc.number)
		}
		for _, m := range found {
			if m[1] != tc.number {
				t.Errorf("docs/%s: says %s days, want %s: update the file", tc.file, m[1], tc.number)
			}
		}
	}
}
