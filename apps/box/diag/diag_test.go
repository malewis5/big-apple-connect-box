package diag

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestScrub(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"dial tcp 192.168.1.20:443: connect: refused", "dial tcp [redacted]:443: connect: refused"},
		{"lookup x on [fe80::1%eth0]:53: no such host", "lookup x on [[redacted]]:53: no such host"},
		{"dial 2001:db8::7: refused", "dial [redacted]: refused"},
		{"mapped ::ffff:10.0.0.1 down", "mapped [redacted] down"},
		{"wlan0 aa:bb:cc:dd:ee:ff and AA-BB-CC-DD-EE-0F", "wlan0 [redacted] and [redacted]"},
		{"aa:bb:cc:dd:ee:ff: down", "[redacted]: down"},
		// IPv6 ending in "::", whole or with a mark after it.
		{"prefix 2001:db8:: lost", "prefix [redacted] lost"},
		{"link fe80:: up", "link [redacted] up"},
		{"bound :: ok", "bound [redacted] ok"},
		{"route 2001:db8::/64 via eth0", "route [redacted]/64 via eth0"},
		{"dial [2001:db8::]:443: refused", "dial [[redacted]]:443: refused"},
		{"dial [fe80::1%eth0]:80", "dial [[redacted]]:80"},
		{"dial fe80::1: refused", "dial [redacted]: refused"},
		{"via 2001:db8::. done", "via [redacted]. done"},
		{"via 2001:db8:::", "via [redacted]:"},
		// A MAC-shaped tail takes its prefix with it, valid address or not.
		{"from 2001:db8::aa:bb:cc:dd:ee:ff now", "from [redacted] now"},
		{"from fe80::12:34:56:78:9a:bc now", "from [redacted] now"},
		{"zone fe80::1%br-lan up", "zone [redacted] up"},
		{"zone fe80::1%eth0_1 up", "zone [redacted]_1 up"},
		{"mapped ::ffff:192.0.2.1.", "mapped [redacted]."},
		// Full form, with no "::", glued to a label, a port or dots.
		{"addr:2001:db8:1234:5678:9abc:def0:1234:5678", "addr:[redacted]"},
		{"dial 2001:db8:1234:5678:9abc:def0:1234:5678:443", "dial [redacted]:443"},
		{"dial 2001:db8:1234:5678:9abc:def0:1234:5678.443", "dial [redacted].443"},
		{"at 2001:db8:1234:5678:9abc:def0:1234:5678..", "at [redacted].."},
		{"at 2001:db8:1234:5678:9abc:def0:1234:5678...", "at [redacted]..."},
		{"tcp6:fe80::1 down", "tcp[redacted] down"}, // "6:fe80::1" is an address too: fail closed
		{"1:2:3:4:5:6:7:8:9", "[redacted]:9"},
		// An address of three groups or more is redacted even glued to a word,
		// but "::" inside a word is no address.
		{"reply from 2001:db8:1234:5678:9abc:def0:1234:5678ms", "reply from [redacted]ms"},
		{"reply from 2001:db8:1234:5678:9abc:def0:1234:5678_eth0", "reply from [redacted]_eth0"},
		{"reply from 2001:db8::1ms", "reply from [redacted]ms"},
		{"addr2001:db8:1234:5678:9abc:def0:1234:5678 down", "addr[redacted] down"},
		{"ip_2001:db8:1234:5678:9abc:def0:1234:5678 down", "ip_[redacted] down"},
		{"addr2001:db8::1 down", "addr[redacted] down"},
		{"std::vector, failed:: retry", "std::vector, failed:: retry"},
		{"std::vector", "std::vector"},
		{"failed::", "failed::"},
		{"open /var/lib/big-apple-connect-box/outbox/diag.json: denied", "open [redacted]: denied"},
		{"open /home/pi/src/apps/box/store.go: bad", "open store.go: bad"},
		{"GET https://example.com/a/b: 503", "GET https://example.com/a/b: 503"},
		{"at 15:04:05 v0.1.7 code db.busy", "at 15:04:05 v0.1.7 code db.busy"},
		{"line one\nline\ttwo\r\n  three\x00", "line one line two three"},
		{"bad \xff byte", "bad ? byte"},
	} {
		if got := Scrub(c.in); got != c.want {
			t.Errorf("Scrub(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	if got := Scrub(c(250, "x")); len(got) != MaxMessage {
		t.Errorf("long message kept %d bytes", len(got))
	}
	if got := Scrub(c(150, "é")); len(got) > MaxMessage || !utf8.ValidString(got) {
		t.Errorf("multibyte cut badly: %d bytes, valid %v", len(got), utf8.ValidString(got))
	}
	in := "sqlite busy at /tmp/x.db 10.1.2.3 fe80::2 2001:db8:: [fe80::]:1 aa:bb:cc:dd:ee:ff 1:2:3:4:5:6:7:8:9 fe80::1::"
	if once := Scrub(in); Scrub(once) != once {
		t.Errorf("Scrub is not idempotent: %q then %q", once, Scrub(once))
	}
}

func c(n int, s string) string { return strings.Repeat(s, n) }

type exitErr int

func (e exitErr) Error() string { return fmt.Sprintf("exit status %d", int(e)) }
func (e exitErr) ExitCode() int { return int(e) }

func TestClassify(t *testing.T) {
	dnsTimeout := &net.DNSError{Err: "i/o timeout", Name: "google.com", Server: "192.168.1.1:53", IsTimeout: true}
	opErr := &net.OpError{Op: "read", Net: "udp", Err: errors.New("connection refused")}
	for _, c := range []struct {
		subsystem string
		err       error
		code      string
		status    int
		exit      int
	}{
		{"store", errors.New("write /var/lib/x.db: no space left on device"), "db.disk_full", 0, 0},
		{"store", errors.New("database or disk is full (13) (SQLITE_FULL)"), "db.disk_full", 0, 0},
		{"store", errors.New("open x.db: read-only file system"), "db.readonly", 0, 0},
		{"store", errors.New("attempt to write a readonly database (8) (SQLITE_READONLY)"), "db.readonly", 0, 0},
		{"store", errors.New("database disk image is malformed (11) (SQLITE_CORRUPT)"), "db.corrupt", 0, 0},
		{"store", errors.New("database is locked (5) (SQLITE_BUSY)"), "db.busy", 0, 0},
		{"store", errors.New("out of memory"), "db.error", 0, 0},
		{"ping", fmt.Errorf("resolve: %w", dnsTimeout), "dns.timeout", 0, 0},
		{"ping", errors.New("lookup x on 10.0.0.1:53: server misbehaving"), "dns.servfail", 0, 0},
		{"ping", errors.New("lookup x: SERVFAIL"), "dns.servfail", 0, 0},
		{"ping", errors.New("lookup google.com: no such host"), "dns.error", 0, 0},
		{"ping", errors.New("sendto: no route to host"), "net.no_route", 0, 0},
		{"scan", errors.New("dial tcp: connect: network is unreachable"), "net.no_route", 0, 0},
		{"upload", errors.New("tls: failed to verify certificate: x509: expired"), "net.tls", 0, 0},
		{"scan", context.DeadlineExceeded, "net.timeout", 0, 0},
		{"ping", errors.New("permission denied"), "net.error", 0, 0},
		{"scan", errors.New("download incomplete"), "scan.incomplete", 0, 0},
		{"scan", errors.New("websocket: bad handshake"), "scan.ndt7_failed", 0, 0},
		{"upload", errors.New("/api/upload answered 503 Service Unavailable"), "outbox.upload_failed", 503, 0},
		{"outbox", errors.New("gzip: invalid header"), "outbox.upload_failed", 0, 0},
		{"update", errors.New("check failed: lookup api.github.com: i/o timeout"), "update.check_failed", 0, 0},
		{"update", errors.New("fetch failed: https://x/y: 404 Not Found"), "update.fetch_failed", 404, 0},
		{"update", errors.New("verify failed: not verified: x509: bad cert"), "update.verify_failed", 0, 0},
		{"update", fmt.Errorf("selftest failed: %w", exitErr(3)), "update.selftest_failed", 0, 3},
		{"update", errors.New("install failed: v1 is not newer"), "update.install_failed", 0, 0},
		{"update", errors.New("roll back v0.1.2: gone"), "update.rollback", 0, 0},
		{"update", errors.New("weird"), "update.check_failed", 0, 0},
		{"runtime", errors.New("index out of range"), "runtime.panic", 0, 0},
		{"other", opErr, "net.error", 0, 0},
		{"other", errors.New("?"), "unknown.error", 0, 0},
	} {
		code, msg, status, exit := Classify(c.subsystem, c.err)
		if code != c.code || status != c.status || exit != c.exit || msg != Scrub(c.err.Error()) {
			t.Errorf("Classify(%s, %q) = %s %q %d %d, want %s %d %d", c.subsystem, c.err, code, msg, status, exit, c.code, c.status, c.exit)
		}
		if !validCode.MatchString(code) {
			t.Errorf("code %q is not allowlisted", code)
		}
	}
	if code, _, _, _ := Classify("ping", dnsTimeout); code != "dns.timeout" {
		t.Errorf("DNS timeout: %s", code)
	}
	if _, msg, _, _ := Classify("ping", dnsTimeout); strings.Contains(msg, "192.168") {
		t.Errorf("message kept the resolver: %q", msg)
	}
	if code, msg, s, e := Classify("store", nil); code != "" || msg != "" || s != 0 || e != 0 {
		t.Errorf("nil error classified as %s", code)
	}
}

func TestSite(t *testing.T) {
	got, want := Site(0), "diag/diag_test.go:"
	if !strings.HasPrefix(got, want) || strings.Contains(got, "/Users/") || strings.HasPrefix(got, "/") {
		t.Errorf("Site = %q, want %s…", got, want)
	}
	func() {
		defer func() {
			recover()
			got = PanicFrames(1)
		}()
		boom()
	}()
	frames := strings.Split(got, ",")
	if len(frames) != 3 || !strings.HasPrefix(frames[0], "diag/diag_test.go:") || len(got) > MaxSite {
		t.Errorf("PanicFrames = %q, want 3 module frames from the panic", got)
	}
	if frames[0] != boomSite {
		t.Errorf("first frame %q, want the panic at %s", frames[0], boomSite)
	}
}

var boomSite string

func boom() { boomSite = Site(0); panic("boom") }

func TestRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diag.json")
	at := time.Date(2026, 12, 8, 15, 42, 7, 0, time.FixedZone("EST", -5*3600))
	busy := Entry{Code: "db.busy", Subsystem: "store", Message: "locked at 10.0.0.2", Site: "store.go:112"}
	must(t, Record(path, at, busy))
	busy.Message = "locked again\nat /etc/x"
	must(t, Record(path, at.Add(2*time.Hour), busy))
	must(t, Record(path, at, Entry{Code: "db.busy", Subsystem: "store", Site: "store.go:200"}))
	got := Read(path)
	if len(got) != 2 {
		t.Fatalf("entries %+v, want 2", got)
	}
	want := Entry{Code: "db.busy", Subsystem: "store", Message: "locked again at [redacted]", Site: "store.go:112", Count: 2, LastHour: "2026-12-08T22:00:00Z"}
	if got[0] != want {
		t.Errorf("entry %+v\nwant  %+v", got[0], want)
	}
	if got[1].Count != 1 || got[1].LastHour != "2026-12-08T20:00:00Z" {
		t.Errorf("second entry %+v", got[1])
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0644 {
		t.Errorf("mode %v, %v", info.Mode().Perm(), err)
	}
	left, _ := os.ReadDir(filepath.Dir(path))
	if len(left) != 1 {
		t.Errorf("left behind %v", left)
	}
	must(t, Ack(path, got, Read))
	must(t, Ack(path, got, Read))
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("file kept after acking every entry: %v", err)
	}
}

// Ack takes off only what was sent: counts added since, entries never sent
// and entries new since stay, in a file still 0644 with no leftovers.
func TestAck(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diag.json")
	at := time.Date(2026, 12, 8, 15, 0, 0, 0, time.UTC)
	busy, tls, dns := Entry{Code: "db.busy", Subsystem: "store", Site: "s.go:1"}, Entry{Code: "net.tls", Subsystem: "upload"}, Entry{Code: "dns.timeout", Subsystem: "ping"}
	for _, e := range []Entry{busy, busy, tls} {
		must(t, Record(path, at, e))
	}
	sent := Read(path)
	for _, e := range []Entry{busy, busy, busy, dns} {
		must(t, Record(path, at.Add(time.Hour), e))
	}
	must(t, Ack(path, nil, Read))
	must(t, Ack(path, sent[:1], Read)) // db.busy ×2; net.tls stays unsent
	counts := map[string]int{}
	for _, e := range Read(path) {
		counts[e.Code] = e.Count
	}
	if want := map[string]int{"db.busy": 3, "net.tls": 1, "dns.timeout": 1}; !maps.Equal(counts, want) {
		t.Errorf("left %v, want %v", counts, want)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0644 {
		t.Errorf("mode %v, %v", info.Mode().Perm(), err)
	}
	if left, _ := os.ReadDir(filepath.Dir(path)); len(left) != 1 {
		t.Errorf("left behind %v", left)
	}
	// Acking a file that's gone, or one read refuses, leaves nothing.
	must(t, Ack(filepath.Join(t.TempDir(), "diag.json"), sent, Read))
	must(t, Ack(path, sent, func(string) []Entry { return nil }))
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("unreadable file kept: %v", err)
	}
}

// Faults recorded while uploads are acked are never lost: every record is
// either acked or still in the file.
func TestConcurrentAck(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diag.json")
	var wg sync.WaitGroup
	for i := range 10 {
		wg.Go(func() {
			for range 10 {
				if err := Record(path, time.Now(), Entry{Code: "db.busy", Subsystem: "store", Site: fmt.Sprint(i % 3)}); err != nil {
					t.Error(err)
				}
			}
		})
	}
	acked, stop := 0, make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			default:
			}
			sent := Read(path)
			if err := Ack(path, sent, Read); err != nil {
				t.Error(err)
			}
			for _, e := range sent {
				acked += e.Count
			}
		}
	}()
	wg.Wait()
	close(stop)
	<-done
	for _, e := range Read(path) {
		acked += e.Count
	}
	if acked != 100 {
		t.Errorf("%d records acked or kept, want 100", acked)
	}
}

func TestCap(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diag.json")
	at := time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC)
	for i := range 20 {
		must(t, Record(path, at.Add(time.Duration(i)*time.Hour), Entry{Code: "net.error", Subsystem: "ping", Site: fmt.Sprintf("ping.go:%d", i)}))
	}
	got := Read(path)
	if len(got) != MaxEntries || got[0].Site != "ping.go:19" || got[MaxEntries-1].Site != "ping.go:4" {
		t.Errorf("%d entries, newest %s, oldest %s: want the 16 newest", len(got), got[0].Site, got[len(got)-1].Site)
	}
}

func TestMerge(t *testing.T) {
	a := []Entry{
		{Code: "db.busy", Site: "s:1", Message: "old", Count: 99999, LastHour: "2026-12-08T10:00:00Z"},
		{Code: "Bad Code", Count: 1},
		{Code: "db.error", Count: 0},
	}
	b := []Entry{
		{Code: "db.busy", Site: "s:1", Message: "older", Count: 5, LastHour: "2026-12-08T09:00:00Z"},
		{Code: "net.tls", Message: "x", Count: 1, LastHour: "2026-12-08T11:00:00Z"},
	}
	got := Merge(a, b)
	if len(got) != 2 || got[0].Code != "net.tls" || got[1].Count != MaxCount || got[1].Message != "old" || got[1].LastHour != "2026-12-08T10:00:00Z" {
		t.Errorf("Merge = %+v", got)
	}
}

func TestDamagedFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "diag.json")
	for _, damaged := range []string{"{not json", `{"code":"db.busy"}`, "null", `[{"code":"db.busy","count":-4}]`} {
		must(t, os.WriteFile(path, []byte(damaged), 0660))
		if Read(path) != nil {
			t.Errorf("%s: entries from a damaged file", damaged)
		}
		must(t, Record(path, time.Now(), Entry{Code: "db.corrupt", Subsystem: "store"}))
		if got := Read(path); len(got) != 1 || got[0].Count != 1 {
			t.Errorf("%s: after Record %+v", damaged, got)
		}
	}
	// A lock left by a killed writer, or stamped by a clock since set back.
	for _, stamp := range []time.Time{time.Now().Add(-time.Minute), time.Now().Add(time.Hour)} {
		must(t, os.WriteFile(path+".lock", nil, 0660))
		must(t, os.Chtimes(path+".lock", stamp, stamp))
		must(t, Record(path, time.Now(), Entry{Code: "db.corrupt", Subsystem: "store"}))
	}
	if _, err := os.Stat(path + ".lock"); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("lock left: %v", err)
	}
}

// A file the other account wrote but this one can't read is an error, not a
// fresh start: Record leaves its entries for the account that can.
func TestRecordUnreadable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diag.json")
	busy := Entry{Code: "db.busy", Subsystem: "store"}
	must(t, Record(path, time.Now(), busy))
	must(t, Record(path, time.Now(), Entry{Code: "net.tls", Subsystem: "upload"}))
	must(t, os.Chmod(path, 0))
	t.Cleanup(func() { os.Chmod(path, 0644) })
	if _, err := os.ReadFile(path); err == nil {
		t.Skip("running as root: every file is readable")
	}
	if err := Record(path, time.Now(), busy); !errors.Is(err, os.ErrPermission) {
		t.Errorf("Record on an unreadable file: %v, want permission denied", err)
	}
	must(t, os.Chmod(path, 0644))
	if got := Read(path); len(got) != 2 || got[0].Count+got[1].Count != 2 {
		t.Errorf("entries %+v, want both kept as they were", got)
	}
}

// A stale lock that can't be removed (here a folder with a file in it) fails
// Record at once rather than spinning.
func TestLockUnremovable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diag.json")
	must(t, os.MkdirAll(filepath.Join(path+".lock", "x"), 0770))
	old := time.Now().Add(-time.Minute)
	must(t, os.Chtimes(path+".lock", old, old))
	done := make(chan error, 1)
	start := time.Now()
	go func() { done <- Record(path, time.Now(), Entry{Code: "db.busy", Subsystem: "store"}) }()
	select {
	case err := <-done:
		if err == nil || time.Since(start) > time.Second {
			t.Errorf("Record = %v after %v, want an error at once", err, time.Since(start))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Record still spinning on a lock it can't remove")
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("wrote without the lock: %v", err)
	}
}

func TestConcurrentRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "diag.json")
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Go(func() {
			for range 5 {
				if err := Record(path, time.Now(), Entry{Code: "db.busy", Subsystem: "store", Site: fmt.Sprint(i % 2)}); err != nil {
					t.Error(err)
				}
			}
		})
	}
	wg.Wait()
	got := Read(path)
	if len(got) != 2 || got[0].Count+got[1].Count != 100 {
		t.Errorf("entries %+v, want 100 records in 2", got)
	}
}

func TestPayloadJSON(t *testing.T) {
	data, err := json.Marshal(Payload{Version: "v0.1.7", Entries: []Entry{{Code: "db.busy", Subsystem: "store", Message: "m", Count: 1, LastHour: "2026-12-08T15:00:00Z"}}})
	must(t, err)
	want := `{"version":"v0.1.7","entries":[{"code":"db.busy","subsystem":"store","message":"m","count":1,"last_hour":"2026-12-08T15:00:00Z"}]}`
	if string(data) != want {
		t.Errorf("%s\nwant %s", data, want)
	}
}
