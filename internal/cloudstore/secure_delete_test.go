package cloudstore

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
)

// A readable reminder text blanked on scheduled_pushes is zeroed in its page,
// so after a checkpoint the database file no longer holds it (bd med-w6gx.59).
// The OFF case shows the check can fail.
func TestSecureDelete_BlankedReminderTextLeavesTheFile(t *testing.T) {
	const marker = "MARKER-reminder-text-7f3a91"
	for _, tc := range []struct {
		name   string
		pragma string
		want   bool
	}{
		{"as opened", "", false},
		{"secure_delete off", "PRAGMA secure_delete = OFF", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			path := filepath.Join(t.TempDir(), "cloud.db")
			d, err := storedb.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer d.Close()
			r, err := New(d)
			if err != nil {
				t.Fatal(err)
			}
			if tc.pragma != "" {
				if _, err := d.Exec(tc.pragma); err != nil {
					t.Fatal(err)
				}
			}
			now := time.Now().UTC()
			acc, err := r.CreateAccount(ctx, "acc-sd", "sd-otter-abc123", []byte("h"), now.Add(time.Hour), now, "", "", "")
			if err != nil {
				t.Fatal(err)
			}
			// Padded: the blanked row is written over the end of the old one.
			if _, err := d.Exec(
				`INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, tg_text) VALUES (?, ?, X'', ?)`,
				acc.ID, now.Add(time.Hour).Unix(), marker+strings.Repeat(".", 300)); err != nil {
				t.Fatal(err)
			}
			inFile := func() bool {
				t.Helper()
				if err := r.CheckpointTruncate(ctx); err != nil {
					t.Fatal(err)
				}
				raw, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				return bytes.Contains(raw, []byte(marker))
			}
			if !inFile() {
				t.Fatal("fixture: the text is not in the file before it is blanked")
			}
			if err := r.DeleteBot(ctx, acc.ID); err != nil {
				t.Fatal(err)
			}
			if got := inFile(); got != tc.want {
				t.Fatalf("blanked text in the database file = %v, want %v", got, tc.want)
			}
		})
	}
}

// The startup conversion of old mcp_remote rows runs on the pool's one
// connection and must leave its secure_delete on.
func TestSecureDelete_StaysOnAfterReseal(t *testing.T) {
	ctx := context.Background()
	d, err := storedb.Open(filepath.Join(t.TempDir(), "cloud.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	r, err := New(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ResealMCPRemoteToken(ctx, "acc", "old", []byte("ct"), []byte("n")); err != nil {
		t.Fatal(err)
	}
	if err := r.ResealMCPRemotePairingKey(ctx, "acc", []byte("ct"), []byte("n")); err != nil {
		t.Fatal(err)
	}
	var on int
	if err := d.QueryRow(`PRAGMA secure_delete`).Scan(&on); err != nil {
		t.Fatal(err)
	}
	if on != 1 {
		t.Fatalf("secure_delete after a reseal = %d, want 1", on)
	}
}
