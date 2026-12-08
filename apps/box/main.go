// Command big-apple-connect-box runs one M-Lab speed test (NDT7: a download,
// then an upload) and saves M-Lab's summary of it to the monthly database. Run as
// "big-apple-connect-box ping", it instead pings the router and the internet
// once each and saves what came back. "big-apple-connect-box update" asks,
// at most once a day, whether there is a newer release; with --check it
// only reports the latest one.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
	"github.com/malewis5/big-apple-connect-box/apps/box/diag"
	"github.com/malewis5/big-apple-connect-box/apps/box/update"
	_ "golang.org/x/crypto/x509roots/fallback" // TLS roots when no system pool is available
)

const (
	clientName  = "big-apple-connect-box" // reported to M-Lab, with version
	testTimeout = 55 * time.Second        // M-Lab's ndt7-client default

	// minDuration is M-Lab's own rule for a complete test: its published
	// data counts only tests that ran at least 9 seconds. A full download or
	// upload runs for about 10.
	minDuration = 9 * time.Second
)

// repo is the GitHub repository whose releases this program updates from.
// repoID and ownerID are GitHub's own numbers for it and for its owner,
// which stay the same whatever happens to the name. Release builds set
// all three, with -ldflags "-X main.repo=owner/name" and the like.
var (
	repo    = "malewis5/big-apple-connect-box"
	repoID  = "1455771623"
	ownerID = "29663600"
)

// checkinURL is where a box tells the fleet page that it is alive.
// Release builds set it with -ldflags "-X main.checkinURL=<address>". A
// build without it tells nobody. The outbox goes to /api/upload beside it.
var checkinURL string

// What the measuring account leaves for the update account: its health,
// and the stripped scans and pings it has to share.
const (
	healthPath = "/var/lib/big-apple-connect-box/health.json"
	outboxPath = "/var/lib/big-apple-connect-box/outbox"
)

// The two halves of an update wake: the updater, then the check-in. They
// are variables so that the tests can show the first has finished before
// anything of the second runs.
var (
	runUpdate         = update.Run
	checkIn           = update.CheckIn
	uploadOutbox      = update.UploadOutbox
	uploadDiagnostics = update.UploadDiagnostics
)

func main() {
	log.SetFlags(0)
	defer recordPanic(os.Args[1:])
	err := start(os.Args[1:])
	if errors.Is(err, update.ErrTryAgain) {
		// The version that ran this one's self-test reads the exit code:
		// this one says the trouble was not the program.
		log.Print(err)
		os.Exit(update.TryAgain)
	}
	if err != nil {
		log.Fatal(err)
	}
}

// start does what the arguments ask for: a scan when there are none, a
// round of pings for "ping", one wake of the updater and then a check-in
// for "update", in the folder it is run from, and a look at the latest
// release for "update --check". "selftest" is run by the updater, on a release
// it has just fetched. "version" prints the version and nothing more: the
// update unit runs it to see whether the program can start at all.
// Anything else is an error, so that a mistyped argument never runs a
// speed test.
func start(args []string) error {
	switch {
	case len(args) == 0:
		return run(".", mlab{ndt7.NewClient(clientName, version)}, system{})
	case len(args) == 1 && args[0] == "version":
		fmt.Println(version)
		return nil
	case len(args) == 1 && args[0] == "ping":
		return runPings(".", system{})
	case len(args) == 2 && args[0] == "update" && args[1] == "--check":
		return checkUpdate()
	case len(args) == 1 && args[0] == "update":
		// The updater runs first, to its end. A release tests only its
		// updater before a box switches to it, so nothing of the check-in
		// may come before: one that crashed or hung there would make that
		// release the last the box ever took. The fleet page is told
		// afterwards, of the result just saved, whether the update worked
		// or not. An uptime that can't be read is 0. The outbox goes last,
		// and only when the page answered that it knows this box: one still
		// waiting to be approved sends none of it. What goes wrong with it
		// is only logged.
		err := runUpdate(".", healthPath, update.Repo{Name: repo, ID: repoID, OwnerID: ownerID}, version)
		up, _ := uptime(system{})
		if checkIn(".", checkinURL, healthPath, version, int(up)) {
			if err := uploadOutbox(".", outboxPath, uploadURL(checkinURL)); err != nil {
				log.Printf("upload failed: %v", err)
			}
			if err := uploadDiagnostics(".", filepath.Join(outboxPath, "diag.json"), diagnosticsURL(checkinURL), version); err != nil {
				log.Printf("diagnostics upload failed: %v", err)
			}
		}
		return err
	case len(args) == 1 && args[0] == "selftest":
		return selfTest()
	}
	return errors.New("usage: big-apple-connect-box [ping | version | update [--check]]\n" +
		"update works on the folder it is run from: run it in the update folder")
}

// uploadURL is where the outbox goes: /api/upload beside the check-in
// address. A check-in address of another shape gets no uploads.
func uploadURL(checkinURL string) string { return sibling(checkinURL, "upload") }

// diagnosticsURL is where diagnostics go: /api/diagnostics beside it.
func diagnosticsURL(checkinURL string) string { return sibling(checkinURL, "diagnostics") }

func sibling(checkinURL, name string) string {
	if base, ok := strings.CutSuffix(checkinURL, "/api/checkin"); ok {
		return base + "/api/" + name
	}
	return ""
}

// recordPanic counts a crash as runtime.panic in the diagnostics of the
// account that ran: the updater's diag.json, or the measuring account's in
// its outbox. Then the panic goes on, so the program still exits non-zero
// with the stack.
func recordPanic(args []string) {
	r := recover()
	if r == nil {
		return
	}
	path := filepath.Join("outbox", "diag.json")
	if len(args) > 0 && (args[0] == "update" || args[0] == "selftest") {
		path = "diag.json"
	}
	e := diag.Entry{Code: "runtime.panic", Subsystem: "runtime", Message: fmt.Sprint(r), Site: diag.PanicFrames(1)}
	if err := diag.Record(path, time.Now(), e); err != nil {
		log.Printf("diagnostics: %v", err)
	}
	panic(r)
}

// selfTest is what a release must pass on a box before the box switches to
// it. The version it would replace runs it, in the update folder. In a
// scratch folder there it makes the database from nothing and saves a
// round of pings to it, then shows that this program could update the box
// in its turn. The updater clears the scratch folder if the test is cut
// off. /tmp is not used: the box's units may not write there.
func selfTest() error {
	if err := os.MkdirAll("versions", 0o755); err != nil {
		return err
	}
	scratch, err := os.MkdirTemp("versions", "tmp-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	// The scratch box verifies with the Sigstore keys this box has saved,
	// in tuf beside versions, so the test doesn't need Sigstore's key
	// server when good keys are already here.
	if err := os.MkdirAll("tuf", 0o755); err != nil {
		return err
	}
	if err := os.Symlink(filepath.Join("..", "..", "tuf"), filepath.Join(scratch, "tuf")); err != nil {
		return err
	}
	// The month's database is made from nothing and takes a round of pings,
	// the write every minute of the box's life depends on.
	db, err := openDB(monthlyPath(scratch, time.Now()))
	if err != nil {
		return err
	}
	err = saveRound(db, []Ping{{At: time.Now(), Version: version, Target: "selftest"}}, nil)
	if closeErr := db.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return update.SelfTest(scratch, update.Repo{Name: repo, ID: repoID, OwnerID: ownerID}, version)
}

// checkUpdate prints the latest release and whether this program would
// update to it. It changes nothing.
func checkUpdate() error {
	tag, newer, err := update.Check(repo, version)
	if err != nil {
		return err
	}
	if newer {
		fmt.Printf("latest release %s is newer than this build (%s)\n", tag, version)
	} else {
		fmt.Printf("latest release %s is not an update for this build (%s)\n", tag, version)
	}
	return nil
}

// Don't spend household bandwidth on a speed test if we can't save it.
func run(dir string, client tester, h host) error {
	_, syncErr := h.ReadFile(synchronizedPath)
	started := h.Now()
	path, err := checkDatabase(dir, started, syncErr == nil)
	if err != nil {
		return err
	}
	link := readLink(h)
	scan, testErr := runTest(client, started, h.Now)
	noteFault(dir, scan.CompletedAt, "scan", testErr)
	scan.Link = link
	report(scan)
	var id int64
	err = record(dir, path, scan.CompletedAt, syncErr == nil, scanBatch(scan), func(db *sql.DB) error {
		var err error
		id, err = save(db, scan)
		return err
	})
	if err != nil {
		return errors.Join(testErr, err)
	}
	fmt.Printf("scan %d saved to %s\n", id, path)
	if testErr != nil {
		return fmt.Errorf("scan %d failed: %w", id, testErr)
	}
	return nil
}

// A tester runs the two halves of a test and holds what they measured. It is
// the part of M-Lab's client that a scan uses, so the tests can stand in for
// it.
type tester interface {
	StartDownload(context.Context) (<-chan spec.Measurement, error)
	StartUpload(context.Context) (<-chan spec.Measurement, error)
	Results() map[spec.TestKind]*ndt7.LatestMeasurements
	ServerFQDN() string
}

// mlab is M-Lab's client as a tester. The client keeps the server's name in
// a field, so mlab adds the one method it lacks.
type mlab struct{ *ndt7.Client }

func (m mlab) ServerFQDN() string { return m.FQDN }

// runTest runs the download and then the upload, as M-Lab's ndt7-client
// does. The scan passed when the error is nil.
func runTest(client tester, started time.Time, now func() time.Time) (Scan, error) {
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()

	scan := Scan{StartedAt: started, Version: version}
	var errs []error
	for _, t := range []struct {
		kind  spec.TestKind
		start func(context.Context) (<-chan spec.Measurement, error)
	}{
		{spec.TestDownload, client.StartDownload},
		{spec.TestUpload, client.StartUpload},
	} {
		measurements, err := t.start(ctx)
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", t.kind, err))
			continue
		}
		for range measurements { // the client keeps the latest; wait for the end
		}
		// The client doesn't report a test that broke off partway, so check
		// how long it ran.
		if d := duration(t.kind, client.Results()[t.kind]); d < minDuration {
			errs = append(errs, fmt.Errorf("%s: stopped after %s; a complete test runs at least %s",
				t.kind, d.Round(100*time.Millisecond), minDuration))
		}
	}
	scan.CompletedAt = now()

	scan.Summary = makeSummary(client.ServerFQDN(), client.Results())
	err := errors.Join(errs...)
	scan.Passed = err == nil
	if err != nil {
		scan.Error = err.Error()
	}
	return scan, err
}

// duration returns how long a test ran, read from the counter M-Lab's
// summary divides by for that test's throughput.
func duration(kind spec.TestKind, r *ndt7.LatestMeasurements) time.Duration {
	if r == nil {
		return 0
	}
	var microseconds int64
	if kind == spec.TestDownload {
		if a := r.Client.AppInfo; a != nil {
			microseconds = a.ElapsedTime
		}
	} else if t := r.Server.TCPInfo; t != nil {
		microseconds = t.ElapsedTime
	}
	return time.Duration(microseconds) * time.Microsecond
}

// report prints a scan's results.
func report(scan Scan) {
	result := "failed"
	if scan.Passed {
		result = "passed"
	}
	fmt.Printf("%s in %s\n", result, scan.CompletedAt.Sub(scan.StartedAt).Round(time.Second))
	fmt.Printf("  Server:   %s (%s)\n", str(scan.ServerFQDN), str(scan.ServerIP))
	fmt.Printf("  Link:     %s (%s, %s Mbit/s)\n", str(scan.Interface), str(scan.Type), intStr(scan.SpeedMbps))
	fmt.Printf("  Download: %s Mbit/s, latency %s ms, retransmission %s %%\n",
		num(scan.DownloadThroughput), num(scan.DownloadLatency), num(scan.DownloadRetransmission))
	fmt.Printf("  Upload:   %s Mbit/s, latency %s ms\n",
		num(scan.UploadThroughput), num(scan.UploadLatency))
}

func intStr(v *int) string {
	if v == nil {
		return "-"
	}
	return fmt.Sprintf("%d", *v)
}

func str(v *string) string {
	if v == nil {
		return "-"
	}
	return *v
}

func num(v *float64) string {
	if v == nil {
		return "-"
	}
	return fmt.Sprintf("%.1f", *v)
}
