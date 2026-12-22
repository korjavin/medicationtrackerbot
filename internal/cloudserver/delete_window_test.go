package cloudserver

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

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
