package cloudserver

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/korjavin/medicationtrackerbot/docs"
	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

func getPage(h http.Handler, host, path string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.Host = host
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

// bd med-w6gx.38: /support and /delete-account are the base host's, under its
// unchanged strict CSP, and never an account subdomain's. Without a usable
// SUPPORT_CONTACT they are the base host's ordinary 404.
func TestRouter_SupportPages(t *testing.T) {
	const email = "help@example.invalid"
	const link = `<a href="mailto:` + email + `">` + email + `</a>`
	pages := []struct{ path, title, contact string }{
		{"/support", "MyHealthBot — Support", "By email: " + link},
		{"/delete-account", "MyHealthBot — Delete your account or data",
			"Can't sign in? Write to " + link + " and include your account's web address. We delete the account after " + strconv.Itoa(cloudstore.DeleteRequestDays) + " days; after a technical fault it can take longer. Signing in to the account with a passkey in that time cancels the request; opening the app where it is already signed in doesn't."},
	}
	for _, contact := range []string{email, "", "not-an-email", "help@example.invalid-", "help..desk@example.invalid"} {
		t.Setenv("SUPPORT_CONTACT", contact)
		// No fallback to the other addresses of the instance.
		t.Setenv("PRIVACY_CONTACT", "privacy@example.invalid")
		t.Setenv("SMTP_FROM", "invites@example.invalid")
		store := setupStore(t)
		now := time.Now()
		if _, err := store.CreateAccount(t.Context(), "acc-1", "acme", []byte("hash"), now.Add(time.Hour), now, "", "", ""); err != nil {
			t.Fatal(err)
		}
		// The shell/app trees are fakes of cloudweb.FS and webstatic.FS (testFS,
		// router_test.go): neither real tree has a support or delete-account file.
		h := New("app.example.com", store, testFS(), testAppFS(), testDomainFS(), nil, "", false, false)
		for _, p := range pages {
			for _, host := range []string{"acme.app.example.com", "nobody.app.example.com"} {
				rec := getPage(h, host, p.path)
				if rec.Code != http.StatusNotFound || strings.Contains(rec.Body.String(), p.title) {
					t.Errorf("%s%s: status %d, want 404 without the page", host, p.path, rec.Code)
				}
			}
			rec := getPage(h, "app.example.com", p.path)
			body := rec.Body.String()
			if contact != email {
				ordinary := getPage(h, "app.example.com", "/no-such-page")
				if rec.Code != http.StatusNotFound || body != ordinary.Body.String() {
					t.Errorf("%s: contact %q: status %d, body %q, want the ordinary 404", p.path, contact, rec.Code, body)
				}
				continue
			}
			if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "text/html; charset=utf-8" {
				t.Fatalf("%s: status %d, type %q", p.path, rec.Code, rec.Header().Get("Content-Type"))
			}
			if csp, want := rec.Header().Get("Content-Security-Policy"), cspPolicy("connect-src 'self'", ""); csp != want {
				t.Errorf("%s: CSP = %q, want the base default %q", p.path, csp, want)
			}
			for _, want := range []string{
				"<title>" + p.title + "</title>", "<h1>" + p.title + "</h1>",
				`href="https://app.example.com/privacy"`, p.contact,
			} {
				if !strings.Contains(body, want) {
					t.Errorf("%s: missing %q", p.path, want)
				}
			}
			for _, bad := range []string{"<script", "<form", "{{", "raw HTML omitted", "privacy@", "invites@"} {
				if strings.Contains(body, bad) {
					t.Errorf("%s: must not contain %q", p.path, bad)
				}
			}
			if p.path == "/support" && !strings.Contains(body, "<strong>Settings → Send feedback</strong>") {
				t.Error("/support must name the in-app feedback")
			}
			if p.path == "/support" && !strings.Contains(body, "shows a note in <strong>Settings → Reminders &amp; notifications</strong>") {
				t.Error("/support must name the in-app reminder note")
			}
		}
	}
}

func TestSupportContact_OnlyPlainAddressAndNeverLogged(t *testing.T) {
	var logs bytes.Buffer
	captureSlog(t, slog.NewTextHandler(&logs, nil))
	for _, bad := range []string{
		"not-an-email", "Help <help@example.invalid>", `help"onx=1@example.invalid`,
		"help@example.invalid?bcc=other@example.invalid", "help@example.invalid> [x](https://example.invalid)",
		"a&b@example.invalid", "help@example.invalid\n",
		// goldmark does not autolink these domains
		"help@example.-invalid", "help@example.invalid-", "help@-example.invalid", "help@example-.invalid",
		"help@" + strings.Repeat("a", 64) + ".example.invalid",
		// not mailboxes, though goldmark links them
		"help..desk@example.invalid", ".help@example.invalid", "help.@example.invalid",
		strings.Repeat("a", 65) + "@example.invalid", "help@" + strings.Repeat("a.", 125) + "example.invalid",
	} {
		t.Setenv("SUPPORT_CONTACT", bad)
		if got := supportContact(); got != "" {
			t.Errorf("supportContact(%q) = %q, want it ignored", bad, got)
		}
	}
	if !strings.Contains(logs.String(), "SUPPORT_CONTACT") {
		t.Error("an ignored value should be named in the log")
	}
	t.Setenv("SUPPORT_CONTACT", "help.me+app@example.invalid")
	if got := supportContact(); got != "help.me+app@example.invalid" {
		t.Errorf("plain address refused: %q", got)
	}
	New("app.example.com", setupStore(t), testFS(), testAppFS(), testDomainFS(), nil, "", false, false)
	if strings.Contains(logs.String(), "example.invalid") || strings.Contains(logs.String(), "not-an-email") {
		t.Errorf("value logged: %s", logs.String())
	}
}

// /delete-account makes no promise of its own: each statement on what goes,
// what stays and for how long is the privacy policy's wording. Changing it in
// one file only fails here.
func TestDeleteAccountPage_RetentionIsThePolicys(t *testing.T) {
	norm := func(b []byte) string {
		return strings.ToLower(strings.Join(strings.Fields(strings.ReplaceAll(string(b), "**", "")), " "))
	}
	page, policy := norm(docs.DeleteAccount), norm(docs.PrivacyPolicy)
	for _, s := range []string{
		"removes your account and all its data from our live database at once, in one transaction, and wipes this device's copy.",
		"Backups, where they run, expire within 30 days; in the rare case we restore an older backup, a deleted account could reappear until we delete it again.",
		"the keys were only ever yours, so we cannot read your records in a backup. The few items we can read (section 2",
		"stay in it until it expires.",
		"Deleted data is normally overwritten in our live database. For a while an earlier copy can remain in the database's own change file. In rare cases, and for data deleted before January 2027, a copy can stay in the database itself; we cannot say for how long.",
		"the server keeps about 30 MB of recent log lines and drops older ones; a redeploy wipes them",
		"account address, timestamps, request outcomes, fingerprints. For voice calls, our server log also keeps the size and duration of each turn. If you use the app without an account, it also keeps how long the call was, its conversation id at ElevenLabs, and whether a photo came with it. It never keeps what was said or shown. If you use Telegram, it also keeps your Telegram user id, the chat's id, your bot's name and id, and the size of messages you send the bot. It never keeps their text.",
		"Deleted within an hour after 90 days; the copy shown to the developer in their Telegram chat stays there",
		"Another device you still have unlocked keeps its own copy until you erase it there.",
		"Data already sent to a third party through a feature you used stays under that party's policy.",
		"Google keeps the Android installation id until you remove the app, or, under Google's current rules, deletes it within 180 days after about 9 months unused; leaving your account does not delete it",
		"deleting the app or losing the phone deletes",
		"The install record has no automatic expiry today",
		"It holds no health data.",
		"deletes everything this mode stored on the phone except the anonymous trial pass, which the app keeps",
		"If the app holds the key to an anonymous install record on the operator's server, it first asks the server to delete that record and its trial budget",
		"If the server can't be reached (you're offline, or the app needs an update), you are told and can cancel. If you erase anyway, the install record stays on the server.",
		"After a successful erase, the server still keeps: - daily usage counts, with nothing left that links them to this phone - anonymous feedback you sent that the operator hasn't collected yet, until it is collected - an older install record from before a reinstall, if the phone still holds a pass for it, until the trial is switched on again and the phone is erased again",
		"Apple's DeviceCheck flags, and Google's device recall if the operator switches it on, are kept by Apple or Google and the operator can't clear them.",
		"The phone's own backup (iCloud or a computer on iPhone; Google's encrypted backup and device-to-device transfer on Android) may include them under Apple's or Google's rules.",
		"To delete them, remove Med Tracker's data in the Health app or in Health Connect.",
	} {
		s = strings.ToLower(s)
		if !strings.Contains(policy, s) {
			t.Errorf("not in privacy-policy.md: %q", s)
		}
		if !strings.Contains(page, s) {
			t.Errorf("not in delete-account.md: %q", s)
		}
	}
}
