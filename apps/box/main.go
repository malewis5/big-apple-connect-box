// Command big-apple-connect-box runs one M-Lab speed test (NDT7: a download,
// then an upload) and saves M-Lab's summary of it to scans.db. Subcommands run
// a round of pings and DNS lookups ("ping"), print the program version
// ("version"), or verify that scans.db can be opened, migrated, and read
// ("self-check"). Passing "--save-ok" exits 0 when a speed test fails but is
// saved to scans.db.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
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

func main() {
	log.SetFlags(0)
	if err := start(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

var (
	newTester   = func() tester { return mlab{ndt7.NewClient(clientName, version)} }
	defaultHost = host(system{})
)

// start does what the arguments ask for: a scan when there are none (or with
// "--save-ok"), a round of pings for "ping", printing the build version for
// "version", and verifying scans.db for "self-check". Anything else is an
// error, so that a mistyped argument never runs a speed test.
func start(args []string) error {
	switch {
	case len(args) == 0:
		return run(databasePath, newTester(), defaultHost, false)
	case len(args) == 1 && args[0] == "--save-ok":
		return run(databasePath, newTester(), defaultHost, true)
	case len(args) == 1 && args[0] == "ping":
		return runPings(databasePath, defaultHost)
	case len(args) == 1 && args[0] == "version":
		fmt.Println(version)
		return nil
	case len(args) == 1 && args[0] == "self-check":
		return selfCheck(databasePath)
	}
	return errors.New("usage: big-apple-connect-box [--save-ok | ping | version | self-check]")
}

// run runs one scan with client and saves it to the database at path. If an
// OTA update download or uncommitted trial boot is active, it skips the scan
// cleanly and returns nil. A scan that failed is saved too; unless saveOK is
// set, the scan's failure is then returned as an error.
func run(path string, client tester, h host, saveOK bool) error {
	if updateInProgress(h, updateFlagDir, h.Now()) {
		fmt.Println("update in progress; skipping speed test")
		return nil
	}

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
		if saveOK {
			log.Printf("scan %d failed: %v", id, testErr)
			return nil
		}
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
