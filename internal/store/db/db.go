// Package db owns the shared SQLite connection used by the cloud storage
// layer (internal/cloudstore).
//
// One *DB is opened by the composition root (cmd/cloud) and
// passed into each repository constructor. Holding a single *sql.DB means a
// single connection pool, a single busy-timeout, and a single WAL writer —
// which is the property the SQLite max-conns=1 strategy relies on.
package db

import (
	"database/sql"
	"fmt"
	"log/slog"
	"strings"

	_ "modernc.org/sqlite" // Pure Go SQLite driver
)

// DB is the shared SQLite connection. It embeds *sql.DB so repositories can
// call Query/Exec/QueryRow/BeginTx through the embedded methods without an
// extra accessor.
type DB struct {
	*sql.DB
}

// Open opens a SQLite database at the given path with the project's standard
// pragmas (WAL journal, 5s busy_timeout, secure_delete) and connection-pool limit
// (MaxOpenConns=1, to avoid WAL-writer contention).
//
// Migrations are NOT run here — see (*DB).Migrate. Callers that need a
// populated schema run migrations on their own behalf (cloudstore.New runs
// Migrate over its embedded migrations).
func Open(path string) (*DB, error) {
	// _txlock=immediate makes every BeginTx a BEGIN IMMEDIATE: a DEFERRED tx
	// that reads then writes gets SQLITE_BUSY at once (no busy-handler wait)
	// when another process (litestream) holds the WAL write lock. With
	// MaxOpenConns=1 read-only txs lose no concurrency. busy_timeout goes in
	// the DSN so it holds for every pooled connection, not just the first.
	// secure_delete too (bd med-w6gx.59): deleted and overwritten content is
	// zeroed in its page. Full ON: FAST leaves the pages of the freelist as they are.
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	sdb, err := sql.Open("sqlite", path+sep+"_txlock=immediate&_pragma=busy_timeout(5000)&_pragma=secure_delete(1)")
	if err != nil {
		return nil, fmt.Errorf("failed to open database: %w", err)
	}

	// Limit connection pool to 1 to avoid multiple connections racing each
	// other for the WAL write lock in concurrent-write scenarios. Set before
	// the per-connection pragmas below so they all land on that one handle.
	sdb.SetMaxOpenConns(1)

	if err := sdb.Ping(); err != nil {
		return nil, fmt.Errorf("failed to ping database: %w", err)
	}

	// Enable WAL mode for Litestream compatibility.
	if _, err := sdb.Exec("PRAGMA journal_mode=WAL"); err != nil {
		return nil, fmt.Errorf("failed to enable WAL mode: %w", err)
	}

	// Set busy_timeout so concurrent writers retry instead of immediately
	// returning SQLITE_BUSY ("database is locked"). 5 seconds gives enough
	// time for concurrent writes to succeed.
	if _, err := sdb.Exec("PRAGMA busy_timeout = 5000"); err != nil {
		return nil, fmt.Errorf("failed to set busy_timeout: %w", err)
	}

	ensureIncrementalAutoVacuum(sdb)

	return &DB{DB: sdb}, nil
}

// ensureIncrementalAutoVacuum switches the file to auto_vacuum=INCREMENTAL so
// churn deletes (oplog compaction, inbox acks) can hand pages back to the OS
// via PRAGMA incremental_vacuum (see cloudstore.PutSnapshot). Changing the
// mode on an existing file only takes effect after a full VACUUM, so a file
// still at NONE/FULL is rewritten once here; every later open is a no-op.
// The VACUUM holds the write lock for the rewrite (seconds for a ~100MB file)
// and goes through the WAL, so litestream replicates it as one large burst.
//
// Never fatal: the conversion is only a space optimisation, so a failure
// (SQLITE_BUSY, full disk) is logged and the file stays at its old mode —
// the on-disk header changes only when VACUUM succeeds, so the next Open
// retries. incremental_vacuum is a no-op on a non-INCREMENTAL file.
func ensureIncrementalAutoVacuum(sdb *sql.DB) {
	var mode int
	if err := sdb.QueryRow("PRAGMA auto_vacuum").Scan(&mode); err != nil {
		slog.Warn("sqlite auto_vacuum check failed; skipping conversion", "err", err)
		return
	}
	if mode == 2 { // INCREMENTAL
		return
	}
	pagesBefore, freeBefore := pageStats(sdb)
	if _, err := sdb.Exec("PRAGMA auto_vacuum = INCREMENTAL"); err != nil {
		slog.Warn("sqlite auto_vacuum switch failed; will retry next open", "err", err)
		return
	}
	if _, err := sdb.Exec("VACUUM"); err != nil {
		slog.Warn("sqlite one-time VACUUM failed; staying at auto_vacuum=NONE, will retry next open",
			"err", err, "pages", pagesBefore, "freelist", freeBefore)
		return
	}
	if pagesBefore > 1 { // ponytail: brand-new files convert silently
		pagesAfter, freeAfter := pageStats(sdb)
		slog.Info("sqlite converted to auto_vacuum=INCREMENTAL (one-time VACUUM)",
			"pages_before", pagesBefore, "freelist_before", freeBefore,
			"pages_after", pagesAfter, "freelist_after", freeAfter)
	}
}

func pageStats(sdb *sql.DB) (pages, free int64) {
	_ = sdb.QueryRow("PRAGMA page_count").Scan(&pages)
	_ = sdb.QueryRow("PRAGMA freelist_count").Scan(&free)
	return pages, free
}
