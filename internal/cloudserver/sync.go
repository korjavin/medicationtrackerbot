package cloudserver

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
)

// Size/count caps on a sync batch. ct can carry the client's largest oplog
// entry (a toy note today, domain records in C1); 64KiB is generous headroom
// over that without letting a single op exhaust an account's quota.
const (
	maxSyncOpsBodyBytes = 1 << 20 // 1 MiB request body (a full batch of ops)
	maxOpsPerBatch      = 500
	maxOpNonceLen       = 64
	maxOpCTLen          = 64 << 10
	maxRecordTypeTagLen = 128
	defaultOpsPageLimit = 200
	maxOpsPageLimit     = 1000

	// 64 MiB decoded-CT headroom well above a gzip-compressed large vault
	// (~2-3 MB for a 24 MB plaintext vault), so the cap stops being the binding
	// limit and oplog compaction keeps working as the store grows. The body cap
	// must exceed the CT cap: json decodes req.CT from base64, so the JSON body
	// holds ~4/3 the decoded CT (+ nonce/scaffolding). 96 MiB covers base64 of a
	// full 64 MiB CT (~85 MiB) with room to spare, so maxSnapshotCTLen — not an
	// accidental base64 sub-limit — is what a too-large snapshot actually trips.
	maxSnapshotBodyBytes = 96 << 20 // 96 MiB request body (base64 of a 64 MiB CT + overhead)
	maxSnapshotCTLen     = 64 << 20 // 64 MiB decoded ciphertext

	// The op a full-vault import posts right before its snapshot, and the
	// header with which a page says that it loads the account's latest changes
	// before it uploads one (bd med-y5xo; sync.js uploadImport).
	importBumpTagPrefix = "importbump:"
	importHeader        = "X-Import"
	importHeaderV2      = "2"
	// The account's compaction floor after a snapshot upload.
	snapshotFloorHeader = "X-Snapshot-Floor"
)

// syncStore is the subset of *cloudstore.Repo the sync (oplog) endpoints
// need.
type syncStore interface {
	AppendOps(ctx context.Context, accountID string, ops []cloudstore.OpInput, quotaBytes int64, ledgerV2 bool, now time.Time) ([]int64, error)
	ListOps(ctx context.Context, accountID string, since int64, limit int, now time.Time) ([]cloudstore.Op, error)
	CompactionFloor(ctx context.Context, accountID string) (int64, error)
	GetLedgerCut(ctx context.Context, accountID string) (cloudstore.LedgerCut, error)
	PutSnapshot(ctx context.Context, accountID string, snapshotSeq int64, nonce, ct []byte, ledgerV2 bool, now time.Time) error
	GetSnapshot(ctx context.Context, accountID string, now time.Time) (*cloudstore.Snapshot, error)
	CredentialExists(ctx context.Context, accountID string, credentialID []byte) (bool, error)
}

// SyncAPI holds the account-scoped oplog append/list HTTP handlers. Every
// route requires a valid session (RequireSession).
type SyncAPI struct {
	store         syncStore
	sessionSecret string
	quotaBytes    int64
	// broker fans a content-free `sync-ready` out to the account's open tabs
	// after a durable oplog/snapshot write (bd med-eas.9). Nil = no wake (tests
	// that build SyncAPI bare); tabs still pull on unlock/visibility/online.
	broker *InboxBroker
}

// NewSyncAPI builds the sync handlers. quotaBytes <= 0 disables the
// per-account storage quota.
func NewSyncAPI(store syncStore, sessionSecret string, quotaBytes int64) *SyncAPI {
	return &SyncAPI{store: store, sessionSecret: sessionSecret, quotaBytes: quotaBytes}
}

// SetEventBroker wires the sync-ready fan-out onto the shared inbox stream
// broker (same setter shape as InboxAPI/Relay).
func (a *SyncAPI) SetEventBroker(b *InboxBroker) { a.broker = b }

// notifySync wakes the account's other tabs. The writer's own tab is woken
// too — CredentialID is not a device id — and that echo is one empty GET.
func (a *SyncAPI) notifySync(accountID string) {
	if a.broker == nil {
		return
	}
	slog.Info("sync: sse fanout", "accountID", accountID, "subscribers", a.broker.NotifySync(accountID))
}

// RegisterRoutes adds the sync routes to mux.
func (a *SyncAPI) RegisterRoutes(mux *http.ServeMux) {
	mux.Handle("POST /api/sync/ops", RequireSession(a.store, a.sessionSecret, http.HandlerFunc(a.PostOps)))
	mux.Handle("GET /api/sync/ops", RequireSession(a.store, a.sessionSecret, http.HandlerFunc(a.GetOps)))
	mux.Handle("POST /api/sync/snapshot", RequireSession(a.store, a.sessionSecret, http.HandlerFunc(a.PostSnapshot)))
	mux.Handle("GET /api/sync/snapshot", RequireSession(a.store, a.sessionSecret, http.HandlerFunc(a.GetSnapshot)))
}

// ledgerV2 reports whether the writer declared the v2 dose ledger
// (X-Ledger: 2, bd med-wi09.8/.12).
func ledgerV2(r *http.Request) bool { return r.Header.Get("X-Ledger") == "2" }

// writeUpdateRequired answers the writer gate: 426 + {error:"update_required"},
// which the client (med-wi09.5) turns into "Update required — reload" with its
// queued writes kept.
func writeUpdateRequired(w http.ResponseWriter, accountID, route string) {
	slog.Info("sync: writer gate refused pre-v2 write", "accountID", accountID, "route", route)
	writeJSON(w, http.StatusUpgradeRequired, map[string]string{"error": "update_required"})
}

// opWire is the wire shape of one op in a POST /api/sync/ops batch.
type opWire struct {
	RecordTypeTag string `json:"record_type_tag"`
	Nonce         []byte `json:"nonce"`
	CT            []byte `json:"ct"`
}

type postOpsRequest struct {
	Ops []opWire `json:"ops"`
}

type postOpsResponse struct {
	Assigned []int64 `json:"assigned"`
}

// PostOps appends a batch of encrypted ops for the caller's session account,
// tagging each with the session's own credential id (so device attribution
// survives without the server ever seeing plaintext).
func (a *SyncAPI) PostOps(w http.ResponseWriter, r *http.Request) {
	session, ok := SessionFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	var req postOpsRequest
	r.Body = http.MaxBytesReader(w, r.Body, maxSyncOpsBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if len(req.Ops) == 0 || len(req.Ops) > maxOpsPerBatch {
		http.Error(w, "batch size out of range", http.StatusBadRequest)
		return
	}
	ops := make([]cloudstore.OpInput, len(req.Ops))
	for i, op := range req.Ops {
		// An app page from before bd med-y5xo uploads an import without loading
		// what other devices wrote first, which deletes it for the account. Its
		// import waits on the device until the page is reloaded. This stops
		// outdated pages, it is no security boundary.
		if strings.HasPrefix(op.RecordTypeTag, importBumpTagPrefix) && r.Header.Get(importHeader) != importHeaderV2 {
			writeUpdateRequired(w, session.AccountID, "import")
			return
		}
		if op.RecordTypeTag == "" || len(op.RecordTypeTag) > maxRecordTypeTagLen ||
			len(op.Nonce) == 0 || len(op.Nonce) > maxOpNonceLen ||
			len(op.CT) == 0 || len(op.CT) > maxOpCTLen {
			http.Error(w, "op field too large or missing", http.StatusBadRequest)
			return
		}
		ops[i] = cloudstore.OpInput{
			DeviceCredentialID: session.CredentialID,
			RecordTypeTag:      op.RecordTypeTag,
			Nonce:              op.Nonce,
			CT:                 op.CT,
		}
	}

	assigned, err := a.store.AppendOps(r.Context(), session.AccountID, ops, a.quotaBytes, ledgerV2(r), time.Now().UTC())
	if err != nil {
		if errors.Is(err, cloudstore.ErrUpdateRequired) {
			writeUpdateRequired(w, session.AccountID, "ops")
			return
		}
		if errors.Is(err, cloudstore.ErrQuotaExceeded) {
			// The only trace this leaves. Without it an operator grepping for a
			// user's "my entries stopped syncing" finds nothing at all: the 413
			// is answered and forgotten (med-d5t.7).
			slog.Warn("sync: account storage quota exceeded", "accountID", session.AccountID, "quotaBytes", a.quotaBytes)
			http.Error(w, "account storage quota exceeded", http.StatusRequestEntityTooLarge)
			return
		}
		slog.Error("sync: append ops", "accountID", session.AccountID, "error", err)
		http.Error(w, "server error", http.StatusInternalServerError)
		return
	}
	a.notifySync(session.AccountID)
	writeJSON(w, http.StatusOK, postOpsResponse{Assigned: assigned})
}

// opListItem is one op in a GET /api/sync/ops page — device_credential_id is
// omitted; clients don't need it to apply the op, only the server-assigned
// seq the AAD binds against.
type opListItem struct {
	Seq           int64  `json:"seq"`
	RecordTypeTag string `json:"record_type_tag"`
	Nonce         []byte `json:"nonce"`
	CT            []byte `json:"ct"`
}

type getOpsResponse struct {
	Ops  []opListItem `json:"ops"`
	Next *int64       `json:"next"`
	// SnapshotSeq is the account's current compaction floor (0 if no snapshot):
	// a client whose cursor is below it must re-bootstrap, since the ops between
	// its cursor and the floor have been compacted away.
	SnapshotSeq int64 `json:"snapshot_seq"`
	// LedgerCutSeq/LedgerCutAt are the account's dose-ledger cut (bd
	// med-wi09.8), null until the first ledgercut op lands.
	LedgerCutSeq *int64  `json:"ledger_cut_seq"`
	LedgerCutAt  *string `json:"ledger_cut_at"`
}

// GetOps returns an ordered page of the caller's session account's oplog
// after ?since (default 0), capped at ?limit (default/max
// defaultOpsPageLimit/maxOpsPageLimit). Next is set to the last returned seq
// when the page is full (more may follow), nil once caught up.
func (a *SyncAPI) GetOps(w http.ResponseWriter, r *http.Request) {
	session, ok := SessionFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	since := int64(0)
	if s := r.URL.Query().Get("since"); s != "" {
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil || v < 0 {
			http.Error(w, "invalid since", http.StatusBadRequest)
			return
		}
		since = v
	}
	limit := defaultOpsPageLimit
	if l := r.URL.Query().Get("limit"); l != "" {
		v, err := strconv.Atoi(l)
		if err != nil || v <= 0 || v > maxOpsPageLimit {
			http.Error(w, "invalid limit", http.StatusBadRequest)
			return
		}
		limit = v
	}

	ops, err := a.store.ListOps(r.Context(), session.AccountID, since, limit, time.Now().UTC())
	if err != nil {
		http.Error(w, "server error", http.StatusInternalServerError)
		return
	}
	floor, err := a.store.CompactionFloor(r.Context(), session.AccountID)
	if err != nil {
		http.Error(w, "server error", http.StatusInternalServerError)
		return
	}
	cut, err := a.store.GetLedgerCut(r.Context(), session.AccountID)
	if err != nil {
		slog.Error("sync: ledger cut", "accountID", session.AccountID, "error", err)
		http.Error(w, "server error", http.StatusInternalServerError)
		return
	}
	out := make([]opListItem, len(ops))
	for i, o := range ops {
		out[i] = opListItem{Seq: o.Seq, RecordTypeTag: o.RecordTypeTag, Nonce: o.Nonce, CT: o.CT}
	}
	var next *int64
	if len(ops) == limit {
		n := ops[len(ops)-1].Seq
		next = &n
	}
	writeJSON(w, http.StatusOK, getOpsResponse{Ops: out, Next: next, SnapshotSeq: floor, LedgerCutSeq: cut.Seq, LedgerCutAt: cut.At})
}

type putSnapshotRequest struct {
	SnapshotSeq int64  `json:"snapshot_seq"`
	Nonce       []byte `json:"nonce"`
	CT          []byte `json:"ct"`
}

// PostSnapshot uploads (or replaces) the caller's account snapshot, compacting
// every oplog row it supersedes. Rejects a snapshot_seq beyond the account's
// last assigned oplog seq.
func (a *SyncAPI) PostSnapshot(w http.ResponseWriter, r *http.Request) {
	session, ok := SessionFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	var req putSnapshotRequest
	r.Body = http.MaxBytesReader(w, r.Body, maxSnapshotBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	if req.SnapshotSeq <= 0 || len(req.Nonce) == 0 || len(req.Nonce) > maxOpNonceLen ||
		len(req.CT) == 0 || len(req.CT) > maxSnapshotCTLen {
		http.Error(w, "snapshot field too large or missing", http.StatusBadRequest)
		return
	}

	err := a.store.PutSnapshot(r.Context(), session.AccountID, req.SnapshotSeq, req.Nonce, req.CT, ledgerV2(r), time.Now().UTC())
	if err != nil {
		if errors.Is(err, cloudstore.ErrUpdateRequired) {
			writeUpdateRequired(w, session.AccountID, "snapshot")
			return
		}
		if errors.Is(err, cloudstore.ErrSnapshotSeqAhead) {
			http.Error(w, "snapshot_seq ahead of last_seq", http.StatusBadRequest)
			return
		}
		http.Error(w, "server error", http.StatusInternalServerError)
		return
	}
	// A full-vault import lands as a forced snapshot; waking here lets the
	// other tabs re-bootstrap from it (pullTail sees snapshot_seq > cursor).
	a.notifySync(session.AccountID)
	// PutSnapshot ignores an upload at or below the floor and still answers
	// success. The floor above the uploaded seq tells an import that it lost
	// (bd med-y5xo). Without the header the client learns it at its next pull.
	if floor, err := a.store.CompactionFloor(r.Context(), session.AccountID); err != nil {
		slog.Warn("sync: floor after snapshot", "accountID", session.AccountID, "error", err)
	} else {
		w.Header().Set(snapshotFloorHeader, strconv.FormatInt(floor, 10))
	}
	w.WriteHeader(http.StatusNoContent)
}

type getSnapshotResponse struct {
	SnapshotSeq int64  `json:"snapshot_seq"`
	Nonce       []byte `json:"nonce"`
	CT          []byte `json:"ct"`
}

// GetSnapshot returns the caller's account's latest snapshot, or 204 when
// none has been uploaded yet — the new-device bootstrap path is this plus a
// GET /api/sync/ops?since=snapshot_seq tail.
func (a *SyncAPI) GetSnapshot(w http.ResponseWriter, r *http.Request) {
	session, ok := SessionFromContext(r.Context())
	if !ok {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	snap, err := a.store.GetSnapshot(r.Context(), session.AccountID, time.Now().UTC())
	if err != nil {
		http.Error(w, "server error", http.StatusInternalServerError)
		return
	}
	if snap == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, http.StatusOK, getSnapshotResponse{SnapshotSeq: snap.SnapshotSeq, Nonce: snap.Nonce, CT: snap.CT})
}
