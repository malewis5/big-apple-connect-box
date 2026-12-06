package main

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// A Linux machine answers a ping of itself. Other systems need not, and a
// Mac's firewall can be set not to. Where the kernel lets no one open the
// socket a ping needs, there is nothing to test either.
func TestSystemPing(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the box runs Linux")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	rtt, err := (system{}).Ping(ctx, "127.0.0.1")
	if errors.Is(err, fs.ErrPermission) {
		t.Skip(err)
	}
	if err != nil || rtt <= 0 || rtt > time.Second {
		t.Errorf("round trip %s, error %v: want a reply", rtt, err)
	}
}

func TestSystemReadFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "uptime")
	if err := os.WriteFile(path, []byte("57630.62 230240.11\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := (system{}).ReadFile(path); err != nil || got != "57630.62 230240.11\n" {
		t.Errorf("read %q, error %v", got, err)
	}
	if _, err := (system{}).ReadFile(path + ".missing"); err == nil {
		t.Error("no error for a missing file")
	}
}

func TestSystemNow(t *testing.T) {
	before := time.Now()
	if got := (system{}).Now(); got.Before(before) || got.After(time.Now()) {
		t.Errorf("now %s, want the current time", got)
	}
}

// A canceled context returns promptly without waiting on the network.
func TestSystemLookupCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	addrs, _, err := (system{}).Lookup(ctx, "example.com")
	if err == nil || len(addrs) != 0 {
		t.Errorf("addrs %v, err %v: want an error and no addresses", addrs, err)
	}
}
