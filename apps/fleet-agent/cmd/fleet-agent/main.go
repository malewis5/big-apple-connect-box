package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/daemon"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/health"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/trial"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/updater"
)

// Version is set at build time via -ldflags "-X main.Version=<ver>".
var Version = "dev"

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	if len(args) > 0 && args[0] == "version" {
		fmt.Println(Version)
		return 0
	}

	fs := flag.NewFlagSet("fleet-agent", flag.ContinueOnError)
	showVersion := fs.Bool("version", false, "print fleet-agent version and exit")
	baseURL := fs.String("base-url", envOrDefault("BAC_FLEET_URL", daemon.DefaultBaseURL), "fleet checkin service base URL")
	stateDir := fs.String("state-dir", envOrDefault("BAC_FLEET_STATE_DIR", daemon.DefaultStateDir), "persistent state directory")
	releasePath := fs.String("release-path", envOrDefault("BAC_RELEASE_PATH", health.DefaultReleasePath), "path to /etc/bac-release")
	floorPath := fs.String("floor-path", envOrDefault("BAC_FLOOR_PATH", health.DefaultFloorPath), "path to committed floor file")
	updatingFlag := fs.String("updating-flag", updater.DefaultUpdatingFlagPath, "path to download updating flag file")
	updateLock := fs.String("update-lock", updater.DefaultUpdateLockPath, "path to rugix update-lock file")
	trialFlag := fs.String("trial-flag", trial.DefaultTrialFlagPath, "path to trial boot flag file")
	timeSyncPath := fs.String("timesync-path", trial.DefaultTimeSyncPath, "path to systemd-timesyncd synchronized flag")
	localGateScript := fs.String("local-gate-script", daemon.DefaultLocalGateScript, "path to local-gate-check script")
	rugixCtrlBin := fs.String("rugix-ctrl", updater.DefaultRugixCtrlBin, "rugix-ctrl binary name or path")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}

	if *showVersion {
		fmt.Println(Version)
		return 0
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	d, err := daemon.New(daemon.Config{
		BaseURL:          *baseURL,
		StateDir:         *stateDir,
		ReleasePath:      *releasePath,
		FloorPath:        *floorPath,
		UpdatingFlagPath: *updatingFlag,
		UpdateLockPath:   *updateLock,
		TrialFlagPath:    *trialFlag,
		TimeSyncPath:     *timeSyncPath,
		LocalGateScript:  *localGateScript,
		RugixCtrlBin:     *rugixCtrlBin,
		Version:          Version,
		Logger:           logger,
	})
	if err != nil {
		logger.Error("failed to initialize fleet-agent", "error", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	logger.Info("starting fleet-agent",
		"version", Version,
		"device_id", d.Store().DeviceID(),
		"fingerprint", d.Store().Fingerprint(),
		"base_url", *baseURL,
	)

	if err := d.Run(ctx); err != nil && !errors.Is(err, context.Canceled) {
		logger.Error("fleet-agent exited with error", "error", err)
		return 1
	}
	return 0
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
