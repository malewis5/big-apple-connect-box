// Command big-apple-connect-box runs one M-Lab speed test (NDT7: a download,
// then an upload) and saves M-Lab's summary of it to the monthly database. Run as
// "big-apple-connect-box ping", it instead pings the router and the internet
// once each, runs DNS lookups, and saves what came back. "big-apple-connect-box
// upload" uploads new PII-stripped measurements when upload.json is present.
// "big-apple-connect-box version" prints the build version.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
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

func main() {
	log.SetFlags(0)
	if err := start(os.Args[1:]); err != nil {
		log.Fatal(err)
	}
}

// start does what the arguments ask for: a scan when there are none, a round
// of pings and DNS lookups for "ping", a batch upload for "upload", and the
// build version for "version". Anything else is an error, so that a mistyped
// argument never runs a speed test.
func start(args []string) error {
	switch {
	case len(args) == 0:
		return run(".", mlab{ndt7.NewClient(clientName, version)}, system{})
	case len(args) == 1 && args[0] == "version":
		fmt.Println(version)
		return nil
	case len(args) == 1 && args[0] == "ping":
		return runPings(".", system{})
	case len(args) == 1 && args[0] == "upload":
		return runUpload(".", nil)
	}
	return errors.New("usage: big-apple-connect-box [ping | upload | version]")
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
	scan.Link = link
	report(scan)
	var id int64
	err = record(dir, path, scan.CompletedAt, syncErr == nil, func(db *sql.DB) error {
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
