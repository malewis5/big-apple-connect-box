package main

import (
	"context"
	"errors"
	"io/fs"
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
	rtt, err := (system{}).Ping("127.0.0.1")
	if errors.Is(err, fs.ErrPermission) {
		t.Skip(err)
	}
	if err != nil || rtt <= 0 || rtt > time.Second {
		t.Errorf("round trip %s, error %v: want a reply", rtt, err)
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
