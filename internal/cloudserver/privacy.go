package cloudserver

import (
	"bytes"
	"html"
	"log/slog"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/korjavin/medicationtrackerbot/docs"
	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
)

// privacyPath is the public privacy policy (bd med-9u3s): the store listings
// and the native shells link https://<base>/privacy, so the policy no longer
// depends on the GitHub repo being public. Base host only, strict default CSP —
// the page is static HTML with no script.
const privacyPath = "/privacy"

var privacyEffective = regexp.MustCompile(`Effective (\d{4}-\d{2}-\d{2})`)

// privacyContact is the policy's contact address: PRIVACY_CONTACT, else
// SMTP_FROM. Empty = the page points at the in-app feedback form only.
func privacyContact() string {
	if c := os.Getenv("PRIVACY_CONTACT"); c != "" {
		return c
	}
	return os.Getenv("SMTP_FROM")
}

// The public support and account-deletion pages (bd med-w6gx.38), served like
// the policy: base host only, strict default CSP, no script. Play links
// /delete-account, the App Store listing links /support.
const (
	supportPath       = "/support"
	deleteAccountPath = "/delete-account"
)

// plainEmail has no character that HTML, markdown or a mailto: URL treats
// specially, so such an address needs no escaping in any of them.
// The part before the @ is dot-separated atoms (RFC 5322). The domain labels are
// goldmark's emailDomainRegexp (util/util.go): an address it would not autolink
// must not pass.
var plainEmail = regexp.MustCompile(`^[A-Za-z0-9_+-]+(\.[A-Za-z0-9_+-]+)*@[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$`)

// renderSupportPages renders both pages by path, or none without a contact:
// they must not go public with no way to reach us.
func renderSupportPages(host, contact, name, operator string) map[string][]byte {
	if contact == "" {
		return nil
	}
	return map[string][]byte{
		supportPath:       renderPublicPage(docs.Support, host, contact, name, operator),
		deleteAccountPath: renderPublicPage(docs.DeleteAccount, host, contact, name, operator),
	}
}

// supportContact is SUPPORT_CONTACT, the address both pages show; empty = the
// pages are off. Anything but a plain address counts as empty; the warning
// never carries the value.
func supportContact() string {
	c := os.Getenv("SUPPORT_CONTACT")
	// 64 before the @ and 254 in all are the SMTP limits (RFC 5321).
	if c != "" && (!plainEmail.MatchString(c) || strings.Index(c, "@") > 64 || len(c) > 254) {
		slog.Warn("cloudserver: SUPPORT_CONTACT is not a plain email address, /support and /delete-account stay off")
		return ""
	}
	return c
}

// ProductName is the name this server goes by (PRIVACY_NAME).
func ProductName() string { return privacyEnv("PRIVACY_NAME", "MyHealthBot") }

// privacyEnv returns env var k, or def when unset/empty.
func privacyEnv(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// defaultOperator is what the public pages say with PRIVACY_OPERATOR unset.
const defaultOperator = "its developer"

// appNameTags are the <meta> tags that carry the public names of the operator
// and of the companies behind the trial AI into the app's copy (read by
// web/cloud/js/operator-name.js, bd med-w6gx.43). A name gets no tag, and the
// app says its fallback words, when it is unset, is the pages' default operator
// spelled out, or is not one line of at most 100 printable characters. The
// warning never carries the value. ios/bundle-web.sh writes the same tags.
func appNameTags() string {
	var tags strings.Builder
	for _, n := range []struct{ env, value, meta string }{
		{"PRIVACY_OPERATOR", os.Getenv("PRIVACY_OPERATOR"), "medtracker-operator-name"},
		{"TRIAL_AI_PROVIDER_NAME", os.Getenv("TRIAL_AI_PROVIDER_NAME"), "medtracker-ai-provider-name"},
		{"TRIAL_AI_PHOTO_PROVIDER_NAME", os.Getenv("TRIAL_AI_PHOTO_PROVIDER_NAME"), "medtracker-ai-photo-provider-name"},
	} {
		v, ok := publicName(n.value)
		if !ok {
			slog.Warn("cloudserver: name is not one line of at most 100 printable characters, the app shows its fallback words", "env", n.env)
		}
		if v == "" || v == defaultOperator {
			continue
		}
		tags.WriteString("\n    <meta name=\"" + n.meta + "\" content=\"" + html.EscapeString(v) + "\">")
	}
	return tags.String()
}

// publicName trims a name setting; ok is false, and the name empty, when it is
// not one line of at most 100 printable characters.
func publicName(value string) (name string, ok bool) {
	v := strings.TrimSpace(value)
	if !utf8.ValidString(v) || utf8.RuneCountInString(v) > 100 || strings.ContainsFunc(v, func(r rune) bool { return !unicode.IsPrint(r) }) {
		return "", false
	}
	return v, true
}

// trialAICompany fills {{TRIAL_AI_COMPANY}} in the policy: " (Company)", both
// companies when photos go to another one, or nothing when unset. Same settings
// and words as trialAIProvider in web/cloud/js/operator-name.js, so the policy
// and the trial consent name the same company.
func trialAICompany() string {
	company, _ := publicName(os.Getenv("TRIAL_AI_PROVIDER_NAME"))
	if company == "" {
		return ""
	}
	if photos, _ := publicName(os.Getenv("TRIAL_AI_PHOTO_PROVIDER_NAME")); photos != "" && photos != company {
		company += " for text, " + photos + " for photos"
	}
	return " (" + company + ")"
}

// renderPublicPage renders one of docs/privacy-policy.md, support.md and
// delete-account.md (once, in New) with the
// {{HOST}}, {{CONTACT}}, {{NAME}}, {{OPERATOR}}, {{TRIAL_AI_COMPANY}} and {{DELETE_DAYS}} placeholders filled in before parsing, so the repo
// text carries no domain or address, and the deletion window is the CLI's. goldmark escapes raw HTML by default (no
// WithUnsafe), so neither the markdown nor the env values can inject markup.
// The first line, "# <title>", is also the HTML title.
func renderPublicPage(md []byte, host, contact, name, operator string) []byte {
	// One pass, so no value is re-expanded. A contact without "@" is not an
	// autolink (goldmark would drop <...> as raw HTML): use the feedback-form text.
	pairs := []string{"{{CONTACT}}", contact}
	if !strings.Contains(contact, "@") {
		pairs = []string{"<{{CONTACT}}>", "the in-app feedback form", "{{CONTACT}}", ""}
	}
	pairs = append(pairs, "{{NAME}}", name, "{{OPERATOR}}", operator, "{{HOST}}", host,
		"{{TRIAL_AI_COMPANY}}", trialAICompany(),
		"{{DELETE_DAYS}}", strconv.Itoa(cloudstore.DeleteRequestDays))
	src := []byte(strings.NewReplacer(pairs...).Replace(string(md)))
	title, _, _ := strings.Cut(strings.TrimPrefix(string(src), "# "), "\n")
	gm := goldmark.New(goldmark.WithExtensions(extension.Table))
	doc := gm.Parser().Parse(text.NewReader(src))
	// Repo-relative links (cloud-mode.md#…) resolve to nothing on this host;
	// keep their text, drop the link.
	ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if l, ok := n.(*ast.Link); ok && entering && !strings.Contains(string(l.Destination), "://") {
			p := l.Parent()
			for c := l.FirstChild(); c != nil; {
				next := c.NextSibling()
				p.InsertBefore(p, l, c)
				c = next
			}
			p.RemoveChild(p, l)
			return ast.WalkSkipChildren, nil
		}
		return ast.WalkContinue, nil
	})
	var body bytes.Buffer
	if err := gm.Renderer().Render(&body, src, doc); err != nil {
		panic("cloudserver: render public page: " + err.Error())
	}
	var b bytes.Buffer
	b.WriteString(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>` + html.EscapeString(title) + `</title>
<link rel="stylesheet" href="/css/cloud.css">
<link rel="stylesheet" href="/static/css/fonts.css">
</head>
<body>
<main class="landing privacy">
`)
	b.Write(body.Bytes())
	if m := privacyEffective.FindSubmatch(md); m != nil {
		b.WriteString(`<footer class="muted">Last updated ` + html.EscapeString(string(m[1])) + ".</footer>\n")
	}
	b.WriteString("</main>\n</body>\n</html>\n")
	return b.Bytes()
}

func servePublicPage(w http.ResponseWriter, page []byte) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	// Changes ship with a deploy; an hour of staleness is fine for a policy.
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.Write(page)
}
