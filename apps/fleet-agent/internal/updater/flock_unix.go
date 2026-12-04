//go:build unix

package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

const lockPollInterval = 25 * time.Millisecond

// WaitForUpdateLockRelease waits until the rugix update lock at lockPath can be
// acquired exclusively and immediately released, bounded by maxWait (or
// DefaultLockWaitMax if maxWait <= 0). If lockPath does not exist, it returns
// nil immediately.
//
// Per S3, this ensures any in-flight rugix-ctrl-daemon download has released
// /run/rugix/update-lock before fleet-agent removes /run/bac/download/updating.
func WaitForUpdateLockRelease(ctx context.Context, lockPath string, maxWait time.Duration) error {
	if lockPath == "" {
		lockPath = DefaultUpdateLockPath
	}
	if maxWait <= 0 {
		maxWait = DefaultLockWaitMax
	}

	f, err := os.Open(lockPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("open update lock %s: %w", lockPath, err)
	}
	defer f.Close()

	waitCtx, cancel := context.WithTimeout(ctx, maxWait)
	defer cancel()

	fd := int(f.Fd())
	ticker := time.NewTicker(lockPollInterval)
	defer ticker.Stop()

	for {
		err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			_ = unix.Flock(fd, unix.LOCK_UN)
			return nil
		}
		if !errors.Is(err, unix.EWOULDBLOCK) && !errors.Is(err, unix.EAGAIN) && !errors.Is(err, unix.EINTR) {
			return fmt.Errorf("flock %s: %w", lockPath, err)
		}

		select {
		case <-waitCtx.Done():
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("%w: %v", ErrLockWaitTimeout, waitCtx.Err())
		case <-ticker.C:
		}
	}
}
