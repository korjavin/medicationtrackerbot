package cloudstore

import (
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"regexp"
	"slices"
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
		{"telegram", upload, 0, []row{{9_000, "telegram", "client"}, {11_000, "telegram", "client"}, {12_000, "telegram", "client"}}, "12000/10000", upload - 1},
		{"both", upload, 0, []row{{12_000, "both", "client"}}, "12000/10000", upload - 1},
		{"push only, Telegram before", upload, 0, []row{{9_000, "telegram", "client"}, {12_000, "webpush", "client"}}, "NULL/NULL", upload - 1},
		{"empty plan, Telegram before", upload, 1, []row{{9_000, "telegram", "client"}}, "NULL/NULL", upload - 1},
		{"only reminder cancelled, an older plan's row left", upload, 0, []row{{9_999, "telegram", "client"}}, "NULL/NULL", upload - 1},
		{"only reminder cancelled, no row left", upload, 0, nil, "NULL/NULL", upload - 1},
		{"only reminder due when the plan arrived", upload, 0, []row{{upload, "telegram", "client"}}, "NULL/NULL", upload - 1},
		{"only a relay repeat after the upload", upload, 0, []row{{12_000, "telegram", "relay_refire"}}, "NULL/NULL", upload - 1},
		{"no upload on record, old rows", nil, nil, []row{{12_000, "telegram", "client"}}, "NULL/NULL", upload - 1},
		{"Telegram and push at the last time", upload, 0, []row{{12_000, "telegram", "client"}, {12_000, "webpush", "client"}}, "12000/10000", upload - 1},
		{"push only after the last Telegram reminder", upload, 0, []row{{11_000, "telegram", "client"}, {12_000, "webpush", "client"}}, "NULL/NULL", upload - 1},
		{"last reminder cancelled, the one before it sent", upload, 0, []row{{11_000, "telegram", "client"}}, "11000/10000", upload - 1},
		{"last reminder cancelled, a push-only one left", upload, 0, []row{{10_500, "telegram", "client"}, {11_000, "webpush", "client"}}, "NULL/NULL", upload - 1},
		{"not linked", upload, 0, []row{{12_000, "telegram", "client"}}, "NULL/NULL", nil},
		{"linked again after the upload", upload, 0, []row{{12_000, "telegram", "client"}}, "NULL/NULL", upload + 1},
		{"linked in the second of the upload", upload, 0, []row{{12_000, "telegram", "client"}}, "NULL/NULL", upload},
		{"never uploaded", nil, nil, nil, "NULL/NULL", upload - 1},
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

// The clearing lives in triggers (bd med-xpso). A later migration that rebuilds
// tg_bots or sync_state drops them without a word: create them again there.
func TestTelegramPlan_TriggersExist(t *testing.T) {
	r := setupRepo(t)
	for name, table := range map[string]string{
		"tg_bots_delete_forgets_plan":      "tg_bots",
		"tg_bots_chat_forgets_plan":        "tg_bots",
		"sync_state_schedule_forgets_plan": "sync_state",
	} {
		var got string
		if err := r.db.QueryRowContext(t.Context(), `SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND name = ?`, name).Scan(&got); err != nil || got != table {
			t.Errorf("trigger %s on %q (%v), want on %s", name, got, err, table)
		}
	}
	var left int
	if err := r.db.QueryRowContext(t.Context(), `SELECT count(*) FROM sqlite_master WHERE name LIKE 'tmp_041%'`).Scan(&left); err != nil || left != 0 {
		t.Errorf("%d helper indexes left behind (%v)", left, err)
	}
}

// The one line the operator runs daily while an older version stays in service
// (docs/cloud-operations-security.md) clears plans of 90 days and nothing else.
func TestTelegramPlan_ExpiryByHand(t *testing.T) {
	doc, err := os.ReadFile("../../docs/cloud-operations-security.md")
	if err != nil {
		t.Fatal(err)
	}
	stmt := regexp.MustCompile(`UPDATE sync_state SET last_schedule_tg_[^"]*`).FindAllString(string(doc), -1)
	if len(stmt) != 1 {
		t.Fatalf("%d statements in the document, want 1", len(stmt))
	}
	r := setupRepo(t)
	now := time.Now()
	for id, age := range map[string]time.Duration{"old": 90*24*time.Hour + time.Minute, "young": 90*24*time.Hour - time.Minute} {
		linkTestBot(t, r, id)
		if err := r.LinkChat(t.Context(), id, "s", 7, now); err != nil {
			t.Fatal(err)
		}
		at := now.Add(-age)
		if err := r.ReplaceSchedule(t.Context(), id, []ScheduledPushInput{{FireAt: at.Add(time.Hour), Delivery: DeliveryTelegram, TGText: "X"}}, at); err != nil {
			t.Fatal(err)
		}
	}
	rest := func() (out string) {
		t.Helper()
		if err := r.db.QueryRowContext(t.Context(), `SELECT group_concat(account_id || last_seq || last_schedule_unix || last_schedule_empty) FROM (SELECT * FROM sync_state ORDER BY account_id)`).Scan(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	young, before := telegramPlan(t, r.db, "young"), rest()
	res, err := r.db.ExecContext(t.Context(), stmt[0])
	if err != nil {
		t.Fatal(err)
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		t.Errorf("%d rows changed (%v), want 1", n, err)
	}
	if got := telegramPlan(t, r.db, "old"); got != "NULL/NULL" {
		t.Errorf("old: %s", got)
	}
	if got := telegramPlan(t, r.db, "young"); got != young || young == "NULL/NULL" {
		t.Errorf("young: %s, was %s", got, young)
	}
	if got := rest(); got != before {
		t.Errorf("other columns changed: %s, was %s", got, before)
	}
}

// Every way a chat link ends clears the plan's Telegram time, an upload without
// a linked chat keeps none, and linking again brings nothing back (bd med-xpso).
// The link functions know nothing of the columns, so this also holds for an older
// server on this database; its uploads are oldUpload.
func TestTelegramPlan_EndsWithTheLink(t *testing.T) {
	r := setupRepo(t)
	now := time.Unix(1_800_000_000, 0).UTC()
	const set, none = "1800007200/1800000000", "NULL/NULL"
	// The upload of the version before migration 041 (push.go at 0a08706ee).
	oldUpload := func(id string, at time.Time) error {
		_, err := r.db.ExecContext(t.Context(),
			`INSERT INTO sync_state (account_id, last_seq, last_schedule_unix, last_schedule_empty) VALUES (?, 0, ?, ?)
				 ON CONFLICT(account_id) DO UPDATE SET last_schedule_unix = excluded.last_schedule_unix,
				 last_schedule_empty = excluded.last_schedule_empty`,
			id, storedb.TimeToUnix(at), 0)
		return err
	}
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
				// A week later, with the reminder sent: does a notice go out?
				later := now.Add(7 * 24 * time.Hour)
				if _, err := r.db.ExecContext(t.Context(), `UPDATE scheduled_pushes SET sent_at_unix = 1 WHERE account_id = ?`, id); err != nil {
					t.Fatal(err)
				}
				accounts, err := r.StaleTelegramAccounts(t.Context(), later, 5*24*time.Hour, time.Time{})
				if err != nil {
					t.Fatal(err)
				}
				if notice := slices.ContainsFunc(accounts, func(a StaleTelegramAccount) bool { return a.AccountID == id }); notice != (want != none) {
					t.Errorf("%s: notice %v, want %v", what, notice, want != none)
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
			step("late upload to an older server", none, oldUpload(id, now.Add(time.Second)))
			if name == "unlink" {
				linkTestBot(t, r, id)
			}
			step("linked again", none, link())
			step("upload to an older server after the link", none, oldUpload(id, now.Add(2*time.Second)))
			step("fresh plan", set, upload())
			step("the next plan goes to an older server", none, oldUpload(id, now.Add(3*time.Second)))
			step("fresh plan after the update", set, upload())
		})
	}
}
