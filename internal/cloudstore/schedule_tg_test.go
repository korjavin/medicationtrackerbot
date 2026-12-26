package cloudstore

import (
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"path"
	"testing"
	"testing/fstest"
	"time"

	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
	"github.com/pressly/goose/v3"
)

// telegramPlan reads the two migration-041 columns, "NULL/NULL" when empty.
func telegramPlan(t *testing.T, d *storedb.DB, id string) string {
	t.Helper()
	var fire, upload sql.NullInt64
	if err := d.QueryRowContext(t.Context(),
		`SELECT last_schedule_tg_fire_unix, last_schedule_tg_upload_unix FROM sync_state WHERE account_id = ?`, id).Scan(&fire, &upload); err != nil {
		t.Fatalf("%s: %v", id, err)
	}
	show := func(n sql.NullInt64) string {
		if !n.Valid {
			return "NULL"
		}
		return fmt.Sprint(n.Int64)
	}
	return show(fire) + "/" + show(upload)
}

// Migration 041 on a database at 040 with old rows (bd med-xpso): the time
// comes from the last upload's own rows, for a chat linked by then, or stays
// empty. Down and up again gives the same.
func TestMigration041_FillsFromTheLastPlanOnly(t *testing.T) {
	d, err := storedb.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	if err := goose.SetDialect("sqlite3"); err != nil {
		t.Fatal(err)
	}
	goose.SetBaseFS(migrationsFS)
	goose.SetLogger(goose.NopLogger())
	if err := goose.UpTo(d.DB, "migrations", 40); err != nil {
		t.Fatal(err)
	}
	type row struct {
		fire             int64
		delivery, origin string
	}
	const upload = 10_000 // the last upload of every account that has one
	cases := []struct {
		name          string
		upload, empty any
		rows          []row
		want          string
		linked        any // chat linked at; no bot row when nil
	}{
		{"telegram", upload, 0, []row{{9_000, "telegram", "client"}, {11_000, "telegram", "client"}, {12_000, "telegram", "client"}}, "12000/10000", upload},
		{"both", upload, 0, []row{{12_000, "both", "client"}}, "12000/10000", upload},
		{"push only, Telegram before", upload, 0, []row{{9_000, "telegram", "client"}, {12_000, "webpush", "client"}}, "NULL/NULL", upload},
		{"empty plan, Telegram before", upload, 1, []row{{9_000, "telegram", "client"}}, "NULL/NULL", upload},
		{"only reminder cancelled, an older plan's row left", upload, 0, []row{{9_999, "telegram", "client"}}, "NULL/NULL", upload},
		{"only reminder cancelled, no row left", upload, 0, nil, "NULL/NULL", upload},
		{"only reminder due when the plan arrived", upload, 0, []row{{upload, "telegram", "client"}}, "NULL/NULL", upload},
		{"only a relay repeat after the upload", upload, 0, []row{{12_000, "telegram", "relay_refire"}}, "NULL/NULL", upload},
		{"no upload on record, old rows", nil, nil, []row{{12_000, "telegram", "client"}}, "NULL/NULL", upload},
		{"Telegram and push at the last time", upload, 0, []row{{12_000, "telegram", "client"}, {12_000, "webpush", "client"}}, "12000/10000", upload},
		{"push only after the last Telegram reminder", upload, 0, []row{{11_000, "telegram", "client"}, {12_000, "webpush", "client"}}, "NULL/NULL", upload},
		{"not linked", upload, 0, []row{{12_000, "telegram", "client"}}, "NULL/NULL", nil},
		{"linked again after the upload", upload, 0, []row{{12_000, "telegram", "client"}}, "NULL/NULL", upload + 1},
		{"never uploaded", nil, nil, nil, "NULL/NULL", upload},
	}
	for _, tc := range cases {
		if _, err := d.ExecContext(t.Context(), `INSERT INTO sync_state (account_id, last_schedule_unix, last_schedule_empty) VALUES (?, ?, ?)`, tc.name, tc.upload, tc.empty); err != nil {
			t.Fatal(err)
		}
		if tc.linked != nil {
			if _, err := d.ExecContext(t.Context(), `INSERT INTO tg_bots (account_id, bot_id, bot_username, token_ct, token_nonce, kind, webhook_secret, created_at_unix, chat_id, linked_at_unix) VALUES (?, 1, 'b', X'', X'', 'byo', 's', 1, 7, ?)`, tc.name, tc.linked); err != nil {
				t.Fatal(err)
			}
		}
		for _, r := range tc.rows {
			if _, err := d.ExecContext(t.Context(), `INSERT INTO scheduled_pushes (account_id, fire_at_unix, ct, delivery, origin, sent_at_unix) VALUES (?, ?, X'', ?, ?, ?)`, tc.name, r.fire, r.delivery, r.origin, r.fire); err != nil {
				t.Fatal(err)
			}
		}
	}
	check := func() {
		t.Helper()
		if err := goose.Up(d.DB, "migrations"); err != nil {
			t.Fatal(err)
		}
		for _, tc := range cases {
			if got := telegramPlan(t, d, tc.name); got != tc.want {
				t.Errorf("%s: %s, want %s", tc.name, got, tc.want)
			}
		}
	}
	check()

	// A rollback: the previous version starts on the upgraded database.
	previous := fstest.MapFS{}
	files, err := fs.Glob(migrationsFS, "migrations/*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if path.Base(f) < "041_" {
			data, err := fs.ReadFile(migrationsFS, f)
			if err != nil {
				t.Fatal(err)
			}
			previous[f] = &fstest.MapFile{Data: data}
		}
	}
	if err := d.Migrate(previous, "migrations"); err != nil {
		t.Fatalf("the previous version does not start: %v", err)
	}

	goose.SetBaseFS(migrationsFS)
	if err := goose.DownTo(d.DB, "migrations", 40); err != nil {
		t.Fatal(err)
	}
	check()
}

// Every kind of upload sets the Telegram time of its plan, and one without
// Telegram reminders clears it; a rejected one changes nothing. After 90 days
// it is forgotten (bd med-xpso).
func TestReplaceSchedule_TelegramPlan(t *testing.T) {
	r := setupRepo(t)
	now := time.Unix(1_800_000_000, 0).UTC()
	plan := func(delivery string) []ScheduledPushInput {
		return []ScheduledPushInput{ // the last one is not the last in the list
			{FireAt: now.Add(2 * time.Hour), Delivery: delivery, TGText: "X", CT: []byte("ct")},
			{FireAt: now.Add(time.Hour), Delivery: delivery, TGText: "X", CT: []byte("ct")},
		}
	}
	link := func(id string) {
		t.Helper()
		linkTestBot(t, r, id)
		if err := r.LinkChat(t.Context(), id, "s", 7, now); err != nil {
			t.Fatal(err)
		}
	}
	mixed := func(last ...string) []ScheduledPushInput {
		out := []ScheduledPushInput{{FireAt: now.Add(time.Hour), Delivery: DeliveryTelegram}}
		for _, d := range last {
			out = append(out, ScheduledPushInput{FireAt: now.Add(2 * time.Hour), Delivery: d})
		}
		return out
	}
	const set, none = "1800007200/1800000000", "NULL/NULL"
	fence := &ScheduleFence{Generation: 1}
	for name, upload := range map[string]func(id string, e []ScheduledPushInput) error{
		"plain": func(id string, e []ScheduledPushInput) error { return r.ReplaceSchedule(t.Context(), id, e, now) },
		"fenced": func(id string, e []ScheduledPushInput) error {
			return r.ReplaceScheduleFenced(t.Context(), id, e, fence, true, now)
		},
		"fenced, with chains": func(id string, e []ScheduledPushInput) error {
			_, err := r.ReplaceScheduleChains(t.Context(), id, e, fence, &ScheduleChains{}, true, now)
			return err
		},
	} {
		link(name)
		for _, step := range []struct {
			entries []ScheduledPushInput
			want    string
		}{
			{plan(DeliveryTelegram), set}, {plan(DeliveryWebPush), none}, {plan(DeliveryBoth), set}, {nil, none},
			{mixed(DeliveryWebPush, DeliveryTelegram), set}, {mixed(DeliveryWebPush), none}, {mixed(DeliveryBoth, DeliveryWebPush), set},
		} {
			if err := upload(name, step.entries); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
			if got := telegramPlan(t, r.db, name); got != step.want {
				t.Errorf("%s, %+v: %s, want %s", name, step.entries, got, step.want)
			}
		}
	}

	if _, err := r.db.ExecContext(t.Context(), `UPDATE sync_state SET last_seq = 9, schedule_seq = 9 WHERE account_id = 'fenced'`); err != nil {
		t.Fatal(err)
	}
	if err := r.ReplaceScheduleFenced(t.Context(), "fenced", nil, fence, true, now); !errors.Is(err, ErrScheduleStale) {
		t.Fatalf("stale upload: %v", err)
	}
	if got := telegramPlan(t, r.db, "fenced"); got != set {
		t.Errorf("after a rejected upload: %s, want %s", got, set)
	}

	for _, step := range []struct {
		cutoff time.Time
		want   string
	}{{now.Add(-time.Second), set}, {now, none}} {
		if err := r.ForgetTelegramPlans(t.Context(), step.cutoff); err != nil {
			t.Fatal(err)
		}
		if got := telegramPlan(t, r.db, "plain"); got != step.want {
			t.Errorf("forget up to %v: %s, want %s", step.cutoff, got, step.want)
		}
	}
}

// Every way a chat link ends clears the plan's Telegram time, an upload without
// a linked chat keeps none, and linking again brings nothing back (bd med-xpso).
func TestTelegramPlan_EndsWithTheLink(t *testing.T) {
	r := setupRepo(t)
	now := time.Unix(1_800_000_000, 0).UTC()
	const set, none = "1800007200/1800000000", "NULL/NULL"
	bot := TGBot{BotID: 2, BotUsername: "b2", TokenCT: []byte("x"), TokenNonce: []byte("y"), Kind: "managed", WebhookSecret: "s", CreatedAt: now}
	for name, unlink := range map[string]func(id string) error{
		"unlink": func(id string) error { return r.DeleteBot(t.Context(), id) },
		"new BYO bot": func(id string) error {
			b := bot
			b.AccountID = id
			return r.UpsertBot(t.Context(), b)
		},
		"new managed bot": func(id string) error {
			if err := r.CreatePending(t.Context(), "suggested", id, now, now.Add(time.Hour)); err != nil {
				return err
			}
			b := bot
			b.AccountID = id
			written, err := r.UpsertManagedBotIfPending(t.Context(), b, "suggested", now)
			if err == nil && !written {
				err = errors.New("not written")
			}
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			id := name
			step := func(what, want string, err error) {
				t.Helper()
				if err != nil {
					t.Fatalf("%s: %v", what, err)
				}
				if got := telegramPlan(t, r.db, id); got != want {
					t.Errorf("%s: %s, want %s", what, got, want)
				}
			}
			upload := func() error {
				return r.ReplaceSchedule(t.Context(), id, []ScheduledPushInput{{FireAt: now.Add(2 * time.Hour), Delivery: DeliveryTelegram, TGText: "X"}}, now)
			}
			link := func() error { return r.LinkChat(t.Context(), id, "s", 7, now) }
			linkTestBot(t, r, id)
			if err := link(); err != nil {
				t.Fatal(err)
			}
			step("upload", set, upload())
			step("Start pressed again in the same chat", set, link())
			step("the link ends", none, unlink(id))
			step("late upload from another device", none, upload())
			if name == "unlink" {
				linkTestBot(t, r, id)
			}
			step("linked again", none, link())
			step("fresh plan", set, upload())
		})
	}
}
