// Command cloud is the zero-knowledge cloud service: accounts, WebAuthn
// passkey auth, DEK envelopes, and static shell hosting on per-user wildcard
// subdomains. See docs/cloud-mode.md for the design and
// docs/plans/2026-07-03-cloud-c0a-foundation-passkey-signup.md for the
// implementation plan this binary is being built against.
package main

import (
	"context"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/korjavin/medicationtrackerbot/internal/cloudserver"
	"github.com/korjavin/medicationtrackerbot/internal/cloudstore"
	storedb "github.com/korjavin/medicationtrackerbot/internal/store/db"
	cloudweb "github.com/korjavin/medicationtrackerbot/web/cloud"
	domainweb "github.com/korjavin/medicationtrackerbot/web/domain"
	webstatic "github.com/korjavin/medicationtrackerbot/web/static"
)

// config is the env-driven configuration for cmd/cloud — no flags, per the
// bot binary's convention (cmd/bot/main_server.go).
type config struct {
	dbPath               string
	port                 string
	baseDomain           string
	sessionSecret        string
	claimTTL             time.Duration
	accountQuotaBytes    int64
	vapidSubject         string
	dryQueueWarnHours    time.Duration
	foodDBURL            string
	foodDBAPIKey         string
	managerBotToken      string
	tgAPIBaseURL         string
	internalWebhookBase  string
	requestInviteEmail   string
	feedbackAgeRecipient string
	feedbackAdminChatID  int64
	trial                cloudserver.TrialConfig
	attest               cloudserver.AttestConfig
}

func loadConfig() (config, error) {
	cfg := config{
		dbPath:               os.Getenv("CLOUD_DB_PATH"),
		port:                 os.Getenv("PORT"),
		baseDomain:           os.Getenv("CLOUD_BASE_DOMAIN"),
		claimTTL:             14 * 24 * time.Hour,
		accountQuotaBytes:    50 << 20, // 50MB
		vapidSubject:         os.Getenv("VAPID_SUBJECT"),
		dryQueueWarnHours:    120 * time.Hour,
		foodDBURL:            os.Getenv("CLOUD_FOOD_DB_URL"),
		foodDBAPIKey:         os.Getenv("CLOUD_FOOD_DB_API_KEY"),
		managerBotToken:      os.Getenv("MANAGER_BOT_TOKEN"),
		tgAPIBaseURL:         os.Getenv("CLOUD_TG_API_BASE_URL"),
		internalWebhookBase:  os.Getenv("CLOUD_INTERNAL_WEBHOOK_BASE"),
		requestInviteEmail:   os.Getenv("REQUEST_INVITE_EMAIL"),
		feedbackAgeRecipient: os.Getenv("FEEDBACK_AGE_RECIPIENT"),
	}
	if cfg.internalWebhookBase == "" {
		// Docker-network origin the local Bot API proxy uses to deliver child-bot
		// webhooks (it can't reach the public host — bd med-eas.46). Only applied
		// when the proxy is on; harmless otherwise.
		cfg.internalWebhookBase = "http://cloud:8080"
	}
	if cfg.dbPath == "" {
		cfg.dbPath = "cloud.db"
	}
	if cfg.port == "" {
		cfg.port = "8080"
	}
	if cfg.baseDomain == "" {
		return cfg, errors.New("CLOUD_BASE_DOMAIN is required (e.g. app.example.com; use 'localhost' for local dev)")
	}
	if cfg.vapidSubject == "" {
		cfg.vapidSubject = "mailto:noreply@" + cfg.baseDomain
	}

	// Read but don't validate SESSION_SECRET here: the admin subcommands
	// (list/revoke/delete) never mint sessions, so main() validates it only on
	// the server path — after the admin dispatch — to keep ad-hoc operator use
	// from needing a real secret in env.
	cfg.sessionSecret = os.Getenv("SESSION_SECRET")

	if ttlDays := os.Getenv("CLOUD_CLAIM_TTL"); ttlDays != "" {
		days, err := strconv.Atoi(ttlDays)
		if err != nil || days <= 0 {
			return cfg, errors.New("CLOUD_CLAIM_TTL must be a positive integer number of days")
		}
		cfg.claimTTL = time.Duration(days) * 24 * time.Hour
	}

	if quota := os.Getenv("CLOUD_ACCOUNT_QUOTA_BYTES"); quota != "" {
		bytes, err := strconv.ParseInt(quota, 10, 64)
		if err != nil || bytes < 0 {
			return cfg, errors.New("CLOUD_ACCOUNT_QUOTA_BYTES must be a non-negative integer (0 disables the quota)")
		}
		cfg.accountQuotaBytes = bytes
	}

	// FEEDBACK_ADMIN_CHAT_ID is the developer's numeric Telegram chat for the
	// best-effort feedback relay. Unset or unparseable = relay off; a typo must
	// not brick startup for an optional notification.
	if adminChat := os.Getenv("FEEDBACK_ADMIN_CHAT_ID"); adminChat != "" {
		id, err := strconv.ParseInt(adminChat, 10, 64)
		if err != nil {
			slog.Warn("FEEDBACK_ADMIN_CHAT_ID is not a number; feedback relay disabled", "value", adminChat)
		} else {
			cfg.feedbackAdminChatID = id
		}
	}

	trial, err := cloudserver.TrialConfigFromEnv()
	if err != nil {
		return cfg, err
	}
	cfg.trial = trial

	attest, err := cloudserver.AttestConfigFromEnv()
	if err != nil {
		return cfg, err
	}
	cfg.attest = attest

	if warnHours := os.Getenv("CLOUD_DRY_QUEUE_WARN_HOURS"); warnHours != "" {
		hours, err := strconv.Atoi(warnHours)
		if err != nil || hours <= 0 {
			return cfg, errors.New("CLOUD_DRY_QUEUE_WARN_HOURS must be a positive integer number of hours")
		}
		cfg.dryQueueWarnHours = time.Duration(hours) * time.Hour
	}

	return cfg, nil
}

// validateSessionSecret mirrors the length + Shannon-entropy check in
// cmd/bot/main_server.go so operators get the same guardrail against a weak
// or accidentally-empty SESSION_SECRET.
func validateSessionSecret(secret string) error {
	if secret == "" || len(secret) < 32 {
		return errors.New("SESSION_SECRET is required and must be at least 32 characters long. Generate one with: openssl rand -base64 32")
	}

	var entropy float64
	charCounts := make(map[rune]int)
	for _, char := range secret {
		charCounts[char]++
	}
	length := float64(len(secret))
	for _, count := range charCounts {
		p := float64(count) / length
		entropy -= p * math.Log2(p)
	}
	if entropy < 3.5 {
		return errors.New("SESSION_SECRET has insufficient entropy (is too predictable). Generate a secure one with: openssl rand -base64 32")
	}
	return nil
}

// newHTTPServer mirrors cmd/bot/http_server.go's helper.
func newHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadTimeout:       15 * time.Second, // comfortable for a ~2-3 MB gzip-compressed vault snapshot upload
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      45 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}
}

func main() {
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, nil)))

	cfg, err := loadConfig()
	if err != nil {
		slog.Error("Failed to load config", "error", err)
		os.Exit(1)
	}

	if len(os.Args) > 1 && os.Args[1] == "admin" {
		os.Exit(runAdmin(cfg, os.Args[2:]))
	}

	if err := validateSessionSecret(cfg.sessionSecret); err != nil {
		slog.Error("Failed to load config", "error", err)
		os.Exit(1)
	}

	sharedDB, err := storedb.Open(cfg.dbPath)
	if err != nil {
		slog.Error("Failed to open database", "error", err)
		os.Exit(1)
	}
	defer sharedDB.Close()

	store, err := cloudstore.New(sharedDB)
	if err != nil {
		slog.Error("Failed to initialize cloudstore", "error", err)
		os.Exit(1)
	}
	// Log the effective quota: "is the quota on?" was previously unanswerable
	// without reading the source, and a deployment with it off looks identical
	// to one with it on until a single account fills the disk (med-d5t.4).
	quotaDesc := "disabled"
	if cfg.accountQuotaBytes > 0 {
		quotaDesc = strconv.FormatInt(cfg.accountQuotaBytes, 10) + " bytes"
	}
	slog.Info("Database initialized", "path", cfg.dbPath, "baseDomain", cfg.baseDomain, "claimTTL", cfg.claimTTL, "accountQuota", quotaDesc)

	backfilled, err := cloudserver.BackfillVAPIDKeys(context.Background(), store)
	if err != nil {
		slog.Error("Failed to backfill VAPID keys", "error", err)
		os.Exit(1)
	}
	slog.Info("VAPID key backfill complete", "accountsBackfilled", backfilled)

	webauthnAPI := cloudserver.NewWebAuthnAPI(store, cfg.sessionSecret)
	envelopeAPI := cloudserver.NewEnvelopeAPI(store, cfg.sessionSecret)
	transferAPI := cloudserver.NewTransferAPI(store, cfg.sessionSecret)
	shareAPI := cloudserver.NewShareAPI(store, cfg.sessionSecret, cfg.baseDomain)
	deviceAPI := cloudserver.NewDeviceAPI(store, cfg.sessionSecret)
	recoveryAPI := cloudserver.NewRecoveryAPI(store)
	inviteAPI := cloudserver.NewInviteAPI(store, cfg.sessionSecret, cfg.baseDomain, cfg.claimTTL)
	syncAPI := cloudserver.NewSyncAPI(store, cfg.sessionSecret, cfg.accountQuotaBytes)
	webPushSender := &cloudserver.WebPushSender{
		Subject:    cfg.vapidSubject,
		BaseDomain: cfg.baseDomain,
	}
	pushAPI := cloudserver.NewPushAPI(store, webPushSender, cfg.sessionSecret)
	mcpRelayAPI := cloudserver.NewMCPRelayAPI(store, cfg.sessionSecret)
	mcpRemoteAPI := cloudserver.NewMCPRemoteAPI(store, mcpRelayAPI, cfg.sessionSecret)
	mcpRemoteAPI.Restore(context.Background())
	trialProxyAPI := cloudserver.NewTrialProxyAPI(store, cfg.sessionSecret, cfg.trial)
	foodProxyAPI := cloudserver.NewFoodProxyAPI(store, cfg.sessionSecret, cfg.foodDBURL, cfg.foodDBAPIKey)
	rxnavProxyAPI := cloudserver.NewRxNavProxyAPI(store, cfg.sessionSecret, "", "")
	apiMux := http.NewServeMux()
	webauthnAPI.RegisterRoutes(apiMux)
	envelopeAPI.RegisterRoutes(apiMux)
	transferAPI.RegisterRoutes(apiMux)
	shareAPI.RegisterRoutes(apiMux)
	deviceAPI.RegisterRoutes(apiMux)
	recoveryAPI.RegisterRoutes(apiMux)
	inviteAPI.RegisterRoutes(apiMux)
	syncAPI.RegisterRoutes(apiMux)
	pushAPI.RegisterRoutes(apiMux)
	// One broker shared by the inbox stream handler, the relay and the sync API:
	// appends fanned out here reach every open unlocked tab as an SSE wake (bd
	// med-j0tc, med-eas.9).
	inboxBroker := cloudserver.NewInboxBroker()
	inboxAPI := cloudserver.NewInboxAPI(store, cfg.sessionSecret)
	inboxAPI.SetEventBroker(inboxBroker)
	// Same stream carries sync-ready after oplog/snapshot writes (bd med-eas.9).
	syncAPI.SetEventBroker(inboxBroker)
	inboxAPI.RegisterRoutes(apiMux)
	cloudserver.NewVitalsImportAPI(store, cfg.sessionSecret).RegisterRoutes(apiMux)
	mcpRelayAPI.RegisterRoutes(apiMux)
	mcpRemoteAPI.RegisterRoutes(apiMux)
	voiceLLMRelayAPI := cloudserver.NewVoiceLLMRelayAPI(store, cfg.sessionSecret)
	voiceLLMRelayAPI.RegisterRoutes(apiMux)
	if cfg.trial.TrialVoiceConfigured() && cfg.trial.VoiceRelaySecret == "" {
		slog.Warn("voice llm relay: anon hop unauthenticated, TRIAL_VOICE_RELAY_SECRET unset")
	}
	trialProxyAPI.RegisterRoutes(apiMux)
	// Anonymous iOS-local trial (med-o7zq.15): always mounted so the client gets
	// 503 trial_not_configured, the same code as the account trial being off.
	if !cfg.attest.Configured {
		slog.Info("anonymous trial disabled", "kind", "ios", "reason", "APP_ATTEST_APP_ID/DEVICECHECK_* unset")
	}
	if !cfg.attest.AndroidConfigured {
		slog.Info("anonymous trial disabled", "kind", "android", "reason", "PLAY_INTEGRITY_* unset")
	}
	attestAPI := cloudserver.NewAttestAPI(store, trialProxyAPI, foodProxyAPI, cfg.attest)
	// Anonymous voice (med-o7zq.22): calls live in the voice relay, whose
	// anonymous turns the trial proxy answers.
	attestAPI.SetVoiceRelay(voiceLLMRelayAPI)
	attestAPI.RegisterRoutes(apiMux)
	foodProxyAPI.RegisterRoutes(apiMux)
	rxnavProxyAPI.RegisterRoutes(apiMux)
	cloudserver.NewEgressAPI(store, cfg.sessionSecret).RegisterRoutes(apiMux)
	feedbackAPI := cloudserver.NewFeedbackAPI(store, cfg.sessionSecret, cfg.feedbackAgeRecipient)
	feedbackAPI.RegisterRoutes(apiMux)
	// Local-mode feedback (med-ta2n.19): attested twin of the session route,
	// same recipient and admin ping.
	attestAPI.SetFeedback(feedbackAPI)

	// Telegram is fully disabled unless a manager bot token is configured; the
	// wizard step simply doesn't render and no webhook routes are wired.
	var tgAPI *cloudserver.TelegramAPI
	if cfg.managerBotToken == "" {
		slog.Info("telegram disabled", "reason", "MANAGER_BOT_TOKEN unset")
	} else {
		tgAPI = cloudserver.NewTelegramAPI(store, cfg.sessionSecret, cfg.managerBotToken, cfg.baseDomain, cfg.tgAPIBaseURL, cfg.feedbackAgeRecipient, cfg.claimTTL)
		if cfg.tgAPIBaseURL != "" {
			// Proxy on: manager + logOut stay on the real cloud ("") while child bots
			// keep the proxy, and child webhooks go to the internal origin (bd med-eas.46).
			tgAPI.ConfigureProxy("", cfg.internalWebhookBase)
		}
		if err := tgAPI.Bootstrap(context.Background()); err != nil {
			// Bootstrap hits the Bot API (getMe + setWebhook), retrying getMe with
			// bounded backoff so the local Bot API proxy's slow startup (bd
			// med-eas.42) self-heals without compose ordering. Only a truly
			// unreachable URL reaches here. Telegram is optional and additive — a
			// third-party outage at startup must not brick unlock/sync/push for
			// every account. Log and leave Telegram disabled (no routes), not exit.
			slog.Error("telegram manager bot bootstrap failed; disabling telegram", "error", err)
			tgAPI = nil
		} else {
			tgAPI.RegisterAPIRoutes(apiMux)
			// Feedback relay needs BOTH a manager bot and an admin chat id; either
			// missing leaves it off (bd med-orj). The web ping is metadata-only —
			// the server still cannot read web feedback.
			tgAPI.SetFeedbackAdminChat(cfg.feedbackAdminChatID)
			feedbackAPI.SetNotifier(tgAPI.NotifyFeedback)
		}
	}
	if tgAPI == nil {
		cloudserver.RegisterTelegramDisabledRoutes(apiMux, store, cfg.sessionSecret)
	}

	// Request an invite (bd med-ta2n.14). Telegram requests ("yes" to the
	// manager bot) need only the admin chat that approves; the in-app email form
	// also needs the SMTP relay — without it POST 404s and the app keeps the
	// landing page's mailto. A bad SMTP_* set is logged and leaves email off —
	// never a startup failure.
	inviteRequests := cloudserver.NewInviteRequestAPI(store)
	inviteRequests.RegisterRoutes(apiMux)
	smtpCfg, err := cloudserver.SMTPConfigFromEnv()
	if err != nil {
		slog.Error("invite requests: SMTP config invalid, email invites off", "error", err)
	}
	if tgAPI != nil && cfg.feedbackAdminChatID == 0 {
		slog.Warn("manager bot invites closed: FEEDBACK_ADMIN_CHAT_ID unset, nobody can approve a request")
	}
	if tgAPI != nil && smtpCfg.Enabled() {
		tgAPI.SetSMTP(smtpCfg)
	}
	emailOn := inviteRequests.Enable(tgAPI)
	tgOn := tgAPI != nil && cfg.feedbackAdminChatID != 0
	slog.Info("invite requests", "email", emailOn, "telegram", tgOn, "smtp_host", smtpCfg.Host)

	// Self-service account deletion (med-d5t.8). Registered after tgAPI is
	// finalized so its teardown can tear down Telegram too. teardown composes the
	// external + in-memory cleanup a pure DB delete can't: closing MCP relay legs
	// (tier 1), disabling the hosted MCP client (tier 2), and deleting the
	// Telegram webhook. All best-effort — the DB delete is the source of truth.
	accountTeardown := func(ctx context.Context, accountID string) {
		mcpRelayAPI.RevokePairing(accountID)
		voiceLLMRelayAPI.RevokeAccount(accountID)
		mcpRemoteAPI.TeardownForAccount(ctx, accountID)
		if tgAPI != nil {
			tgAPI.TeardownForAccount(ctx, accountID)
		}
	}
	cloudserver.NewAccountAPI(store, cfg.sessionSecret, webauthnAPI, accountTeardown).RegisterRoutes(apiMux)

	router := cloudserver.New(cfg.baseDomain, store, cloudweb.FS, webstatic.FS, domainweb.FS, apiMux, cfg.foodDBURL, cfg.trial.TrialAIConfigured(), cfg.trial.TrialVoiceConfigured())
	router.SetMCPHandler(mcpRemoteAPI.Endpoint())
	router.SetRequestInviteEmail(cfg.requestInviteEmail)
	router.SetFeedbackRecipient(cfg.feedbackAgeRecipient)
	router.SetAppleAppSiteAssociation(os.Getenv("IOS_TEAM_ID"), os.Getenv("IOS_BUNDLE_ID"), os.Getenv("HANDOFF_APP_LINKS") == "1")
	router.SetAndroidAssetLinks(os.Getenv("ANDROID_PACKAGE"), os.Getenv("ANDROID_CERT_SHA256S"))
	router.SetInviteStoreIDs(os.Getenv("IOS_APP_STORE_ID"), os.Getenv("ANDROID_PACKAGE"))
	router.SetHandoffAppLinks(os.Getenv("HANDOFF_APP_LINKS") == "1")
	// Android shell WebAuthn origins (android:apk-key-hash:…, bd med-nt9p.14);
	// unset env = https origin only, as before.
	webauthnAPI.SetAndroidAppOrigins(os.Getenv("ANDROID_CERT_SHA256S"))
	// Base-domain web-feedback reader (bd med-rbl). Mounted unconditionally: it
	// only ever answers a live capability token, and tokens exist only if the
	// manager bot minted one for a queued item.
	router.SetFeedbackReader(cloudserver.NewFeedbackReaderAPI(store))

	// A nil *TelegramAPI stored in a TelegramSender interface is NOT a nil
	// interface, so assign only when Telegram actually came up — otherwise the
	// relay would call SendReminder on a nil receiver.
	var tgSender cloudserver.TelegramSender
	if tgAPI != nil {
		tgSender = tgAPI
		pushAPI.SetTelegram(tgAPI)
	}
	relay := cloudserver.NewRelay(store, webPushSender, tgSender, cfg.dryQueueWarnHours)
	relay.SetEventBroker(inboxBroker)
	// APNs/FCM wake senders for the app shells (bd med-erq1.2). APNS_*/FCM_*
	// unset = that platform off, logged once; never a startup failure.
	relay.SetNativePush(cloudserver.NativePushSendersFromEnv())
	// "Approve the new device?" on the claim transition (bd med-r1j2.9).
	// Detached: the claiming device must not wait on push services.
	transferAPI.SetClaimNotifier(func(ctx context.Context, accountID string) {
		go relay.NotifyTransferClaimed(context.WithoutCancel(ctx), accountID)
	})
	if tgAPI != nil {
		// Wake the account's devices the instant a Telegram event is sealed
		// (bd med-5fo), so a "⏳ Queued" reply becomes "✅ Recorded" without
		// waiting on the tab's poll. Detached: the webhook must answer Telegram
		// promptly (a slow push service would otherwise stall the reply into a
		// redelivery), and the request context dies when the handler returns.
		tgAPI.SetInboxWaker(func(ctx context.Context, accountID string) {
			go relay.WakeInbox(context.WithoutCancel(ctx), accountID)
		})
	}

	mux := http.NewServeMux()
	// Liveness: "the process is running". Unconditional on purpose — the
	// orchestrator restarts on failure, and restarting will not fix a full disk.
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("ok"))
	})
	// Readiness: "this instance can actually serve". Reads the database, so a
	// locked, corrupt, or disk-full cloud.db stops reporting healthy (med-d5t.7).
	mux.HandleFunc("GET /readyz", cloudserver.ReadyzHandler(sharedDB, router.BuildID()))
	if tgAPI != nil {
		tgAPI.RegisterWebhookRoutes(mux)
	}
	mux.Handle("/", router)

	serverAddr := ":" + cfg.port
	slog.Info("Server starting", "addr", serverAddr)
	httpServer := newHTTPServer(serverAddr, mux)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go relay.Run(ctx)

	listenErr := make(chan error, 1)
	go func() {
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			listenErr <- err
		}
		close(listenErr)
	}()

	select {
	case err, ok := <-listenErr:
		if ok && err != nil {
			slog.Error("Server failed", "error", err)
			os.Exit(1)
		}
	case <-ctx.Done():
		slog.Info("Shutdown signal received, draining connections")
		// End SSE inbox streams FIRST: their handlers return only when the
		// client disconnects (Shutdown never cancels in-flight request
		// contexts), so without this every deploy with a tab open waits out
		// the full grace below. Tabs reconnect and drain on open.
		inboxBroker.Close()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(shutdownCtx); err != nil {
			slog.Warn("httpServer.Shutdown returned error", "error", err)
		}
		// An Approve already recorded must finish its mint + email/DM.
		if tgAPI != nil && !tgAPI.WaitInviteWork(shutdownCtx) {
			slog.Warn("invite requests: shutdown before approval work finished")
		}
	}
}
