package main

import (
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"time"
)

// A host is the box the program runs on: its clock, what its files hold,
// what its commands print and what its name resolver returns.
type host interface {
	Now() time.Time
	ReadFile(path string) (string, error)
	// ModTime returns the modification time of path, or an error if it does
	// not exist or cannot be inspected.
	ModTime(path string) (time.Time, error)
	// Run runs a command and returns everything it printed. When the
	// command can't be run, Run returns the reason instead.
	Run(name string, args ...string) string
	// Lookup resolves name through the box's configured DNS resolver and
	// reports the addresses returned and how long the lookup took.
	Lookup(ctx context.Context, name string) (addrs []string, elapsed time.Duration, err error)
}

// system is the box itself.
type system struct{}

func (system) Now() time.Time { return time.Now() }

func (system) ReadFile(path string) (string, error) {
	content, err := os.ReadFile(path)
	return string(content), err
}

func (system) ModTime(path string) (time.Time, error) {
	info, err := os.Stat(path)
	if err != nil {
		return time.Time{}, err
	}
	return info.ModTime(), nil
}

func (system) Run(name string, args ...string) string {
	cmd := exec.Command(name, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C") // print in English, whatever the box's language
	output, err := cmd.CombinedOutput()
	// A command that ran and failed has printed why. One that couldn't be
	// run has printed nothing, so the reason is all there is.
	var failed *exec.ExitError
	if err != nil && !errors.As(err, &failed) {
		return err.Error()
	}
	return string(output)
}

func (system) Lookup(ctx context.Context, name string) ([]string, time.Duration, error) {
	// PreferGo reads /etc/resolv.conf directly and honors ctx deadlines cleanly
	// instead of blocking inside libc's resolver. The trailing dot stops the
	// resolver trying local search domains first.
	r := &net.Resolver{PreferGo: true}
	start := time.Now()
	addrs, err := r.LookupHost(ctx, name+".")
	return addrs, time.Since(start), err
}
