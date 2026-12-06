// Command big-apple-connect-box runs one M-Lab speed test (NDT7: a download,
// then an upload) and saves M-Lab's summary of it to scans.db. Run as
// "big-apple-connect-box ping", it instead pings the router and the internet
// once each and saves what came back. Run as "big-apple-connect-box update",
// it replaces itself with the latest release when there is a newer one.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
	"github.com/malewis5/big-apple-connect-box/apps/box/update"
)

const (
	databasePath = "scans.db"
	clientName   = "big-apple-connect-box" // reported to M-Lab, with version
	testTimeout  = 55 * time.Second        // M-Lab's ndt7-client default

	// minDuration is M-Lab's own rule for a complete test: its published
	// data counts only tests that ran at least 9 seconds. A full download or
	// upload runs for about 10.
	minDuration = 9 * time.Second
)

// repo is the GitHub repository whose releases this program updates from.
// Release builds set it with -ldflags "-X main.repo=owner/name".
var repo = "malewis5/big-apple-connect-box"

// checkinURL is where the box tells the fleet page that it is alive.
// Release builds set it with -ldflags "-X main.checkinURL=<address>". A
// build without it tells nobody.
var checkinURL string

func main() {
	log.SetFlags(0)
	if err := start(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

// start does what the arguments ask for: a scan when there are none, a
// round of pings for "ping", and one wake of the updater for "update". The
// updater keeps its files in the working directory. "update --check" only
// reports the latest release, and "update --rollback" goes back to the
// version before this one. "selftest" is run by the updater, on a release
// it has just fetched. Anything else is an error, so that a mistyped
// argument never runs a speed test.
func start(args []string) error {
	switch {
	case len(args) == 0:
		return run(databasePath, mlab{ndt7.NewClient(clientName, version)}, system{})
	case len(args) == 1 && args[0] == "ping":
		return runPings(databasePath, system{})
	case len(args) == 1 && args[0] == "update":
		return update.Run(".", repo, version, checkinURL, uptimeSeconds(system{}))
	case len(args) == 2 && args[0] == "update" && args[1] == "--check":
		return checkUpdate()
	case len(args) == 2 && args[0] == "update" && args[1] == "--rollback":
		return update.Rollback(".")
	case len(args) == 3 && args[0] == "selftest" && args[1] == "--attestation":
		return selfTest(args[2])
	}
	return errors.New("usage: big-apple-connect-box [ping | update [--check | --rollback]]")
}

// uptimeSeconds returns how long the box has been up, in whole seconds, or
// 0 when the kernel's count can't be read.
func uptimeSeconds(h host) int {
	text, _ := h.ReadFile(uptimePath)
	seconds, _, _ := strings.Cut(strings.TrimSpace(text), " ")
	uptime, _ := strconv.ParseFloat(seconds, 64)
	return int(uptime)
}

// selfTest is what a release must pass on a box before the box switches to
// it. The release it would replace runs it, in the update folder, and
// reads the version from the first line it prints. The test creates the
// database from nothing in a scratch folder, which the updater clears if
// the test is cut off, then checks that this program could update the box
// in its turn. /tmp is not used: the box's units may not write there.
func selfTest(attestation string) error {
	fmt.Println(version)
	scratch, err := os.MkdirTemp("versions", "tmp-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	db, err := openDB(filepath.Join(scratch, databasePath))
	if err != nil {
		return err
	}
	if err := db.Close(); err != nil {
		return err
	}
	return update.VerifySelf(".", repo, attestation)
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

// run runs one scan with client and saves it to the database at path. A scan
// that failed is saved too, and then returned as an error.
func run(path string, client tester, h host) error {
	db, err := openDB(path)
	if err != nil {
		return err
	}
	defer db.Close()

	link := readLink(h)
	scan, testErr := runTest(client)
	scan.Link = link
	report(scan)
	id, err := save(db, scan)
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
func runTest(client tester) (Scan, error) {
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()

	scan := Scan{StartedAt: time.Now(), Version: version}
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
	scan.CompletedAt = time.Now()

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
