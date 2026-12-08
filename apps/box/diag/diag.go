// Package diag records the box's faults as a few deduplicated, scrubbed
// entries for POST /api/diagnostics. Nothing in an entry identifies a home:
// messages lose addresses and paths, and times are UTC hours.
package diag

import (
	"context"
	"errors"
	"net"
	"path"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

const (
	MaxEntries = 16
	MaxMessage = 200
	MaxSite    = 120
	MaxCount   = 100000
)

// Entry is one fault, counted per (Code, Site).
type Entry struct {
	Code       string `json:"code"`
	Subsystem  string `json:"subsystem"`
	Message    string `json:"message"`
	Site       string `json:"site,omitempty"`
	HTTPStatus int    `json:"http_status,omitempty"`
	ExitCode   int    `json:"exit_code,omitempty"`
	Count      int    `json:"count"`
	LastHour   string `json:"last_hour"`
}

// Payload is the body of POST /api/diagnostics.
type Payload struct {
	Version string  `json:"version"`
	Entries []Entry `json:"entries"`
}

var (
	validCode  = regexp.MustCompile(`^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$`)
	httpStatus = regexp.MustCompile(`\b([1-5][0-9]{2}) [A-Z][a-z]`)
)

// Classify names err with a namespaced code and a scrubbed message, and
// pulls out an HTTP status ("503 Service Unavailable") or process exit code.
func Classify(subsystem string, err error) (code, msg string, status, exit int) {
	if err == nil {
		return "", "", 0, 0
	}
	raw := err.Error()
	if m := httpStatus.FindStringSubmatch(raw); m != nil {
		status, _ = strconv.Atoi(m[1])
	}
	var ec interface{ ExitCode() int }
	if errors.As(err, &ec) && ec.ExitCode() > 0 && ec.ExitCode() < 256 {
		exit = ec.ExitCode()
	}
	return classify(subsystem, err, strings.ToLower(raw)), Scrub(raw), status, exit
}

func classify(subsystem string, err error, s string) string {
	has := func(subs ...string) bool {
		for _, sub := range subs {
			if strings.Contains(s, sub) {
				return true
			}
		}
		return false
	}
	if subsystem == "store" || has("sqlite") {
		switch {
		case has("no space left", "sqlite_full", "disk is full"):
			return "db.disk_full"
		case has("read-only file system", "sqlite_readonly", "readonly database"):
			return "db.readonly"
		case has("sqlite_corrupt", "malformed", "not a database"):
			return "db.corrupt"
		case has("sqlite_busy", "locked"):
			return "db.busy"
		}
		return "db.error"
	}
	if subsystem == "runtime" {
		return "runtime.panic"
	}
	// The updater prefixes each error with the step that failed.
	if subsystem == "update" {
		for _, step := range []string{"check", "fetch", "verify", "selftest", "install"} {
			if strings.HasPrefix(s, step+" failed") {
				return "update." + step + "_failed"
			}
		}
		if has("roll back", "rolled back") {
			return "update.rollback"
		}
	}
	timeout := has("timeout", "timed out") || errors.Is(err, context.DeadlineExceeded)
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		timeout = true
	}
	var dns *net.DNSError
	switch {
	case errors.As(err, &dns) || has("lookup "):
		switch {
		case timeout:
			return "dns.timeout"
		case has("servfail", "server misbehaving"):
			return "dns.servfail"
		}
		return "dns.error"
	case has("no route", "network is unreachable"):
		return "net.no_route"
	case has("x509", "tls", "certificate"):
		return "net.tls"
	case timeout:
		return "net.timeout"
	}
	switch subsystem {
	case "ping":
		return "net.error"
	case "scan":
		if has("incomplete") {
			return "scan.incomplete"
		}
		return "scan.ndt7_failed"
	case "outbox", "upload":
		return "outbox.upload_failed"
	case "update":
		return "update.check_failed"
	}
	var op *net.OpError
	if errors.As(err, &op) {
		return "net.error"
	}
	return "unknown.error"
}

// Site is the module-relative file:line of the caller skip frames up
// (0 is Site's caller), such as "store.go:112".
func Site(skip int) string {
	_, file, line, ok := runtime.Caller(skip + 1)
	if !ok {
		return ""
	}
	rel := moduleRel(file)
	if rel == "" {
		rel = path.Base(file)
	}
	return clip(rel+":"+strconv.Itoa(line), MaxSite)
}

// PanicFrames lists up to three module frames of a panicking stack, comma
// separated. Call it from the deferred recover; skip 1 leaves that out.
func PanicFrames(skip int) string {
	pc := make([]uintptr, 64)
	frames := runtime.CallersFrames(pc[:runtime.Callers(skip+2, pc)])
	var out string
	for n := 0; n < 3; {
		f, more := frames.Next()
		if rel := moduleRel(f.File); rel != "" && !strings.HasPrefix(f.Function, "runtime.") {
			site := rel + ":" + strconv.Itoa(f.Line)
			if out != "" {
				site = "," + site
			}
			if len(out)+len(site) > MaxSite {
				break
			}
			out, n = out+site, n+1
		}
		if !more {
			break
		}
	}
	return out
}
