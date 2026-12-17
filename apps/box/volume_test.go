package main

import (
	"os"
	"strings"
	"testing"
	"time"
)

// BOX_VOLUME=1 go test -run '^TestMonthlyVolume$' -count=1 -v -timeout=15m .
// Use one open connection per synthetic month so WAL recycling and automatic
// checkpoints are exercised. No live collectors, external data or VACUUM.
func TestMonthlyVolume(t *testing.T) {
	if os.Getenv("BOX_VOLUME") != "1" {
		t.Skip("set BOX_VOLUME=1 to write two synthetic 31-day shards")
	}
	for _, name := range []string{"normal", "failure"} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			simulateMonth(t, name == "failure")
		})
	}
}

func simulateMonth(t *testing.T, failure bool) {
	started := time.Now()
	epoch := time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)
	path := monthlyPath(t.TempDir(), epoch)
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	const minutes = 31 * 24 * 60
	const scanInterval = 6 * 60 // deployed timer's mean; one scan per six hours

	for minute := range minutes {
		// Normal service with a ten-minute upstream timeout daily. The
		// stress month instead fills every error detail to its byte cap.
		outage := minute%(24*60) < 10
		r := volumeRound(epoch, minute, outage, failure)
		if err := saveRound(db, r); err != nil {
			t.Fatalf("minute %d: %v", minute, err)
		}
		if minute%scanInterval == scanInterval/2 {
			if _, err := save(db, volumeScan(r, failure)); err != nil {
				t.Fatalf("scan at minute %d: %v", minute, err)
			}
		}
	}
	const scans = minutes / scanInterval
	samples := scans * 400
	latency := scans * 90
	if failure {
		samples = 0
		latency = scans * 30
	}
	counts := map[string]int{
		"rounds": minutes, "pings": minutes * 3 * probesPerTarget,
		"dns_lookups":   minutes * 2,
		"https_checks":  minutes * 2,
		"network_state": minutes + scans, "device_health": minutes,
		"scans": scans, "scan_phases": scans * 2,
		"scan_samples": samples, "latency_probes": latency,
	}
	for table, want := range counts {
		var got int
		if err := db.QueryRow("SELECT count(*) FROM " + table).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("%s: got %d rows, want %d", table, got, want)
		}
	}
	// A full checkpoint copies the last frames to the main file without
	// truncating the WAL. Measure the sidecars before the last close.
	var busy, frames, copied int
	if err := db.QueryRow("PRAGMA wal_checkpoint(FULL)").Scan(&busy, &frames, &copied); err != nil {
		t.Fatal(err)
	}
	if busy != 0 || frames < 0 || copied != frames {
		t.Fatalf("incomplete checkpoint: busy=%d frames=%d copied=%d", busy, frames, copied)
	}
	size := func(suffix string) int64 {
		info, err := os.Stat(path + suffix)
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}
	wal, shm := size("-wal"), size("-shm")
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	main := size("")
	total := main + wal + shm
	const target, limit = 256 << 20, 512 << 20
	t.Logf("%d rounds, %d scans, %d samples, %d latency probes; elapsed=%s", minutes, scans, samples, latency, time.Since(started))
	t.Logf("db=%d wal=%d shm=%d total=%d bytes (%.2f MiB)", main, wal, shm, total, float64(total)/(1<<20))
	t.Logf("target headroom=%d bytes, file limit headroom=%d bytes", target-total, limit-max(main, wal, shm))
	if max(main, wal, shm) >= limit {
		t.Error("reached systemd LimitFSIZE=512M")
	}
	if total >= target {
		t.Error("reached monthly 256 MiB storage target including WAL and SHM")
	}
}

func volumeRound(epoch time.Time, minute int, outage, failure bool) Round {
	elapsed := time.Duration(minute) * time.Minute
	n := &NetworkState{
		OffsetUS: 1024, InterfaceStatus: ReadOK, Interface: new("eth0"),
		LinkStatus: ReadOK, Carrier: new(true), OperState: new("up"),
		SpeedMbps: new(1000), Duplex: new("full"), CarrierChanges: new(int64(4)), MTU: new(1500),
		CountersStatus: ReadOK, RxErrors: new(int64(0)), TxErrors: new(int64(0)),
		RxDropped: new(int64(100)), TxDropped: new(int64(0)), RxCRCErrors: new(int64(0)),
		RxBytes: new(10_000_000_000 + int64(minute)*500000), TxBytes: new(3_000_000_000 + int64(minute)*100000),
		RxPackets: new(int64(10000000 + minute*500)), TxPackets: new(int64(3000000 + minute*100)),
		AddressStatus: ReadOK, IPv4: new("192.168.100.123"), PrefixLen: new(24),
		RouteStatus: ReadOK, RouteInterface: new("eth0"), RouteOnWired: new(true),
		HasGateway: new(true), Gateway: new("192.168.100.1"),
	}
	r := Round{
		RoundStamp: RoundStamp{
			At: epoch.Add(elapsed), ClockSynchronized: true,
			BootID:   "00000000-0000-4000-8000-000000000001",
			UptimeUS: (elapsed + time.Hour).Microseconds(), Version: "0123456789ab",
		},
		DurationUS: 2020000, ProbeCount: probesPerTarget,
		ProbeIntervalUS: probeInterval.Microseconds(), ProbeTimeoutUS: probeTimeout.Microseconds(), Network: n,
		Device: &DeviceHealth{
			OffsetUS: 2500, TempStatus: ReadOK, CPUTempMilliC: new(48000),
			LoadStatus: ReadOK, Load1: new(0.12),
			MemoryStatus: ReadOK, MemAvailableKB: new(int64(3500000)),
			PowerStatus: ReadOK, PowerSource: "hwmon_in0_lcrit_alarm", PowerValue: new(int64(0)),
		},
	}
	for i := range probesPerTarget {
		for _, role := range []TargetRole{TargetRouter, TargetCloudflare, TargetGoogle} {
			p := Probe{
				Role: role, Target: string(role), Sequence: i + 1,
				OffsetUS: 3500 + int64(i)*r.ProbeIntervalUS, Outcome: ProbeReply, RTTUS: new(int64(15230)),
			}
			if role == TargetRouter {
				p.Target = *n.Gateway
				p.RTTUS = new(int64(820))
			}
			if failure {
				p.Outcome, p.Error, p.Detail, p.RTTUS = ProbeSendError, ProbeErrNetworkUnreachable, strings.Repeat("x", maxDetailBytes), nil
			} else if outage && role != TargetRouter {
				p.Outcome, p.RTTUS = ProbeTimeout, nil
			}
			r.Probes = append(r.Probes, p)
		}
	}
	offset := int64(3500)
	for _, name := range []string{"cloudflare.com", "google.com"} {
		l := Lookup{
			Name: name, Nameservers: *n.Gateway, OffsetUS: offset,
			DurationUS: 9200, Outcome: LookupResolved, AddressCount: new(4),
		}
		if outage || failure {
			l.DurationUS, l.Outcome, l.AddressCount, l.Detail = 2000000, LookupTimeout, nil, "lookup "+name+": i/o timeout"
			r.DurationUS = 4010000
		}
		if failure {
			l.Detail = strings.Repeat("x", maxDetailBytes)
		}
		r.Lookups = append(r.Lookups, l)
		offset += l.DurationUS
	}
	for _, target := range httpsTargets {
		c := HTTPSCheck{
			Target: target.name, OffsetUS: 3500, DurationUS: 51000,
			DNSUS: new(int64(4000)), TCPUS: new(int64(12100)), TLSUS: new(int64(21300)),
			TTFBUS: new(int64(50999)), Status: new(204),
		}
		if failure || outage {
			c = HTTPSCheck{Target: target.name, OffsetUS: 3500, DurationUS: 4000000, FailureStage: new("dns"), TimedOut: true}
		}
		r.HTTPS = append(r.HTTPS, c)
	}
	return r
}

func volumeScan(r Round, failure bool) Scan {
	s := Scan{
		StartedAt: r.At, Version: r.Version, Passed: !failure,
		Link: Link{Interface: r.Network.Interface, Type: new("ethernet"),
			SpeedMbps: r.Network.SpeedMbps},
		ScanEvidence: ScanEvidence{BootID: r.BootID,
			LatencyIntervalUS: new(int64(1_000_000)), LatencyTimeoutUS: new(probeTimeout.Microseconds()),
			LatencyBeforeUS: new(int64(5_000_000)), LatencyAfterUS: new(int64(5_000_000)),
			UptimeUS: r.UptimeUS, ClockSynchronized: true, Network: r.Network, DurationUS: 30000000,
		},
	}
	if failure {
		s.Error = strings.Repeat("x", maxDetailBytes)
		s.DurationUS = 10000000
	} else {
		s.Summary = Summary{
			ServerFQDN: new("ndt.example.org"), ServerIP: new("192.0.2.1"), ClientIP: new("192.0.2.2"),
			DownloadUUID:       new("00000000-0000-4000-8000-000000000002"),
			UploadUUID:         new("00000000-0000-4000-8000-000000000003"),
			DownloadThroughput: new(100.1), UploadThroughput: new(20.1),
			DownloadLatency: new(12.1), UploadLatency: new(12.3), DownloadRetransmission: new(0.02),
		}
	}
	s.CompletedAt = s.StartedAt.Add(time.Duration(s.DurationUS) * time.Microsecond)
	for i, dir := range []Direction{DirectionDownload, DirectionUpload} {
		if failure {
			s.Phases = append(s.Phases, ScanPhase{
				Direction: dir, StartOffsetUS: 5000000, SetupEndOffsetUS: new(int64(5000000)), Outcome: PhaseStartError, Detail: s.Error,
			})
			continue
		}
		start := int64(5000000 + i*10000000)
		bytes := int64(125125000)
		if dir == DirectionUpload {
			bytes = 25125000
		}
		s.Phases = append(s.Phases, ScanPhase{
			Direction: dir, StartOffsetUS: start, SetupEndOffsetUS: new(start),
			EndOffsetUS: new(start + 10000000), ElapsedUS: new(int64(10000000)),
			Bytes: &bytes, Outcome: PhaseComplete, SampleCount: 200,
		})
		// Ten reports per second per side, with numeric TCP counters on both.
		for j := range 200 {
			elapsed := int64(j/2+1) * 100000
			b := bytes * elapsed / 10000000
			source := SourceClient
			if j%2 == 1 {
				source = SourceServer
			}
			s.Samples = append(s.Samples, ScanSample{
				Direction: dir, Source: source, Sequence: j + 1,
				OffsetUS: start + elapsed, ElapsedUS: &elapsed, NumBytes: &b,
				RTTUS: new(int64(24000)), MinRTTUS: new(int64(12100)), RTTVarUS: new(int64(4800)),
				BytesSent: &b, BytesReceived: &b, BytesAcked: &b, BytesRetrans: new(b / 5000),
			})
		}
	}
	for second := range int(s.DurationUS / 1000000) {
		phase := LatencyAfter
		switch {
		case second < 5:
			phase = LatencyBefore
		case !failure && second < 15:
			phase = LatencyDownload
		case !failure && second < 25:
			phase = LatencyUpload
		}
		for _, p := range r.Probes[:3] {
			p.Sequence = second + 1
			p.OffsetUS = int64(second) * 1000000
			s.Latency = append(s.Latency, LatencyProbe{
				Phase: phase, Probe: p})
		}
	}
	return s
}
