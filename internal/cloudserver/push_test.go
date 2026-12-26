package cloudserver

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// TestGetVapidPublicKey_PerAccount guards the per-account VAPID design: two
// accounts must see their own distinct key on their own subdomain, and a
// base-domain request (no account resolved) 404s rather than leaking any key.
func TestGetVapidPublicKey_PerAccount(t *testing.T) {
	store := setupStore(t)
	accountA, _ := setupInvite(t, store)
	accountB, _ := setupInvite(t, store)

	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	getKey := func(host string) (int, string) {
		req := httptest.NewRequest(http.MethodGet, "/api/push/vapid-public-key", nil)
		req.Host = host
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		var resp vapidPublicKeyResponse
		if rec.Code == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("decode response: %v", err)
			}
		}
		return rec.Code, resp.PublicKey
	}

	codeA, keyA := getKey(accountA.Subdomain + ".localhost")
	codeB, keyB := getKey(accountB.Subdomain + ".localhost")
	if codeA != http.StatusOK || codeB != http.StatusOK {
		t.Fatalf("expected 200 for both accounts, got %d and %d", codeA, codeB)
	}
	if keyA == "" || keyB == "" {
		t.Fatalf("expected non-empty keys, got %q and %q", keyA, keyB)
	}
	if keyA == keyB {
		t.Fatalf("expected distinct per-account keys, both were %q", keyA)
	}
	if accountA.VAPIDPublicKey == nil || keyA != *accountA.VAPIDPublicKey {
		t.Fatalf("returned key %q does not match account A's stored key", keyA)
	}

	codeBase, _ := getKey("localhost")
	if codeBase != http.StatusNotFound {
		t.Fatalf("base-domain request status = %d, want 404 (no account in context)", codeBase)
	}
}

// TestValidatePushEndpoint guards the authenticated-SSRF filter: real push
// hosts pass; loopback / metadata / private literal-IP targets and non-https
// schemes are rejected before the endpoint can be stored and relayed to.
func TestValidatePushEndpoint(t *testing.T) {
	ok := []string{
		"https://fcm.googleapis.com/fcm/send/abc",
		"https://web.push.apple.com/xyz",
		"https://updates.push.services.mozilla.com/wpush/v2/gAAA",
	}
	for _, e := range ok {
		if err := validatePushEndpoint(e); err != nil {
			t.Errorf("validatePushEndpoint(%q) = %v, want nil", e, err)
		}
	}

	bad := []string{
		"http://fcm.googleapis.com/fcm/send/abc",    // not https
		"https://127.0.0.1/x",                       // loopback
		"https://169.254.169.254/latest/meta-data/", // cloud metadata (link-local)
		"https://10.0.0.5/x",                        // private
		"https://192.168.1.1/x",                     // private
		"https://[::1]/x",                           // loopback v6
		"https://0.0.0.0/x",                         // unspecified
		"",                                          // empty
		"://nonsense",                               // unparseable / no scheme
	}
	for _, e := range bad {
		if err := validatePushEndpoint(e); err == nil {
			t.Errorf("validatePushEndpoint(%q) = nil, want error", e)
		}
	}
}

func postTestPush(t *testing.T, h http.Handler, host string, session *http.Cookie, req testPushRequest) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(req)
	r := httptest.NewRequest(http.MethodPost, "/api/push/test", bytes.NewReader(body))
	r.Host = host
	r.AddCookie(session)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

// TestPostTestPush_TargetsOnlyNamedEndpoint guards the this-device-only test
// affordance: with two subscriptions on the same account, POST
// /api/push/test must send to exactly the named endpoint (never fan out to
// the other device), forward ct verbatim (the server stays blind to
// plaintext), and 404 an endpoint that isn't registered to the account.
func TestPostTestPush_TargetsOnlyNamedEndpoint(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	sender := &fakeSender{}
	pushAPI := NewPushAPI(store, sender, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)

	ctx := t.Context()
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/device-a", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription A: %v", err)
	}
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/device-b", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription B: %v", err)
	}

	rec := postTestPush(t, h, host, session, testPushRequest{Endpoint: "https://push.example/device-a", CT: []byte("test-ct")})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("POST /api/push/test status = %d, body %q", rec.Code, rec.Body.String())
	}
	if len(sender.sent) != 1 {
		t.Fatalf("expected exactly 1 send (this-device-only), got %d: %+v", len(sender.sent), sender.sent)
	}
	if sender.sent[0].endpoint != "https://push.example/device-a" {
		t.Fatalf("sent to %q, want only device-a (device-b must not receive the test)", sender.sent[0].endpoint)
	}
	if string(sender.sent[0].ct) != "test-ct" {
		t.Fatalf("sent ct = %q, want %q — server must forward ciphertext verbatim (blind)", sender.sent[0].ct, "test-ct")
	}

	recUnknown := postTestPush(t, h, host, session, testPushRequest{Endpoint: "https://push.example/unknown-device", CT: []byte("test-ct")})
	if recUnknown.Code != http.StatusNotFound {
		t.Fatalf("POST /api/push/test to unknown endpoint status = %d, want 404", recUnknown.Code)
	}
}

// TestPostTestPush_GoneDisablesSubscription guards the stale-subscription path
// the client's "subscription expired — re-enable" UX depends on: when the push
// service returns 410, PostTestPush must respond 410 and disable the row so it
// stops being relayed to.
func TestPostTestPush_GoneDisablesSubscription(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	sender := &fakeSender{goneFor: map[string]bool{"https://push.example/gone": true}}
	pushAPI := NewPushAPI(store, sender, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)

	ctx := t.Context()
	if err := store.UpsertPushSubscription(ctx, account.ID, "https://push.example/gone", "p256dh", "auth", time.Now().UTC()); err != nil {
		t.Fatalf("UpsertPushSubscription: %v", err)
	}

	rec := postTestPush(t, h, host, session, testPushRequest{Endpoint: "https://push.example/gone", CT: []byte("test-ct")})
	if rec.Code != http.StatusGone {
		t.Fatalf("POST /api/push/test to gone endpoint status = %d, want 410", rec.Code)
	}

	sub, err := store.GetByEndpoint(ctx, account.ID, "https://push.example/gone")
	if err != nil {
		t.Fatalf("GetByEndpoint: %v", err)
	}
	if sub != nil {
		t.Fatalf("subscription should be disabled after 410 (GetByEndpoint filters disabled), got %+v", sub)
	}
}

// TestPutSchedule_DeliveryValidation guards the C3b wire contract: each channel
// requires its own payload, unknown channels are rejected, and an entry with no
// delivery field (every pre-C3b client) still persists as webpush.
func TestPutSchedule_DeliveryValidation(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)
	fireAt := time.Now().Add(time.Hour).Unix()

	put := func(e scheduleEntryWire) int {
		body, _ := json.Marshal(putScheduleRequest{Entries: []scheduleEntryWire{e}})
		r := httptest.NewRequest(http.MethodPut, "/api/push/schedule", bytes.NewReader(body))
		r.Host = host
		r.AddCookie(session)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}

	bad := []struct {
		name  string
		entry scheduleEntryWire
	}{
		{"unknown channel", scheduleEntryWire{FireAtUnix: fireAt, CT: []byte("ct"), Delivery: "carrier-pigeon"}},
		{"telegram without text", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "telegram"}},
		{"both without text", scheduleEntryWire{FireAtUnix: fireAt, CT: []byte("ct"), Delivery: "both"}},
		{"both without ct", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "both", TGText: "hi"}},
		{"webpush without ct", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "webpush"}},
		{"tg text too long", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "telegram", TGText: strings.Repeat("x", maxScheduleTGTextLen+1)}},
		// med-kbpf: tg_med_ids is bare decimal ids, bounded, and only on a med row.
		{"med ids not numeric", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "telegram", TGText: "hi", TGCallback: "s:1767225600", TGMedIDs: "2,abc"}},
		{"med ids malformed", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "telegram", TGText: "hi", TGCallback: "s:1767225600", TGMedIDs: "2,"}},
		{"med ids too long", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "telegram", TGText: "hi", TGCallback: "s:1767225600", TGMedIDs: strings.Repeat("1,", maxScheduleTGMedIDsLen) + "1"}},
		{"med ids on a non-med callback", scheduleEntryWire{FireAtUnix: fireAt, Delivery: "telegram", TGText: "hi", TGCallback: "w:6:20260720", TGMedIDs: "2,9"}},
	}
	for _, tc := range bad {
		if code := put(tc.entry); code != http.StatusBadRequest {
			t.Errorf("%s: status = %d, want 400", tc.name, code)
		}
	}

	// No delivery field at all → stored as webpush (backward compatibility).
	if code := put(scheduleEntryWire{FireAtUnix: time.Now().Add(-time.Minute).Unix(), CT: []byte("legacy-ct")}); code != http.StatusNoContent {
		t.Fatalf("legacy entry status = %d, want 204", code)
	}
	due, err := store.DueScheduledPushes(context.Background(), time.Now().UTC())
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 || due[0].Delivery != cloudstore.DeliveryWebPush {
		t.Fatalf("legacy entry did not default to webpush: %+v", due)
	}

	// A well-formed med row stores its identity verbatim — that is what a Confirm
	// tap seals (med-kbpf).
	if code := put(scheduleEntryWire{FireAtUnix: time.Now().Add(-time.Minute).Unix(), Delivery: "telegram", TGText: "Time to take (2)", TGCallback: "s:1767225600", TGMedIDs: "2,9"}); code != http.StatusNoContent {
		t.Fatalf("med-ids entry status = %d, want 204", code)
	}
	due, err = store.DueScheduledPushes(context.Background(), time.Now().UTC())
	if err != nil {
		t.Fatalf("DueScheduledPushes: %v", err)
	}
	if len(due) != 1 || due[0].TGMedIDs != "2,9" {
		t.Fatalf("stored med ids = %+v, want one row with tg_med_ids 2,9", due)
	}
}

// TestPutSchedule_EighthDay: doses are planned 8 days ahead (bd med-qlvo); the
// relay keeps such a row for both channels and sends it on its day.
func TestPutSchedule_EighthDay(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	addBotRow(t, store, account.ID)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
	session := registerAndGetSession(t, h, host, claimToken)

	fireAt := time.Now().Add(8*24*time.Hour - time.Minute)
	body, _ := json.Marshal(putScheduleRequest{Entries: []scheduleEntryWire{
		{FireAtUnix: fireAt.Unix(), CT: []byte("ct"), Delivery: "both", TGText: "Time to take: X"},
	}})
	r := httptest.NewRequest(http.MethodPut, "/api/push/schedule", bytes.NewReader(body))
	r.Host = host
	r.AddCookie(session)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code/100 != 2 {
		t.Fatalf("PUT status = %d", rec.Code)
	}

	for _, tc := range []struct {
		at   time.Time
		want int
	}{{fireAt.Add(-time.Minute), 0}, {fireAt.Add(time.Second), 1}} {
		due, err := store.DueScheduledPushes(t.Context(), tc.at)
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		if len(due) != tc.want {
			t.Fatalf("due at %v: %d rows, want %d", tc.at, len(due), tc.want)
		}
		if tc.want == 1 && (due[0].Delivery != "both" || due[0].TGText != "Time to take: X" || string(due[0].CT) != "ct") {
			t.Errorf("due row = %+v", due[0])
		}
	}
}

// TestNativeTokens_Routes guards POST/DELETE /api/push/native-tokens
// (med-erq1.1): session required, platform allowlist + token cap, 204 on
// success, and the row lands under (and leaves) the session's account.
func TestNativeTokens_Routes(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)

	session := registerAndGetSession(t, h, host, claimToken)

	call := func(method string, cookie *http.Cookie, body string) int {
		r := httptest.NewRequest(method, "/api/push/native-tokens", strings.NewReader(body))
		r.Host = host
		if cookie != nil {
			r.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	valid := `{"platform":"ios","token":"abc123"}`

	if code := call(http.MethodPost, nil, valid); code != http.StatusUnauthorized {
		t.Errorf("POST without session = %d, want 401", code)
	}
	if code := call(http.MethodDelete, nil, valid); code != http.StatusUnauthorized {
		t.Errorf("DELETE without session = %d, want 401", code)
	}

	bad := map[string]string{
		"unknown platform": `{"platform":"webos","token":"abc"}`,
		"missing token":    `{"platform":"android","token":""}`,
		"oversize token":   `{"platform":"android","token":"` + strings.Repeat("x", maxNativePushTokenLen+1) + `"}`,
		"not json":         `nope`,
	}
	for name, body := range bad {
		if code := call(http.MethodPost, session, body); code != http.StatusBadRequest {
			t.Errorf("POST %s = %d, want 400", name, code)
		}
	}

	if code := call(http.MethodPost, session, valid); code != http.StatusNoContent {
		t.Fatalf("POST valid = %d, want 204", code)
	}
	got, err := store.ListNativePushTokens(t.Context(), account.ID)
	if err != nil || len(got) != 1 || got[0].Platform != "ios" || got[0].Token != "abc123" {
		t.Fatalf("stored tokens = %+v (err %v), want ios abc123", got, err)
	}

	if code := call(http.MethodDelete, session, valid); code != http.StatusNoContent {
		t.Fatalf("DELETE valid = %d, want 204", code)
	}
	if got, _ := store.ListNativePushTokens(t.Context(), account.ID); len(got) != 0 {
		t.Fatalf("after DELETE, tokens = %+v, want none", got)
	}
}

// TestPutSchedule_WriterGate guards bd med-wi09.22: before the account's
// ledger cut a PUT /api/push/schedule replaces the schedule with or without
// X-Ledger: 2; after the cut a header-less PUT is 426 {error:"update_required"}
// and leaves the schedule as it was, while X-Ledger: 2 still replaces it.
func TestPutSchedule_WriterGate(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
	session := registerAndGetSession(t, h, host, claimToken)

	fireAt := time.Now().Add(time.Hour).Unix()
	put := func(v2 bool, ct string) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(putScheduleRequest{Entries: []scheduleEntryWire{{FireAtUnix: fireAt, CT: []byte(ct)}}})
		r := httptest.NewRequest(http.MethodPut, "/api/push/schedule", bytes.NewReader(raw))
		r.Host = host
		r.AddCookie(session)
		if v2 {
			r.Header.Set("X-Ledger", "2")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec
	}
	scheduled := func() string {
		due, err := store.DueScheduledPushes(t.Context(), time.Now().Add(2*time.Hour))
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		var cts []string
		for _, p := range due {
			if p.AccountID == account.ID {
				cts = append(cts, string(p.CT))
			}
		}
		return strings.Join(cts, ",")
	}

	// No cut yet: both writers pass, as with sync.
	if code := put(false, "old-1").Code; code != http.StatusNoContent {
		t.Fatalf("pre-cut PUT without header = %d, want 204", code)
	}
	if code := put(true, "new-1").Code; code != http.StatusNoContent {
		t.Fatalf("pre-cut PUT with header = %d, want 204", code)
	}

	if _, err := store.AppendOps(t.Context(), account.ID, []cloudstore.OpInput{{RecordTypeTag: "ledgercut:cut-1", Nonce: []byte("n"), CT: []byte("c")}}, 0, true, time.Now().UTC()); err != nil {
		t.Fatalf("AppendOps ledgercut: %v", err)
	}

	if rec := put(false, "old-2"); rec.Code != http.StatusUpgradeRequired || strings.TrimSpace(rec.Body.String()) != `{"error":"update_required"}` {
		t.Fatalf("post-cut PUT without header = %d %q, want 426 update_required", rec.Code, rec.Body.String())
	}
	if got := scheduled(); got != "new-1" {
		t.Fatalf("schedule after refused header-less PUT = %q, want new-1 untouched", got)
	}
	if code := put(true, "new-2").Code; code != http.StatusNoContent {
		t.Fatalf("post-cut PUT with header = %d, want 204", code)
	}
	if got := scheduled(); got != "new-2" {
		t.Fatalf("schedule after v2 PUT = %q, want new-2", got)
	}
}

// TestPutSchedule_Fencing guards bd med-wi09.14 (Archie 5800): under one
// generation a lower based_on_seq is refused with 409 and leaves the schedule
// as it was, an equal one renews, a higher one replaces; a different
// generation wins in either direction and resets the epoch; a legacy body
// (no fence) replaces as before and moves no stored value; half a fence is 400.
func TestPutSchedule_Fencing(t *testing.T) {
	store := setupStore(t)
	account, claimToken := setupInvite(t, store)
	host := account.Subdomain + ".localhost"

	webauthnAPI := NewWebAuthnAPI(store, "test-session-secret-at-least-32-bytes-long")
	pushAPI := NewPushAPI(store, &fakeSender{}, "test-session-secret-at-least-32-bytes-long")
	mux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(mux)
	pushAPI.RegisterRoutes(mux)
	h := New("localhost", store, testFS(), testAppFS(), testDomainFS(), mux, "", false, false)
	session := registerAndGetSession(t, h, host, claimToken)

	fireAt := time.Now().Add(time.Hour).Unix()
	put := func(ct string, seq, gen *int64) int {
		raw, _ := json.Marshal(putScheduleRequest{Entries: []scheduleEntryWire{{FireAtUnix: fireAt, CT: []byte(ct)}}, BasedOnSeq: seq, Generation: gen})
		r := httptest.NewRequest(http.MethodPut, "/api/push/schedule", bytes.NewReader(raw))
		r.Host = host
		r.AddCookie(session)
		r.Header.Set("X-Ledger", "2")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		return rec.Code
	}
	n := func(v int64) *int64 { return &v }
	scheduled := func() string {
		due, err := store.DueScheduledPushes(t.Context(), time.Now().Add(2*time.Hour))
		if err != nil {
			t.Fatalf("DueScheduledPushes: %v", err)
		}
		var cts []string
		for _, p := range due {
			if p.AccountID == account.ID {
				cts = append(cts, string(p.CT))
			}
		}
		return strings.Join(cts, ",")
	}

	// The account's oplog is at seq 12: the stored fence is capped there.
	ops := make([]cloudstore.OpInput, 12)
	for i := range ops {
		ops[i] = cloudstore.OpInput{RecordTypeTag: "note:n", Nonce: []byte("n"), CT: []byte("c")}
	}
	if _, err := store.AppendOps(t.Context(), account.ID, ops, 0, true, time.Now().UTC()); err != nil {
		t.Fatalf("AppendOps: %v", err)
	}

	steps := []struct {
		name     string
		ct       string
		seq, gen *int64
		code     int
		want     string
	}{
		{"first fenced PUT", "a", n(10), n(2), http.StatusNoContent, "a"},
		{"lower seq is stale", "stale", n(9), n(2), http.StatusConflict, "a"},
		{"equal seq renews", "b", n(10), n(2), http.StatusNoContent, "b"},
		{"higher seq replaces", "c", n(12), n(2), http.StatusNoContent, "c"},
		{"legacy body replaces", "legacy", nil, nil, http.StatusNoContent, "legacy"},
		{"legacy moved no fence", "stale2", n(11), n(2), http.StatusConflict, "legacy"},
		{"higher generation wins at a lower seq", "g3", n(5), n(3), http.StatusNoContent, "g3"},
		{"same generation, lower seq after the epoch reset", "g3stale", n(4), n(3), http.StatusConflict, "g3"},
		{"lower generation wins too (rollback)", "g2", n(1), n(2), http.StatusNoContent, "g2"},
		{"the rolled-back epoch fences by its own seq", "g2stale", n(0), n(2), http.StatusConflict, "g2"},
		{"seq without generation", "half", n(20), nil, http.StatusBadRequest, "g2"},
		{"generation without seq", "half", nil, n(2), http.StatusBadRequest, "g2"},
		{"generation 0", "zero", n(20), n(0), http.StatusBadRequest, "g2"},
		// Breakage F3: a cursor ahead of the server (DB restored from a backup)
		// is accepted but stored capped at last_seq 12, so a device freshly
		// pulled to 12 ties instead of being fenced out.
		{"ahead cursor accepted", "ahead", n(50), n(2), http.StatusNoContent, "ahead"},
		{"fresh device at last_seq ties the capped fence", "fresh", n(12), n(2), http.StatusNoContent, "fresh"},
		{"below last_seq is still stale", "older", n(11), n(2), http.StatusConflict, "fresh"},
	}
	for _, s := range steps {
		if code := put(s.ct, s.seq, s.gen); code != s.code {
			t.Fatalf("%s: status = %d, want %d", s.name, code, s.code)
		}
		if got := scheduled(); got != s.want {
			t.Fatalf("%s: schedule = %q, want %q", s.name, got, s.want)
		}
	}
}
