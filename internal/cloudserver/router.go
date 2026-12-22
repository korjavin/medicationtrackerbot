// Package cloudserver holds cmd/cloud's HTTP handlers: host-based routing
// (base domain vs. per-account subdomain) plus, in later plans, the
// account-scoped WebAuthn and envelope API. It must never import
// internal/server, internal/domain, or internal/bot — see
// internal/cloudstore's arch_test.go for the durable import-boundary guard.
package cloudserver

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"html"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"regexp"
	"strings"

	"github.com/korjavin/medicationtrackerbot/docs"
	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// accountGoneHeader marks the 404 of an account subdomain the store does not
// have (and no other response), for the native shells (bd med-nt9p.32.14).
const accountGoneHeader = "X-Account-Gone"

// accountStore is the subset of *cloudstore.Repo the router needs to resolve
// a subdomain to an account and read its egress-host allowlist (for the app
// document's scoped connect-src).
type accountStore interface {
	AccountBySubdomain(ctx context.Context, subdomain string) (*cloudstore.Account, error)
	EgressHosts(ctx context.Context, accountID string) ([]string, error)
}

// Handler routes requests by Host: the exact base domain gets the static
// landing page, "<sub>.<base>" gets the real web/static app (with the
// passkey unlock/claim/recover shell at explicit paths) + account-scoped
// API (unknown subdomains get a 404).
type Handler struct {
	baseDomain string
	store      accountStore
	shell      http.Handler // web/cloud: base-domain landing page + /unlock, /claim, /recover
	app        http.Handler // web/static assets, mounted under /static/
	domain     http.Handler // web/domain modules, mounted under /domain/
	appIndex   []byte       // web/static/index.html, served at "/" on subdomains
	shellIndex []byte       // web/cloud/signup.html (+ trial-AI meta), served at the shell's explicit paths
	buildID    string       // asset fingerprint lifted out of appIndex; see version.go
	api        http.Handler
	mcp        http.Handler // Task 2: hosted-remote streamable-HTTP MCP endpoint, mounted at "/mcp/<token>"; nil until SetMCPHandler is called
	// feedbackReader serves GET /api/feedback/queue on the BASE domain (bd
	// med-rbl.1). nil (the default, and every deployment without a manager bot)
	// 404s it, same as an unmounted route.
	feedbackReader http.Handler
	aasa           []byte // apple-app-site-association JSON; nil = route off, see SetAppleAppSiteAssociation
	assetLinks     []byte // assetlinks.json; nil = route off, see SetAndroidAssetLinks

	privacyPage  []byte // docs/privacy-policy.md rendered with this base domain, see privacy.go
	supportPage  []byte // docs/support.md, rendered the same way
	deletePage   []byte // docs/delete-account.md, rendered the same way
	landingRaw   []byte // web/cloud/index.html verbatim, used to build landingIndex
	landingIndex []byte // landingRaw + "request an invite" contact line; nil = serve the raw shell file (today's behavior), see SetRequestInviteEmail

	inviteIndex  []byte // web/cloud/invite.html + store-id metas, served at /i/<sub>; nil = file server fallback, see SetInviteStoreIDs
	handoffIndex []byte // web/cloud/handoff.html + the same metas, served at /d/<sub>; nil = file server fallback
}

// invitePathPattern is the invite landing path, https://<base>/i/<sub>#<token>
// (bd med-ta2n.9 pinned contract). The token rides the fragment and never
// reaches the server.
var invitePathPattern = regexp.MustCompile(`^/i/[a-z0-9-]+$`)

// handoffPathPattern is the add-device hand-off landing,
// https://<base>/d/<sub>#<slot>.<TK> (bd med-r1j2.4). The code rides the
// fragment and never reaches the server.
var handoffPathPattern = regexp.MustCompile(`^/d/[a-z0-9-]+$`)

// New builds the host-routing Handler. shellFS is the embedded web/cloud tree
// (cloudweb.FS) containing index.html, signup.html, css/, js/ — the passkey
// unlock/claim/recover wizard. appFS is the embedded web/static tree
// (webstatic.FS) — the real health-tracking frontend served to unlocked
// accounts, ported by C1. domainFS is the embedded web/domain tree
// (domainweb.FS) — the runtime-agnostic BP/weight modules, served under
// "/domain/" because web/cloud/js/apishim.js imports them from there
// (../../domain/*.js). api handles "/api/*" requests on the subdomain
// branch, plus the single unauthenticated /api/s/ prefix forwarded from the
// base domain (nil serves 404 for both) — see WebAuthnAPI.Routes. foodDBURL is
// the operator's default FastFoodDB instance (CLOUD_FOOD_DB_URL, cmd/cloud)
// — a URL, not a secret; "" disables the operator default (remote food
// search stays local-only until the user sets their own in Settings).
// trialAI / trialVoice advertise the operator's trial-key proxy routes
// (docs/cloud-mode.md → Trial provider keys) as boolean <meta> flags —
// booleans only, never key/URL/model material (security invariant).
func New(baseDomain string, store accountStore, shellFS fs.FS, appFS fs.FS, domainFS fs.FS, api http.Handler, foodDBURL string, trialAI, trialVoice bool) *Handler {
	idx, err := fs.ReadFile(appFS, "index.html")
	if err != nil {
		panic("cloudserver: appFS missing index.html: " + err.Error())
	}
	landing, err := fs.ReadFile(shellFS, "index.html")
	if err != nil {
		panic("cloudserver: shellFS missing index.html: " + err.Error())
	}
	// Absent only in test fixtures that never hit the shell paths; nil falls
	// back to the file server there.
	signup, _ := fs.ReadFile(shellFS, "signup.html")
	invite, _ := fs.ReadFile(shellFS, "invite.html")
	handoff, _ := fs.ReadFile(shellFS, "handoff.html")
	buildID := buildIDFrom(idx)
	idx, buildID = stampDevVersion(idx, buildID, vcsRevision())
	productName := privacyEnv("PRIVACY_NAME", "MyHealthBot")
	operator := privacyEnv("PRIVACY_OPERATOR", "its developer")
	support := supportContact()
	return &Handler{
		baseDomain:   baseDomain,
		store:        store,
		shell:        http.FileServerFS(shellFS),
		app:          http.StripPrefix("/static/", http.FileServerFS(appFS)),
		domain:       http.StripPrefix("/domain/", http.FileServerFS(domainFS)),
		appIndex:     injectCloudBoot(idx, foodDBURL, trialAI, trialVoice, buildID, productName),
		shellIndex:   signup,
		buildID:      buildID,
		api:          api,
		landingRaw:   landing,
		privacyPage:  renderPublicPage(docs.PrivacyPolicy, baseDomain, privacyContact(), productName, operator),
		supportPage:  renderPublicPage(docs.Support, baseDomain, support, productName, operator),
		deletePage:   renderPublicPage(docs.DeleteAccount, baseDomain, support, productName, operator),
		inviteIndex:  invite,
		handoffIndex: handoff,
	}
}

// SetInviteStoreIDs gives the invite landing page (/i/<sub>) the store ids its
// "Get the app" buttons link to, as <meta name="medtracker-ios-app-store-id">
// (IOS_APP_STORE_ID, numeric) and <meta name="medtracker-android-package">
// (ANDROID_PACKAGE), spliced after <head> and HTML-escaped. An empty value
// emits no meta, and the page (med-ta2n.10) hides that platform's store button. Setter
// rather than a New param, mirroring SetRequestInviteEmail. The add-device
// hand-off (/d/<sub>, med-r1j2.4) gets the same metas.
func (h *Handler) SetInviteStoreIDs(iosAppStoreID, androidPackage string) {
	inject := "<head>"
	if iosAppStoreID != "" {
		inject += "\n<meta name=\"medtracker-ios-app-store-id\" content=\"" + html.EscapeString(iosAppStoreID) + "\">"
	}
	if androidPackage != "" {
		inject += "\n<meta name=\"medtracker-android-package\" content=\"" + html.EscapeString(androidPackage) + "\">"
	}
	// bytes.Replace on a nil page stays nil (the file server fallback).
	h.inviteIndex = bytes.Replace(h.inviteIndex, []byte("<head>"), []byte(inject), 1)
	h.handoffIndex = bytes.Replace(h.handoffIndex, []byte("<head>"), []byte(inject), 1)
}

// SetHandoffAppLinks marks the /d/<sub> hand-off page (med-r1j2.4) with
// <meta name="medtracker-handoff-app" content="1">: the shipped iOS/Android
// apps take /d/ links (native twins med-r1j2.7/.8), so the page offers "Open
// in the app". Off (the default) the page leads with the browser path.
func (h *Handler) SetHandoffAppLinks(on bool) {
	if !on {
		return
	}
	const meta = "<head>\n<meta name=\"medtracker-handoff-app\" content=\"1\">"
	h.handoffIndex = bytes.Replace(h.handoffIndex, []byte("<head>"), []byte(meta), 1)
	// The account app too: the add-device origin (transfer.js) emits /d/ only
	// when the flag is on, else the old <sub>.<base>/claim URL (med-r1j2.13).
	h.appIndex = bytes.Replace(h.appIndex, []byte("<head>"), []byte(meta), 1)
}

// SetRequestInviteEmail adds a "request an invite" contact line (a mailto:
// link) to the base-domain landing page. Non-empty email → build landingIndex
// once, injected before </main>; empty email → leave landingIndex nil (the
// landing page is served verbatim, byte-identical to today). Setter rather
// than a New param to avoid churning the ~35 test call sites, mirroring
// SetMCPHandler. The email comes from the operator's REQUEST_INVITE_EMAIL env
// (cmd/cloud) and is HTML-escaped in both the visible text and the href.
func (h *Handler) SetRequestInviteEmail(email string) {
	if email == "" {
		return
	}
	h.landingIndex = injectRequestInvite(h.landingRaw, email)
}

// injectRequestInvite splices a plain <p> with a mailto: link before the
// </main> marker. The email is escaped in BOTH the visible text and the href
// (html.EscapeString neutralizes < > & " ', enough to stop element injection
// in the text and attribute breakout in the double-quoted href). No style=
// attr — the <p> inherits the landing page's existing styles (CSP forbids
// inline style anyway). Panics if </main> is absent, guarding a broken asset.
func injectRequestInvite(idx []byte, email string) []byte {
	const marker = "</main>"
	esc := html.EscapeString(email)
	inject := "  <p>Contact us if you'd like an invite and aren't sure where to get one: " +
		"<a href=\"mailto:" + esc + "\">" + esc + "</a></p>\n</main>"
	out := bytes.Replace(idx, []byte(marker), []byte(inject), 1)
	if bytes.Equal(out, idx) {
		panic("cloudserver: landing index.html missing </main> to inject request-invite line")
	}
	return out
}

// SetFeedbackRecipient emits the developer's age recipient pubkey to the app
// document as a <meta name="medtracker-feedback-age-recipient"> tag (read by
// web/cloud/js/feedback-config.js — an inline <script> would be blocked by our
// script-src 'self', same carrier as the food-db meta). Empty recipient →
// nothing emitted (the feedback feature is disabled; the endpoint also 503s).
// Setter rather than a New param to avoid churning the ~35 New call sites,
// mirroring SetRequestInviteEmail. The value is HTML-escaped and spliced right
// after <head> in the already-built appIndex. bd med-dni.1.
func (h *Handler) SetFeedbackRecipient(recipient string) {
	if recipient == "" {
		return
	}
	const marker = "<head>"
	inject := marker + "\n    <meta name=\"medtracker-feedback-age-recipient\" content=\"" +
		html.EscapeString(recipient) + "\">"
	out := bytes.Replace(h.appIndex, []byte(marker), []byte(inject), 1)
	if bytes.Equal(out, h.appIndex) {
		panic("cloudserver: appIndex missing <head> to inject feedback recipient meta")
	}
	h.appIndex = out
}

// SetMCPHandler wires the Task 2 hosted-remote streamable-HTTP MCP endpoint
// onto the router's "/mcp/<token>" path. Separate from New (rather than a
// constructor param) because it's built from *MCPRemoteAPI, which itself
// needs the router's account resolution at request time via
// AccountFromContext — a constructor-time cycle the two-step wiring avoids.
// Every existing router test leaves this nil, which 404s every /mcp/*
// request, same as an unmounted route.
func (h *Handler) SetMCPHandler(mcp http.Handler) {
	h.mcp = mcp
}

// SetFeedbackReader mounts the base-domain web-feedback queue endpoint (bd
// med-rbl.1). A setter, like SetMCPHandler, to avoid churning New's ~35 call
// sites. Leaving it nil 404s GET /api/feedback/queue.
func (h *Handler) SetFeedbackReader(reader http.Handler) {
	h.feedbackReader = reader
}

// BuildID exposes the asset fingerprint already served at GET /api/version, so
// /readyz can report which build answered without a second source of truth.
func (h *Handler) BuildID() string {
	return h.buildID
}

// injectCloudBoot splices the operator's default food-DB URL (as a
// CSP-safe <meta>, read by web/cloud/js/fooddb.js — an inline <script>
// would be blocked by our own script-src 'self', see setSecurityHeaders)
// and a classic (non-module) <script src="/js/cloud-boot.js"> tag right
// after <head>, served from cloudweb.FS's js/ directory via the default
// shell-fallback branch below. cloud-boot.js must run before every other
// web/static script — as a classic script it blocks parsing synchronously,
// setting window.__MEDTRACKER_CLOUD__ before messenger-adapter.js /
// data-store.js ever check it — so it goes first, ahead of
// even native-bootstrap.js. web/static/index.html itself stays untouched;
// this only rewrites the copy cmd/cloud serves.
func injectCloudBoot(idx []byte, foodDBURL string, trialAI, trialVoice bool, buildID, productName string) []byte {
	const marker = "<head>"
	// Flag only: the operator's food-DB host is private and must never reach
	// the browser (requests go through same-origin /api/food/*).
	inject := "<head>"
	if foodDBURL != "" {
		inject += "\n    <meta name=\"medtracker-food-db\" content=\"1\">"
	}
	inject += "\n    <meta name=\"medtracker-build-id\" content=\"" + html.EscapeString(buildID) + "\">"
	// The voice provisioner uses the same instance identity as the privacy page.
	inject += "\n    <meta name=\"medtracker-product-name\" content=\"" + html.EscapeString(productName) + "\">"
	if trialAI {
		inject += "\n    <meta name=\"medtracker-trial-ai\" content=\"1\">"
	}
	if trialVoice {
		inject += "\n    <meta name=\"medtracker-trial-voice\" content=\"1\">"
	}
	inject += "\n    <script src=\"/js/cloud-boot.js\"></script>"
	// Deferred module (unlike cloud-boot.js, which must block parsing): it only
	// compares the build-id meta above against GET /api/version and, on a
	// mismatch, offers the user a reload. Independent of unlock — a stale tab
	// should be told so whether or not the vault is open. See med-jb7.3.
	inject += "\n    <script type=\"module\" src=\"/js/update-check.js\"></script>"
	out := bytes.Replace(idx, []byte(marker), []byte(inject), 1)
	if bytes.Equal(out, idx) {
		panic("cloudserver: index.html missing <head> to inject cloud-boot.js")
	}
	return out
}

// setSecurityHeaders hardens the E2EE origin. The threat model
// (docs/cloud-crypto.md) rates on-origin XSS as catastrophic — it can read the
// in-memory DEK and drive the non-extractable LDK — and names a strict CSP with
// zero third-party script as the real defense. Script/style/img/default stay
// self-only (no inline script/style, WebAuthn isn't CSP-governed).
//
// appDocument scopes connect-src to a per-account egress allowlist for the app
// document ("/") only: 'self' + each provider host the account registered
// (https://) + the fixed https://api.elevenlabs.io (+ wss:). C2c food runs
// browser-direct calls to the user's own AI provider (aiclient.js) and food-DB
// (fooddb.js); rather than a wildcard `https:` that lets an on-origin XSS POST
// the in-memory DEK + decrypted records to ANY origin (rated catastrophic in
// docs/cloud-crypto.md), the client registers its provider HOSTNAMES after
// unlock (PUT /api/egress-hosts) and the server emits exactly those hosts here.
// No document on the origin ever serves a wildcard-`https:` connect-src, so an
// XSS spawning a same-origin child frame inherits this same scoped allowlist
// and gains no new egress reach. HONEST RESIDUAL: an XSS can call the
// registration endpoint to add an attacker host and then force a reload to pick
// up the widened CSP — strictly harder than today's instant arbitrary-origin
// exfil (needs persistence + a navigation), not a total close. Same-origin
// fallbacks (trial AI /api/trial/*, operator-default food-db /api/food/*) are
// 'self' and need no allowlist entry. The base-domain shell, the passkey
// ceremony pages (/unlock, /claim, /recover, /devices, /connectors), and the
// /static/* + /domain/* asset responses make no app-realm fetches and keep
// connect-src 'self'.
//
// appDocument loads the @elevenlabs/client voice SDK as an ES module, but from
// OUR OWN origin (/static/vendor/elevenlabs-client.min.js) — no third-party
// script executes on the DEK-bearing page, so script-src keeps 'self' (bd
// med-7e7.1). script-src is now 'self' with NO blob:/data: on any document
// (bd med-yor.8): the SDK used to build its AudioWorklets from blob: URLs (with
// a data: fallback), and because no engine ships `worklet-src` those loads are
// checked against script-src, which forced the widening. The worklet sources
// are now self-hosted at /static/vendor/worklets/*.js and passed to the SDK as
// `workletPaths` (web/static/js/features/elevenlabs-call.js), so the modules
// load same-origin and the blob:/data: allowance is dead — same reason
// worker-src/media-src no longer need blob: either (nothing else on the origin
// constructs a Worker or plays a blob: URL; the SDK's audio element uses
// srcObject, which CSP does not govern). TestSecurityHeaders_NoBlobOrDataScript
// fails if any of that silently comes back.
//
// KNOWN, PRE-EXISTING GAP (not introduced here): on engines where
// navigator.mediaDevices.getSupportedConstraints().sampleRate is false the SDK
// resamples via a libsamplerate worklet fetched from cdn.jsdelivr.net. That
// cross-origin script was already blocked by script-src 'self' before this
// change (blob:/data: never allowed it), so voice already degraded there; the
// SDK accepts a `libsampleratePath`, so self-hosting that file is the fix if it
// ever matters.
//
// wss://api.elevenlabs.io is listed explicitly: the voice SDK opens a wss:
// socket, and relying on the CSP3 https:→wss: scheme-coercion match is fragile
// across browsers (WebKit/iOS Safari has been inconsistent).
func setSecurityHeaders(w http.ResponseWriter, appDocument bool, egressHosts []string) {
	h := w.Header()
	connectSrc := "connect-src 'self'"
	if appDocument {
		connectSrc = buildConnectSrc(egressHosts)
	}
	h.Set("Content-Security-Policy", cspPolicy(connectSrc, ""))
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Strict-Transport-Security", "max-age=63072000; includeSubDomains")
}

// cspPolicy renders the origin's Content-Security-Policy. It is the single
// source of truth for the policy string — setSecurityHeaders emits it for every
// response, and the feedback reader page re-emits it with one narrow widening.
//
// mediaExtra is an additional source allowed for img-src and media-src ONLY
// ("" for none). The web-feedback reader page needs "blob:" there: the
// screenshots and voice memos it shows were decrypted in page memory and exist
// nowhere the origin could serve them from, so 'self' would block them outright.
// It is deliberately not plumbed into script-src / worker-src / default-src —
// TestSecurityHeaders_NoBlobOrDataScript pins that no document on this origin
// can execute script from a blob:/data: URL, and an image is not code.
func cspPolicy(connectSrc, mediaExtra string) string {
	imgSrc, mediaSrc := "'self'", "'self'"
	if mediaExtra != "" {
		imgSrc += " " + mediaExtra
		mediaSrc += " " + mediaExtra
	}
	return "default-src 'self'; script-src 'self'; style-src 'self'; img-src " + imgSrc +
		"; worker-src 'self'; media-src " + mediaSrc + "; " + connectSrc +
		"; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
}

// buildConnectSrc renders the app document's scoped connect-src directive:
// 'self', each stored provider host as https://<host>, and the fixed
// ElevenLabs voice host (https + wss). Hosts are already normalized/validated by
// the egress endpoint; there is deliberately no bare `https:` or `wss:` token.
func buildConnectSrc(hosts []string) string {
	var b strings.Builder
	b.WriteString("connect-src 'self'")
	for _, host := range hosts {
		b.WriteString(" https://")
		b.WriteString(host)
	}
	b.WriteString(" https://api.elevenlabs.io wss://api.elevenlabs.io")
	return b.String()
}

// appDocumentWithConnectOrigins describes THIS response's HTTPS connect-src,
// not a subsequently registered account policy. The cached template is never
// modified: another account/request must not inherit this response's hosts.
func appDocumentWithConnectOrigins(index []byte, hosts []string) []byte {
	origins := []string{}
	for _, source := range strings.Fields(buildConnectSrc(hosts)) {
		if strings.HasPrefix(source, "https://") {
			origins = append(origins, source)
		}
	}
	encoded, _ := json.Marshal(origins) // a slice of strings cannot fail
	meta := "<head>\n    <meta name=\"medtracker-connect-origins\" content=\"" + html.EscapeString(string(encoded)) + "\">"
	return bytes.Replace(index, []byte("<head>"), []byte(meta), 1)
}

// baseDomainStaticAssets are the only web/static files the base domain serves:
// the feedback reader's decrypt bundle, and the kit stylesheet + self-hosted
// fonts every shell page links (landing, /feedback, /s/ share landing —
// web/cloud/css/cloud.css carries tokens only, med-xso6.11). Exact paths, not
// a /static/ prefix — the base domain has no business serving the app tree.
var baseDomainStaticAssets = map[string]bool{
	feedbackAgeVendorPath:                          true,
	"/static/css/components.css":                   true,
	"/static/css/fonts.css":                        true,
	"/static/js/components/wg-icons.js":            true, // the invite landing's kit icons (med-ta2n.10)
	"/static/js/features/invite.js":                true, // the /d/ hand-off's InviteSheet.parseAddress (med-r1j2.4)
	"/static/fonts/space-grotesk-latin.woff2":      true,
	"/static/fonts/space-grotesk-latin-ext.woff2":  true,
	"/static/fonts/jetbrains-mono-latin.woff2":     true,
	"/static/fonts/jetbrains-mono-latin-ext.woff2": true,
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	host := stripPort(r.Host)
	// Strict connect-src 'self' by default. The app document ("/") overrides
	// this with its per-account scoped egress allowlist below, once the account
	// is resolved; every other path (shell, ceremony pages, /static/* + /domain/*
	// assets, /api/*) keeps 'self'.
	setSecurityHeaders(w, false, nil)
	if host == h.baseDomain {
		if h.serveAASA(w, r) || h.serveAssetLinks(w, r) {
			return
		}
		if h.landingIndex != nil && (r.URL.Path == "/" || r.URL.Path == "/index.html") {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(h.landingIndex)
			return
		}
		// The web-feedback reader (bd med-rbl) lives on the BASE domain, not a
		// subdomain: web feedback is anonymous, so there is no account to scope
		// it to, and this branch returns before the subdomain /api/ forward and
		// the ceremony-page switch below ever run. Both halves therefore have to
		// be handled here. Neither is an app document, so the strict
		// connect-src 'self' set above stands — the reader makes exactly one
		// same-origin fetch.
		switch r.URL.Path {
		case "/api/version":
			// Same unauthenticated build id the account subdomains serve below
			// (and the same value already in the app document's
			// <meta name="medtracker-build-id">) — no account, no user data.
			// It lives here too so CI can verify a deploy actually landed
			// without an account or a Portainer API key: Portainer answers its
			// redeploy webhook 204 and fetches asynchronously, so the webhook
			// alone proved nothing for five days of green deploys (bd med-m391).
			h.serveVersion(w, r)
			return
		case privacyPath:
			servePublicPage(w, h.privacyPage)
			return
		case supportPath:
			servePublicPage(w, h.supportPage)
			return
		case deleteAccountPath:
			servePublicPage(w, h.deletePage)
			return
		case feedbackReaderPath:
			noStore(w)
			// Decrypted attachments only exist in page memory, so they are shown
			// as blob: URLs; img-src/media-src 'self' would block them. Nothing
			// else about the policy moves — see cspPolicy.
			w.Header().Set("Content-Security-Policy", cspPolicy("connect-src 'self'", "blob:"))
			r.URL.Path = "/feedback.html"
		case feedbackQueuePath:
			if h.feedbackReader == nil {
				http.NotFound(w, r)
				return
			}
			h.feedbackReader.ServeHTTP(w, r)
			return
		}
		if baseDomainStaticAssets[r.URL.Path] {
			noStore(w)
			h.app.ServeHTTP(w, r)
			return
		}
		// Blind workout-share short links (med-1yi5): the read is an
		// unauthenticated capability, so it carries no account context and
		// forwarding this ONE prefix from the base branch is safe. Forward
		// ONLY this prefix, never all of /api/ — any other base-domain /api/
		// path still falls through to the shell and 404s.
		// The voice LLM relay's completion endpoint (med-h849.1) is the same
		// kind of capability: auth is the per-call token in the body, never the
		// Host, and the shared trial agent needs one fixed URL. Exact path only.
		// The anonymous iOS trial (med-o7zq.15) has no account either: its
		// subject is the App Attest key id, so it lives here and only here.
		// The invite landing's status read (med-ta2n.9) is token-free and
		// account-less too; base domain only (refused on account hosts below).
		// The invite request form (med-ta2n.14) has no account yet either.
		if strings.HasPrefix(r.URL.Path, "/api/s/") || strings.HasPrefix(r.URL.Path, inviteStatusPathPrefix) ||
			r.URL.Path == voiceLLMCompletionsPath || strings.HasPrefix(r.URL.Path, attestPathPrefix) ||
			r.URL.Path == inviteRequestsPath {
			if h.api == nil {
				http.NotFound(w, r)
				return
			}
			h.api.ServeHTTP(w, r)
			return
		}
		// The plain-camera landing page: any id shape serves the shell page
		// (the page itself reports unknown/expired ids from the API).
		// Same shape as feedbackReaderPath above.
		if strings.HasPrefix(r.URL.Path, "/s/") {
			noStore(w)
			r.URL.Path = "/share.html"
		}
		// The invite landing page (med-ta2n.9): any well-formed subdomain
		// serves it; the page (med-ta2n.10) asks /api/i/<sub> whether the
		// invite is live.
		// Strict default CSP (set above), like /s/.
		if invitePathPattern.MatchString(r.URL.Path) {
			noStore(w)
			if h.inviteIndex != nil {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.Write(h.inviteIndex)
				return
			}
			r.URL.Path = "/invite.html"
		}
		// The add-device hand-off (med-r1j2.4), the invite landing's twin:
		// static, no account lookup and no API read; strict default CSP.
		if handoffPathPattern.MatchString(r.URL.Path) {
			noStore(w)
			if h.handoffIndex != nil {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.Write(h.handoffIndex)
				return
			}
			r.URL.Path = "/handoff.html"
		}
		h.shell.ServeHTTP(w, r)
		return
	}

	sub, ok := strings.CutSuffix(host, "."+h.baseDomain)
	if !ok || sub == "" {
		http.NotFound(w, r)
		return
	}

	if h.serveAASA(w, r) || h.serveAssetLinks(w, r) {
		return
	}

	account, err := h.store.AccountBySubdomain(r.Context(), sub)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			// The marker tells the native shells this 404 is ours — no such
			// account (deleted, or a typo) — not a proxy's no-router 404 during a
			// redeploy; only then does the Android app forget the stored host
			// (bd med-nt9p.32.14). Only this branch sets it.
			w.Header().Set(accountGoneHeader, "1")
			http.NotFound(w, r)
			return
		}
		slog.Error("cloudserver: resolve account", "error", err, "subdomain", sub)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	r = r.WithContext(withAccount(r.Context(), account))

	// Ahead of the /api/ forward: the build id lives on the Handler (it is read
	// out of appIndex), not on any of the account-scoped API handlers.
	if r.URL.Path == "/api/version" {
		h.serveVersion(w, r)
		return
	}

	if strings.HasPrefix(r.URL.Path, "/api/") {
		// Base-domain only: an account host must not answer the anonymous trial
		// or the invite landing's status read, or the invite request form.
		if h.api == nil || strings.HasPrefix(r.URL.Path, attestPathPrefix) || strings.HasPrefix(r.URL.Path, inviteStatusPathPrefix) ||
			r.URL.Path == inviteRequestsPath {
			http.NotFound(w, r)
			return
		}
		h.api.ServeHTTP(w, r)
		return
	}

	// The passkey shell lives at signup.html (it self-selects claim wizard,
	// device-transfer claim, or unlock flow at runtime — see
	// web/cloud/js/app.js), reached via explicit paths: /unlock is the
	// warm/cold unlock landing page, /claim is the QR/typed-fallback
	// hand-off page (see web/cloud/js/transfer.js; its slot id + TK ride the
	// URL fragment, which browsers never send to the server), /recover is
	// the Emergency Kit redemption page (see web/cloud/js/recover.js), and
	// /devices + /connectors are kept for old links: the shell redirects them
	// client-side to the in-app Settings pages, except /devices?flow=emergency-kit
	// (the kit-rotation ceremony) — see web/cloud/js/app.js (med-xso6.25).
	// /connectors rather than /mcp: the relay's capability endpoint owns the
	// "/mcp/<token>" prefix below, and a shell page one slash away from it is a
	// trap for both readers and path matching.
	// The shell's own assets (css/js/vendor/sw.js) are root-relative — anything
	// that isn't "/", the shell's explicit paths, "/static/*" (the real app,
	// C1), or "/domain/*" (the runtime-agnostic BP/weight modules) is assumed
	// to be one of those and also goes to the shell.
	switch {
	case r.URL.Path == "/unlock" || r.URL.Path == "/claim" || r.URL.Path == "/recover" ||
		r.URL.Path == "/devices" || r.URL.Path == "/connectors":
		noStore(w)
		if h.shellIndex == nil {
			r.URL.Path = "/signup.html"
			h.shell.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(h.shellIndex)
		return
	case r.URL.Path == "/":
		// The app document holds the in-memory DEK + decrypted records; scope its
		// connect-src to this account's registered provider hosts (+ ElevenLabs).
		// A read failure degrades to the fixed allowlist (still no bare https:),
		// never to a wildcard.
		hosts, err := h.store.EgressHosts(r.Context(), account.ID)
		if err != nil {
			slog.Error("cloudserver: read egress hosts", "error", err, "subdomain", sub)
			hosts = nil
		}
		setSecurityHeaders(w, true, hosts)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
		w.Write(appDocumentWithConnectOrigins(h.appIndex, hosts))
		return
	case strings.HasPrefix(r.URL.Path, "/static/"):
		noStore(w)
		h.app.ServeHTTP(w, r)
		return
	case strings.HasPrefix(r.URL.Path, "/domain/"):
		noStore(w)
		h.domain.ServeHTTP(w, r)
		return
	case strings.HasPrefix(r.URL.Path, "/mcp/"):
		if h.mcp == nil {
			http.NotFound(w, r)
			return
		}
		h.mcp.ServeHTTP(w, r)
		return
	}
	noStore(w)
	h.shell.ServeHTTP(w, r)
}

// noStore is the explicit cache policy for every asset cmd/cloud serves, and
// mirrors bot mode (internal/server/server.go). Cloud has two kinds of asset:
// /static/* + /domain/* carry a `?v=<build_ts>` fingerprint, but the shell's own
// files (/js/cloud-boot.js, /js/sync.js, /sw.js — injected and root-relative)
// carry none at all, so nothing would ever bust them. Revalidating everything is
// the one policy that is correct for both; long-lived immutable caching would
// only be safe if EVERY path were fingerprinted, and the shell's are not.
func noStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
}

// accountCtxKey is the context key the resolved account is stashed under by
// ServeHTTP, so account-scoped API handlers (webauthn.go) don't need a second
// AccountBySubdomain round trip.
type accountCtxKey struct{}

func withAccount(ctx context.Context, a *cloudstore.Account) context.Context {
	return context.WithValue(ctx, accountCtxKey{}, a)
}

// AccountFromContext returns the account resolved for this request's
// subdomain host. Only set for requests routed through Handler's subdomain
// branch.
func AccountFromContext(ctx context.Context) (*cloudstore.Account, bool) {
	a, ok := ctx.Value(accountCtxKey{}).(*cloudstore.Account)
	return a, ok
}

// stripPort mirrors net/http's canonical host-header handling: dev requests
// carry a ":port" suffix (e.g. "acme.localhost:8080") that must not be
// compared against the bare base domain.
func stripPort(host string) string {
	if h, _, err := net.SplitHostPort(host); err == nil {
		return h
	}
	return host
}
