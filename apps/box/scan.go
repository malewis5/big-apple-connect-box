package main

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Don't spend household bandwidth on a speed test if we can't save it.
func run(dir string, client tester, h host) error {
	return runScan(dir, client, h, time.Sleep)
}

func runScan(dir string, client tester, h host, wait func(time.Duration)) error {
	stamp, err := readStamp(h)
	if err != nil {
		return err
	}
	path, err := checkDatabase(dir, stamp.At, stamp.ClockSynchronized)
	if err != nil {
		return err
	}
	network := readNetworkState(h, stamp.At)
	scan, testErr := runLoadedTest(client, h, stamp, network, wait)
	scan.Link = scanLink(network)
	report(scan)
	var id int64
	err = record(dir, path, scan.CompletedAt, stamp.ClockSynchronized, func(db *sql.DB) error {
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
