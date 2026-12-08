package main

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
	"github.com/malewis5/big-apple-connect-box/apps/box/diag"
	"github.com/malewis5/big-apple-connect-box/apps/box/update"
)

// fakeClient stands in for M-Lab's client. Each half of the test either
// fails to start or ends at once, leaving the measurements given for it.
type fakeClient struct {
	fqdn     string
	startErr map[spec.TestKind]error
	measured map[spec.TestKind]*ndt7.LatestMeasurements

	started []spec.TestKind // the halves asked to start, in order
	results map[spec.TestKind]*ndt7.LatestMeasurements
}

func (f *fakeClient) start(kind spec.TestKind) (<-chan spec.Measurement, error) {
	f.started = append(f.started, kind)
	// As in M-Lab's client, a half has an empty result from the moment it
	// is asked to start.
	if f.results == nil {
		f.results = map[spec.TestKind]*ndt7.LatestMeasurements{}
	}
	f.results[kind] = &ndt7.LatestMeasurements{}
	if err := f.startErr[kind]; err != nil {
		return nil, err
	}
	if m := f.measured[kind]; m != nil {
		f.results[kind] = m
	}
	ended := make(chan spec.Measurement)
	close(ended)
	return ended, nil
}

func (f *fakeClient) StartDownload(context.Context) (<-chan spec.Measurement, error) {
	return f.start(spec.TestDownload)
}

func (f *fakeClient) StartUpload(context.Context) (<-chan spec.Measurement, error) {
	return f.start(spec.TestUpload)
}

func (f *fakeClient) Results() map[spec.TestKind]*ndt7.LatestMeasurements { return f.results }

func (f *fakeClient) ServerFQDN() string { return f.fqdn }

// downloaded returns what a download at 100 Mbit/s leaves after running for d.
func downloaded(d time.Duration) *ndt7.LatestMeasurements {
	return &ndt7.LatestMeasurements{
		ConnectionInfo: &spec.ConnectionInfo{UUID: "dl-uuid", Client: "203.0.113.5:54321", Server: "198.51.100.7:443"},
		Client: spec.Measurement{AppInfo: &spec.AppInfo{
			NumBytes:    int64(12_500_000 * d.Seconds()),
			ElapsedTime: d.Microseconds(),
		}},
	}
}

// uploaded returns what an upload at 20 Mbit/s leaves after running for d.
func uploaded(d time.Duration) *ndt7.LatestMeasurements {
	return &ndt7.LatestMeasurements{
		ConnectionInfo: &spec.ConnectionInfo{UUID: "ul-uuid", Client: "203.0.113.5:54322", Server: "198.51.100.7:443"},
		Server: spec.Measurement{TCPInfo: &spec.TCPInfo{
			BytesReceived: int64(2_500_000 * d.Seconds()),
			ElapsedTime:   d.Microseconds(),
		}},
	}
}

// both is the two halves, in the order a scan runs them.
var both = []spec.TestKind{spec.TestDownload, spec.TestUpload}

// A download and an upload that both run to the end make a scan that passed.
func TestRunTestComplete(t *testing.T) {
	client := &fakeClient{
		fqdn: "ndt-mlab1-lga05.mlab-oti.measurement-lab.org",
		measured: map[spec.TestKind]*ndt7.LatestMeasurements{
			spec.TestDownload: downloaded(10 * time.Second),
			spec.TestUpload:   uploaded(10 * time.Second),
		},
	}
	before := time.Now()
	scan, err := runTest(client, time.Now(), time.Now)
	if err != nil {
		t.Fatalf("error %v, want none", err)
	}
	if !scan.Passed || scan.Error != "" {
		t.Errorf("passed %v, error %q: want passed and no error", scan.Passed, scan.Error)
	}
	if !reflect.DeepEqual(client.started, both) {
		t.Errorf("started %v, want %v", client.started, both)
	}
	if scan.StartedAt.Before(before) || scan.CompletedAt.Before(scan.StartedAt) {
		t.Errorf("started %s, completed %s: want now, in that order", scan.StartedAt, scan.CompletedAt)
	}
	if scan.Version != version {
		t.Errorf("version %q, want %q", scan.Version, version)
	}
	check(t, "ServerFQDN", scan.ServerFQDN, "ndt-mlab1-lga05.mlab-oti.measurement-lab.org")
	check(t, "DownloadThroughput", scan.DownloadThroughput, 100)
	check(t, "UploadThroughput", scan.UploadThroughput, 20)
}

// A test's duration comes from the counter its throughput is computed from:
// the client's for a download, the server's for an upload.
func TestDuration(t *testing.T) {
	download := &ndt7.LatestMeasurements{
		Client: spec.Measurement{AppInfo: &spec.AppInfo{ElapsedTime: 9_800_000}},
		// The server's counter is not the download's duration.
		Server: spec.Measurement{TCPInfo: &spec.TCPInfo{ElapsedTime: 1}},
	}
	upload := &ndt7.LatestMeasurements{
		Client: spec.Measurement{AppInfo: &spec.AppInfo{ElapsedTime: 1}},
		Server: spec.Measurement{TCPInfo: &spec.TCPInfo{
			BytesReceived: 1,
			ElapsedTime:   3_200_000,
		}},
	}
	for _, c := range []struct {
		name    string
		kind    spec.TestKind
		results *ndt7.LatestMeasurements
		want    time.Duration
	}{
		{"complete download", spec.TestDownload, download, 9800 * time.Millisecond},
		{"upload that broke off", spec.TestUpload, upload, 3200 * time.Millisecond},
		{"download with no measurement", spec.TestDownload, &ndt7.LatestMeasurements{}, 0},
		{"upload with no measurement", spec.TestUpload, &ndt7.LatestMeasurements{}, 0},
		{"nil measurements", spec.TestDownload, nil, 0},
	} {
		if got := duration(c.kind, c.results); got != c.want {
			t.Errorf("%s: %s, want %s", c.name, got, c.want)
		}
	}
}

// A scan fails when either half can't start or stops early. The other half
// still runs, and what M-Lab did measure is kept.
func TestRunTestFailed(t *testing.T) {
	const full, short = 10 * time.Second, 3200 * time.Millisecond
	noRoute := errors.New("no route to host")
	for _, c := range []struct {
		name         string
		startErr     map[spec.TestKind]error
		download     *ndt7.LatestMeasurements
		upload       *ndt7.LatestMeasurements
		wantError    string
		wantDownload bool // whether a download throughput is kept
		wantUpload   bool
	}{
		{
			name:       "download can't start",
			startErr:   map[spec.TestKind]error{spec.TestDownload: noRoute},
			upload:     uploaded(full),
			wantError:  "download: no route to host",
			wantUpload: true,
		},
		{
			name:         "upload can't start",
			startErr:     map[spec.TestKind]error{spec.TestUpload: noRoute},
			download:     downloaded(full),
			wantError:    "upload: no route to host",
			wantDownload: true,
		},
		{
			name:      "neither can start",
			startErr:  map[spec.TestKind]error{spec.TestDownload: noRoute, spec.TestUpload: noRoute},
			wantError: "download: no route to host\nupload: no route to host",
		},
		{
			name:         "download stops early",
			download:     downloaded(short),
			upload:       uploaded(full),
			wantError:    "download: stopped after 3.2s; a complete test runs at least 9s",
			wantDownload: true,
			wantUpload:   true,
		},
		{
			name:         "upload stops early",
			download:     downloaded(full),
			upload:       uploaded(short),
			wantError:    "upload: stopped after 3.2s; a complete test runs at least 9s",
			wantDownload: true,
			wantUpload:   true,
		},
		{
			name:         "download just short of complete",
			download:     downloaded(8900 * time.Millisecond),
			upload:       uploaded(full),
			wantError:    "download: stopped after 8.9s; a complete test runs at least 9s",
			wantDownload: true,
			wantUpload:   true,
		},
		{
			name:       "download ends with nothing measured",
			upload:     uploaded(full),
			wantError:  "download: stopped after 0s; a complete test runs at least 9s",
			wantUpload: true,
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			client := &fakeClient{
				startErr: c.startErr,
				measured: map[spec.TestKind]*ndt7.LatestMeasurements{
					spec.TestDownload: c.download,
					spec.TestUpload:   c.upload,
				},
			}
			scan, err := runTest(client, time.Now(), time.Now)
			if err == nil || err.Error() != c.wantError {
				t.Errorf("error %v, want %q", err, c.wantError)
			}
			if scan.Passed || scan.Error != c.wantError {
				t.Errorf("passed %v, error %q: want failed with %q", scan.Passed, scan.Error, c.wantError)
			}
			if !reflect.DeepEqual(client.started, both) {
				t.Errorf("started %v, want %v", client.started, both)
			}
			if got := scan.DownloadThroughput != nil; got != c.wantDownload {
				t.Errorf("download throughput kept: %v, want %v", got, c.wantDownload)
			}
			if got := scan.UploadThroughput != nil; got != c.wantUpload {
				t.Errorf("upload throughput kept: %v, want %v", got, c.wantUpload)
			}
		})
	}
}

// Nine seconds is the shortest complete test.
func TestRunTestShortestComplete(t *testing.T) {
	scan, err := runTest(&fakeClient{measured: map[spec.TestKind]*ndt7.LatestMeasurements{
		spec.TestDownload: downloaded(9 * time.Second),
		spec.TestUpload:   uploaded(9 * time.Second),
	}}, time.Now(), time.Now)
	if err != nil || !scan.Passed {
		t.Errorf("passed %v, error %v: want passed", scan.Passed, err)
	}
}

// A failed scan is still saved, with why it failed, and run returns the
// failure so the program exits with an error.
func TestRunFailed(t *testing.T) {
	dir := t.TempDir()
	path := monthlyPath(dir, piHost().now)
	noRoute := errors.New("no route to host")
	client := &fakeClient{startErr: map[spec.TestKind]error{spec.TestDownload: noRoute, spec.TestUpload: noRoute}}

	err := run(dir, client, piHost())

	const reason = "download: no route to host\nupload: no route to host"
	if want := "scan 1 failed: " + reason; err == nil || err.Error() != want {
		t.Errorf("error %v, want %q", err, want)
	}
	want := [][]any{{int64(0), reason, version, nil, nil, "eth0", "ethernet", int64(1000)}}
	if got := savedScans(t, path); !reflect.DeepEqual(got, want) {
		t.Errorf("saved:\n got  %v\n want %v", got, want)
	}
}

// savedScans returns the outcome of every scan in the database at path: passed, error,
// version, the two throughputs, and the box's link details.
func savedScans(t *testing.T, path string) [][]any {
	t.Helper()
	db := testDB(t, path)
	return readRows(t, db, `SELECT passed, error, version, DownloadThroughput, UploadThroughput, interface, link_type, link_speed_mbps FROM scans ORDER BY id`)
}

// A scan that passed is saved with what it measured and no error, and run
// returns none.
func TestRunPassed(t *testing.T) {
	dir := t.TempDir()
	path := monthlyPath(dir, piHost().now)
	client := &fakeClient{measured: map[spec.TestKind]*ndt7.LatestMeasurements{
		spec.TestDownload: downloaded(10 * time.Second),
		spec.TestUpload:   uploaded(10 * time.Second),
	}}

	if err := run(dir, client, piHost()); err != nil {
		t.Errorf("error %v, want none", err)
	}
	want := [][]any{{int64(1), nil, version, 100.0, 20.0, "eth0", "ethernet", int64(1000)}}
	if got := savedScans(t, path); !reflect.DeepEqual(got, want) {
		t.Errorf("saved:\n got  %v\n want %v", got, want)
	}
}

// When the database can't be opened there is nowhere to save a scan, so no
// test is run.
func TestRunCannotOpenDatabase(t *testing.T) {
	client := &fakeClient{}
	err := run(filepath.Join(t.TempDir(), "missing", "scans.db"), client, piHost())
	if err == nil {
		t.Error("no error, want one")
	}
	if len(client.started) != 0 {
		t.Errorf("started %v, want nothing", client.started)
	}
}

// M-Lab's own client, unable to connect, behaves as fakeClient assumes: each
// half returns an error and the scan fails with nothing measured. No
// connection is made.
func TestRunTestCannotConnect(t *testing.T) {
	client := ndt7.NewClient(clientName, version)
	client.Server = "ndt.example:443" // a named server, so M-Lab isn't asked for one
	client.Dialer.NetDialContext = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("no route to host")
	}

	scan, err := runTest(mlab{client}, time.Now(), time.Now)

	const want = "download: no route to host\nupload: no route to host"
	if err == nil || err.Error() != want {
		t.Errorf("error %v, want %q", err, want)
	}
	if scan.Passed || scan.Error != want {
		t.Errorf("passed %v, error %q: want failed with %q", scan.Passed, scan.Error, want)
	}
	// The client names the server it tried, and measured nothing.
	check(t, "ServerFQDN", scan.ServerFQDN, "ndt.example")
	if scan.DownloadThroughput != nil || scan.UploadThroughput != nil || scan.ClientIP != nil {
		t.Errorf("got %+v: want nothing measured", scan.Summary)
	}
}

// "version" prints the version and does nothing else.
func TestVersion(t *testing.T) {
	t.Chdir(t.TempDir())
	out, err := os.Create("out")
	must(t, err)
	stdout := os.Stdout
	os.Stdout = out
	err = start([]string{"version"})
	os.Stdout = stdout
	if printed, _ := os.ReadFile("out"); err != nil || string(printed) != version+"\n" {
		t.Errorf("printed %q, error %v: want %q", printed, err, version)
	}
	if _, err := os.Stat(monthlyPath(".", time.Now())); err == nil {
		t.Error("a database was created")
	}
}

// The updater has finished before anything of the check-in runs, and its
// error is what the wake returns. A release tests its updater and not its
// check-in before a box switches to it, so a check-in that hangs or
// crashes, even one that brings the program down, must find the update
// already done.
func TestUpdateRunsBeforeCheckIn(t *testing.T) {
	stubWake(t)
	failed := errors.New("the update failed")
	updated := false
	runUpdate = func(string, string, update.Repo, string) error { updated = true; return failed }
	checkIn = func(string, string, string, string, int) bool { return false }
	if err := start([]string{"update"}); !updated || err != failed {
		t.Errorf("updated %v, error %v: want the updater's own error", updated, err)
	}

	// A check-in that never returns: the update is done when it starts.
	updated = false
	entered, release, done := make(chan bool), make(chan bool), make(chan bool)
	checkIn = func(string, string, string, string, int) bool { entered <- updated; <-release; return false }
	go func() { start([]string{"update"}); close(done) }()
	if !<-entered {
		t.Error("the check-in ran before the updater had finished")
	}
	close(release)
	<-done

	// One that panics: the same.
	updated = false
	checkIn = func(string, string, string, string, int) bool {
		if !updated {
			t.Error("the check-in ran before the updater had finished")
		}
		panic("the check-in is broken")
	}
	defer func() {
		if recover() == nil {
			t.Error("the check-in was not run")
		}
	}()
	start([]string{"update"})
}

// An argument the program doesn't know is an error. It must never fall
// through to a scan, which is a real speed test.
func TestStartUnknownArgument(t *testing.T) {
	t.Chdir(t.TempDir())
	for _, args := range [][]string{{"pings"}, {"ping", "now"}, {"--help"}, {""}, {"update", "now"}, {"update", "--check", "now"}, {"update", "--rollback"}, {"selftest", "now"}, {"version", "now"}} {
		if err := start(args); err == nil || !strings.Contains(err.Error(), "usage") {
			t.Errorf("%q: error %v, want the usage", args, err)
		}
	}
	if _, err := os.Stat(monthlyPath(".", time.Now())); err == nil {
		t.Error("a database was created")
	}
}

// The outbox goes to /api/upload beside the check-in address, and nowhere
// when there is no check-in address of that shape.
func TestUploadURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://fleet.example/api/checkin": "https://fleet.example/api/upload",
		"":                                  "",
		"https://fleet.example/checkin":     "",
	} {
		if got := uploadURL(in); got != want {
			t.Errorf("uploadURL(%q) = %q, want %q", in, got, want)
		}
		if got, want := diagnosticsURL(in), strings.Replace(want, "/api/upload", "/api/diagnostics", 1); got != want {
			t.Errorf("diagnosticsURL(%q) = %q, want %q", in, got, want)
		}
	}
}

// stubWake stands in for every step of an update wake, and puts them back
// after the test.
func stubWake(t *testing.T) {
	oldRun, oldCheckIn, oldUpload, oldDiag, oldURL := runUpdate, checkIn, uploadOutbox, uploadDiagnostics, checkinURL
	t.Cleanup(func() {
		runUpdate, checkIn, uploadOutbox, uploadDiagnostics, checkinURL = oldRun, oldCheckIn, oldUpload, oldDiag, oldURL
	})
	uploadOutbox = func(string, string, string) error { return nil }
	uploadDiagnostics = func(string, string, string, string) error { return nil }
}

// A crash is counted as runtime.panic, where it happened, in the
// diagnostics of the account that ran, and still brings the program down.
func TestRecordPanic(t *testing.T) {
	t.Chdir(t.TempDir())
	must(t, os.Mkdir("outbox", 0770))
	for _, c := range []struct{ arg, path string }{{"ping", filepath.Join("outbox", "diag.json")}, {"update", "diag.json"}} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s: the panic was swallowed", c.arg)
				}
			}()
			defer recordPanic([]string{c.arg})
			crash()
		}()
		got := diag.Read(c.path)
		if len(got) != 1 || got[0].Code != "runtime.panic" || got[0].Subsystem != "runtime" ||
			got[0].Message != "boom at [redacted]" || !strings.HasPrefix(got[0].Site, crashSite+",") {
			t.Errorf("%s: %+v, want the panic at %s", c.arg, got, crashSite)
		}
	}
}

var crashSite string

func crash() { crashSite = diag.Site(0); panic("boom at 10.0.0.9") }

// A failed scan and a database that can't be opened are counted, scrubbed,
// in outbox/diag.json for the updater to send.
func TestRunNotesFaults(t *testing.T) {
	dir := t.TempDir()
	must(t, os.Mkdir(filepath.Join(dir, "outbox"), 0770))
	noRoute := errors.New("dial 198.51.100.7: no route to host")
	run(dir, &fakeClient{startErr: map[spec.TestKind]error{spec.TestDownload: noRoute, spec.TestUpload: noRoute}}, piHost())
	h := piHost()
	h.now = h.now.AddDate(0, 1, 0)
	must(t, os.WriteFile(monthlyPath(dir, h.now), []byte("not a database"), 0600))
	if runPings(dir, h) == nil {
		t.Fatal("accepted a bad database")
	}
	got := diag.Read(filepath.Join(dir, "outbox", "diag.json"))
	codes := map[string]diag.Entry{}
	for _, e := range got {
		codes[e.Code] = e
	}
	scan, db := codes["net.no_route"], codes["db.corrupt"]
	if len(got) != 2 || scan.Subsystem != "scan" || !strings.HasPrefix(scan.Site, "main.go:") || strings.Contains(scan.Message, "198.51") {
		t.Errorf("scan fault %+v in %+v", scan, got)
	}
	if db.Subsystem != "store" || !strings.HasPrefix(db.Site, "health.go:") || strings.Contains(db.Message, dir) {
		t.Errorf("database fault %+v in %+v", db, got)
	}
}

// An update wake hands the upload the outbox and the upload address, after
// a check-in the page approved, and an upload that fails doesn't fail the
// wake.
func TestUpdateUploadsLast(t *testing.T) {
	stubWake(t)
	checkinURL = "https://fleet.example/api/checkin"
	var steps []string
	runUpdate = func(dir, health string, _ update.Repo, _ string) error {
		steps = append(steps, "update "+health)
		return nil
	}
	checkIn = func(dir, url, health, _ string, _ int) bool {
		steps = append(steps, "check-in "+url+" "+health)
		return true
	}
	uploadOutbox = func(dir, outbox, url string) error {
		steps = append(steps, "upload "+outbox+" "+url)
		return errors.New("unreachable")
	}
	uploadDiagnostics = func(dir, outboxDiag, url, v string) error {
		steps = append(steps, "diagnostics "+outboxDiag+" "+url+" "+v)
		return errors.New("unreachable")
	}
	if err := start([]string{"update"}); err != nil {
		t.Errorf("error %v, want none from a failed upload", err)
	}
	want := []string{
		"update " + healthPath,
		"check-in https://fleet.example/api/checkin " + healthPath,
		"upload " + outboxPath + " https://fleet.example/api/upload",
		"diagnostics " + filepath.Join(outboxPath, "diag.json") + " https://fleet.example/api/diagnostics " + version,
	}
	if !reflect.DeepEqual(steps, want) {
		t.Errorf("steps %q\nwant %q", steps, want)
	}
}

// A box the page has not approved, or that couldn't check in, sends none of
// its outbox: the wake ends after the check-in.
func TestUpdateUploadsOnlyWhenApproved(t *testing.T) {
	stubWake(t)
	checkinURL = "https://fleet.example/api/checkin"
	runUpdate = func(string, string, update.Repo, string) error { return nil }
	checkIn = func(string, string, string, string, int) bool { return false }
	uploadOutbox = func(string, string, string) error {
		t.Error("the outbox was sent by a box that is not approved")
		return nil
	}
	uploadDiagnostics = func(string, string, string, string) error {
		t.Error("diagnostics were sent by a box that is not approved")
		return nil
	}
	if err := start([]string{"update"}); err != nil {
		t.Errorf("error %v, want none", err)
	}
}
