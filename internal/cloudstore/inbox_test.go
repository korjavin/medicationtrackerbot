package cloudstore

import (
	"context"
	"io/fs"
	"path"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
	"github.com/pressly/goose/v3"
)

// bd med-w6gx.62: every branch of the claim, on one event per case.
func TestClaimInboxEvent(t *testing.T) {
	const ttl = 150 * time.Second
	t0 := time.Unix(1_790_000_000, 0)
	type call struct {
		holder string
		wrote  bool
		after  time.Duration
		want   InboxClaim
	}
	for name, calls := range map[string][]call{
		"free, then held by another": {
			{"a", false, 0, InboxClaimMine},
			{"b", false, ttl - time.Second, InboxClaimHeld},
		},
		"a renew extends it": {
			{"a", false, 0, InboxClaimMine},
			{"a", false, 100 * time.Second, InboxClaimMine},
			{"b", false, 200 * time.Second, InboxClaimHeld},
			{"b", false, 250 * time.Second, InboxClaimMine},
		},
		"expired before a save: taken over, the old holder is fenced off": {
			{"a", false, 0, InboxClaimMine},
			{"b", false, ttl, InboxClaimMine},
			{"a", false, ttl, InboxClaimHeld},
			{"a", true, ttl, InboxClaimHeld},
		},
		"expired but nobody took it: still the holder's": {
			{"a", false, 0, InboxClaimMine},
			{"a", true, 2 * ttl, InboxClaimMine},
		},
		"expired after a save: never taken over": {
			{"a", false, 0, InboxClaimMine},
			{"a", true, 0, InboxClaimMine},
			{"b", false, ttl - time.Second, InboxClaimHeld},
			{"b", false, ttl, InboxClaimAbandoned},
			{"b", true, ttl, InboxClaimHeld},
			{"a", false, 2 * ttl, InboxClaimMine},
		},
		"a renew keeps the save mark": {
			{"a", false, 0, InboxClaimMine},
			{"a", true, 0, InboxClaimMine},
			{"a", false, 0, InboxClaimMine},
			{"b", false, ttl, InboxClaimAbandoned},
		},
		"a save needs a claim first": {
			{"a", true, 0, InboxClaimHeld},
			{"b", false, 0, InboxClaimMine},
		},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			r, id := inboxRepoWithEvent(t)
			for i, c := range calls {
				got, err := r.ClaimInboxEvent(ctx, "acc-1", id, c.holder, c.wrote, t0.Add(c.after), ttl)
				if err != nil || got != c.want {
					t.Fatalf("call %d %+v = %q, %v", i, c, got, err)
				}
			}
			if events, err := r.ListInboxEvents(ctx, "acc-1", 10); err != nil || len(events) != 1 {
				t.Fatalf("a claim must not hide or remove the event: %+v %v", events, err)
			}
			if got, err := r.ClaimInboxEvent(ctx, "acc-2", id, "x", false, t0, ttl); err != nil || got != InboxClaimGone {
				t.Fatalf("another account = %q, %v", got, err)
			}
			if err := r.DeleteInboxEvent(ctx, "acc-1", id); err != nil {
				t.Fatal(err)
			}
			if got, err := r.ClaimInboxEvent(ctx, "acc-1", id, "a", false, t0, ttl); err != nil || got != InboxClaimGone {
				t.Fatalf("after the ack = %q, %v", got, err)
			}
		})
	}
}

func TestClaimInboxEvent_OneWinner(t *testing.T) {
	r, id := inboxRepoWithEvent(t)
	var wg sync.WaitGroup
	won := make(chan string, 20)
	for i := range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			holder := string(rune('a' + i))
			got, err := r.ClaimInboxEvent(context.Background(), "acc-1", id, holder, false, time.Unix(100, 0), time.Minute)
			if err != nil {
				t.Error(err)
			}
			if got == InboxClaimMine {
				won <- holder
			}
		}()
	}
	wg.Wait()
	if len(won) != 1 {
		t.Fatalf("%d winners, want 1", len(won))
	}
}

func inboxRepoWithEvent(t *testing.T) (*Repo, int64) {
	t.Helper()
	ctx := context.Background()
	r := setupRepo(t)
	if _, err := r.db.ExecContext(ctx, `INSERT INTO accounts (id, subdomain, created_at_unix) VALUES ('acc-1', 'one', 1), ('acc-2', 'two', 1)`); err != nil {
		t.Fatal(err)
	}
	if err := r.AppendInboxEvent(ctx, "acc-1", []byte{1}, time.Unix(1, 0)); err != nil {
		t.Fatal(err)
	}
	events, err := r.ListInboxEvents(ctx, "acc-1", 1)
	if err != nil || len(events) != 1 {
		t.Fatalf("queued: %+v %v", events, err)
	}
	return r, events[0].ID
}

// Migration 040 on a database with queued events; then the previous version's
// migrations on the upgraded database (a rollback of the binary leaves the
// columns there), and Down.
func TestMigration040InboxClaim(t *testing.T) {
	ctx := context.Background()
	d, err := storedb.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	previous := fstest.MapFS{}
	files, err := fs.Glob(migrationsFS, "migrations/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if strings.HasPrefix(path.Base(f), "040_") {
			continue
		}
		data, err := fs.ReadFile(migrationsFS, f)
		if err != nil {
			t.Fatal(err)
		}
		previous[f] = &fstest.MapFile{Data: data}
	}
	if err := d.Migrate(previous, "migrations"); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`INSERT INTO accounts (id, subdomain, created_at_unix) VALUES ('acc-1', 'one', 1)`,
		`INSERT INTO inbox_events (account_id, created_at_unix, ct) VALUES ('acc-1', 10, x'0102')`,
	} {
		if _, err := d.ExecContext(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}

	r, err := New(d)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := r.ClaimInboxEvent(ctx, "acc-1", 1, "a", false, time.Unix(20, 0), time.Minute); err != nil || got != InboxClaimMine {
		t.Fatalf("claim on a row queued before the migration = %q, %v", got, err)
	}

	if err := d.Migrate(previous, "migrations"); err != nil {
		t.Fatalf("the previous version does not start on the upgraded database: %v", err)
	}
	if err := r.AppendInboxEvent(ctx, "acc-1", []byte{3}, time.Unix(30, 0)); err != nil {
		t.Fatal(err)
	}

	goose.SetBaseFS(migrationsFS)
	if err := goose.DownTo(d.DB, "migrations", 39); err != nil {
		t.Fatal(err)
	}
	events, err := r.ListInboxEvents(ctx, "acc-1", 10)
	if err != nil || len(events) != 2 || string(events[0].CT) != "\x01\x02" || events[0].CreatedAt.Unix() != 10 {
		t.Fatalf("queued events after Down: %+v %v", events, err)
	}
}
