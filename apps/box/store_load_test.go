package main

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// est is a zone outside UTC: a time in it is stored as UTC.
var est = time.FixedZone("EST", -5*60*60)

// fullNetwork is a network reading with a different value in every field,
// so a column saved under the wrong name shows up.
func fullNetwork() *NetworkState {
	return &NetworkState{
		OffsetUS:        11,
		InterfaceStatus: ReadOK, Interface: text("eth0"),
		LinkStatus: ReadAbsent, Carrier: new(true), OperState: text("up"), SpeedMbps: new(1000), Duplex: text("full"),
		CarrierChanges: new(int64(12)), MTU: new(1500),
		CountersStatus: ReadUnavailable, RxErrors: new(int64(13)), TxErrors: new(int64(14)), RxDropped: new(int64(15)),
		TxDropped: new(int64(16)), RxCRCErrors: new(int64(17)),
		RxBytes: new(int64(18)), TxBytes: new(int64(19)), RxPackets: new(int64(20)), TxPackets: new(int64(21)),
		AddressStatus: ReadError, IPv4: text("192.168.0.105"), PrefixLen: new(24),
		RouteStatus: ReadAmbiguous, RouteInterface: text("wlan0"), RouteOnWired: new(false), HasGateway: new(true), Gateway: text("192.168.0.1"),
	}
}

// fullRound is a round holding every kind of outcome, with a different
// value in every field.
func fullRound() Round {
	return Round{
		RoundStamp: RoundStamp{
			At:                time.Date(2026, 11, 20, 10, 41, 0, 12_000_000, est),
			ClockSynchronized: true,
			BootID:            "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578",
			UptimeUS:          57_630_620_000,
			Version:           "cc63008199f7",
		},
		DurationUS:      6_014_450,
		ProbeCount:      5,
		ProbeIntervalUS: 500_000,
		ProbeTimeoutUS:  2_000_000,
		Probes: []Probe{
			{Role: TargetRouter, Target: "192.168.0.1", Sequence: 1, OffsetUS: 101, Outcome: ProbeReply, RTTUS: new(int64(283))},
			{Role: TargetRouter, Target: "192.168.0.1", Sequence: 2, OffsetUS: 500_102, Outcome: ProbeTimeout},
			{Role: TargetCloudflare, Target: "1.1.1.1", Sequence: 1, OffsetUS: 103, Outcome: ProbeSendError, Error: ProbeErrNetworkUnreachable, Detail: "sendto: network is unreachable"},
			{Role: TargetCloudflare, Target: "1.1.1.1", Sequence: 2, OffsetUS: 500_104, Outcome: ProbeSendError, Error: ProbeErrHostUnreachable, Detail: "sendto: no route to host"},
			{Role: TargetGoogle, Target: "8.8.8.8", Sequence: 1, OffsetUS: 105, Outcome: ProbeSocketError, Error: ProbeErrPermission, Detail: "socket: permission denied"},
			{Role: TargetGoogle, Target: "8.8.8.8", Sequence: 2, OffsetUS: 500_106, Outcome: ProbeUnknown, Error: ProbeErrOther},
		},
		Lookups: []Lookup{
			{Name: "cloudflare.com", OffsetUS: 4_000_001, DurationUS: 14_200, Outcome: LookupResolved, AddressCount: new(4), Nameservers: "192.168.0.1,1.1.1.1"},
			{Name: "google.com", OffsetUS: 4_014_300, DurationUS: 2_000_150, Outcome: LookupTimeout, Nameservers: "192.168.0.1", Detail: "lookup google.com.: i/o timeout"},
		},
		HTTPS: []HTTPSCheck{
			{Target: "cloudflare", OffsetUS: 210, DurationUS: 25000, DNSUS: new(int64(0)), TCPUS: new(int64(4300)), TLSUS: new(int64(10999)), TTFBUS: new(int64(24900)), Status: new(204)},
			{Target: "google", OffsetUS: 220, DurationUS: 4000000, DNSUS: new(int64(3100)), TCPUS: new(int64(5300)), FailureStage: new("tls"), TimedOut: true},
		},
		Network: fullNetwork(),
		Device: &DeviceHealth{
			OffsetUS:   31,
			TempStatus: ReadOK, CPUTempMilliC: new(48_250),
			LoadStatus: ReadAbsent, Load1: new(0.37),
			MemoryStatus: ReadUnavailable, MemAvailableKB: new(int64(7_654_321)),
			PowerStatus: ReadError, PowerSource: "hwmon_in0_lcrit_alarm", PowerValue: new(int64(1)),
		},
	}
}

// fullScan is a scan that passed, with both phases, samples from each side,
// a ping in every latency phase and a network reading.
func fullScan() Scan {
	started := time.Date(2026, 11, 19, 10, 4, 5, 123_000_000, est)
	network := fullNetwork()
	network.OffsetUS = 41
	return Scan{
		StartedAt:   started,
		CompletedAt: started.Add(31 * time.Second),
		Version:     "5d607fc5af54",
		Passed:      true,
		Summary: Summary{
			ServerFQDN:             text("ndt-mlab1-lga05.mlab-oti.measurement-lab.org"),
			ServerIP:               text("198.51.100.7"),
			ClientIP:               text("203.0.113.5"),
			DownloadUUID:           text("dl-uuid"),
			DownloadThroughput:     new(93.5),
			DownloadLatency:        new(12.5),
			DownloadRetransmission: new(0.25),
			UploadUUID:             text("ul-uuid"),
			UploadThroughput:       new(21.25),
			UploadLatency:          new(15.75),
		},
		Link: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: new(1000)},
		ScanEvidence: ScanEvidence{
			ClockSynchronized: true,
			BootID:            "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578",
			UptimeUS:          3_600_250_000,
			DurationUS:        31_000_456,
			LatencyIntervalUS: new(int64(1_000_000)), LatencyTimeoutUS: new(int64(2_000_000)),
			LatencyBeforeUS: new(int64(5_000_000)), LatencyAfterUS: new(int64(6_000_000)),
			Phases: []ScanPhase{
				{Direction: DirectionDownload, Outcome: PhaseComplete, StartOffsetUS: 5_000_001, SetupEndOffsetUS: new(int64(5_100_000)),
					EndOffsetUS: new(int64(15_100_002)),
					ElapsedUS:   new(int64(10_000_003)), Bytes: new(int64(116_875_004)), SampleCount: 2, Truncated: true},
				{Direction: DirectionUpload, Outcome: PhaseShort, StartOffsetUS: 15_600_005, SetupEndOffsetUS: new(int64(15_700_000)),
					EndOffsetUS: new(int64(19_700_006)),
					ElapsedUS:   new(int64(4_000_007)), Bytes: new(int64(10_625_008)), SampleCount: 1, Detail: "upload: stopped after 4s"},
			},
			Samples: []ScanSample{
				// What the client's own counter carries, and nothing of TCP.
				{Direction: DirectionDownload, Source: SourceClient, Sequence: 1, OffsetUS: 5_250_001, ElapsedUS: new(int64(250_002)), NumBytes: new(int64(2_900_003))},
				{Direction: DirectionDownload, Source: SourceServer, Sequence: 2, OffsetUS: 5_260_004, ElapsedUS: new(int64(255_005)),
					RTTUS: new(int64(13_006)), MinRTTUS: new(int64(12_507)), RTTVarUS: new(int64(908)),
					BytesSent: new(int64(3_000_009)), BytesReceived: new(int64(1_010)), BytesAcked: new(int64(2_950_011)), BytesRetrans: new(int64(7_012))},
				// A measurement that carried no numbers at all is still a row.
				{Direction: DirectionUpload, Source: SourceServer, Sequence: 1, OffsetUS: 15_850_013},
			},
			Latency: []LatencyProbe{
				{Phase: LatencyBefore, Probe: Probe{Role: TargetRouter, Target: "192.168.0.1", Sequence: 1, OffsetUS: 1_000_001, Outcome: ProbeReply, RTTUS: new(int64(301))}},
				{Phase: LatencyDownload, Probe: Probe{Role: TargetRouter, Target: "192.168.0.1", Sequence: 2, OffsetUS: 6_000_002, Outcome: ProbeReply, RTTUS: new(int64(48_302))}},
				{Phase: LatencyBetween, Probe: Probe{Role: TargetCloudflare, Target: "1.1.1.1", Sequence: 1, OffsetUS: 15_300_003, Outcome: ProbeTimeout}},
				{Phase: LatencyUpload, Probe: Probe{Role: TargetCloudflare, Target: "1.1.1.1", Sequence: 2, OffsetUS: 16_300_004, Outcome: ProbeSendError, Error: ProbeErrNetworkUnreachable, Detail: "sendto: network is unreachable"}},
				{Phase: LatencyAfter, Probe: Probe{Role: TargetGoogle, Target: "8.8.8.8", Sequence: 1, OffsetUS: 25_000_005, Outcome: ProbeReply, RTTUS: new(int64(9_306))}},
			},
			Network: network,
		},
	}
}

// failedScan is a scan whose download could not start, so its upload was
// never tried: both are still said.
func failedScan() Scan {
	started := time.Date(2026, 11, 19, 21, 4, 5, 0, time.UTC)
	return Scan{
		StartedAt:   started,
		CompletedAt: started.Add(5 * time.Second),
		Version:     "5d607fc5af54+dirty",
		Error:       "download: no route to host\nupload: no route to host",
		ScanEvidence: ScanEvidence{
			BootID:     "7c1e1234-5462-4e9b-bc1b-974a977e51de",
			UptimeUS:   48_250_000,
			DurationUS: 5_000_100,
			Phases: []ScanPhase{
				{Direction: DirectionDownload, Outcome: PhaseStartError, StartOffsetUS: 5_000_010, SetupEndOffsetUS: new(int64(5_000_019)), Detail: "download: no route to host"},
				{Direction: DirectionUpload, Outcome: PhaseNotStarted, StartOffsetUS: 5_000_020},
			},
			Latency: []LatencyProbe{
				{Phase: LatencyBefore, Probe: Probe{Role: TargetCloudflare, Target: "1.1.1.1", Sequence: 1, OffsetUS: 1_000_000, Outcome: ProbeSendError, Error: ProbeErrNetworkUnreachable}},
			},
		},
	}
}

func TestHTTPSExistingShard(t *testing.T) {
	for _, release := range []string{"v0.2.7", "v0.2.8"} {
		t.Run(release, func(t *testing.T) {
			dir := t.TempDir()
			old := fullRound()
			path := monthlyPath(dir, old.At)
			raw := rawDB(t, path)
			ddl := schema + `PRAGMA user_version = 1;`
			if release == "v0.2.7" {
				old.HTTPS = nil
			} else {
				ddl += httpsSchema
			}
			_, err := raw.Exec(ddl)
			must(t, err)
			must(t, saveRound(raw, old))
			_, err = save(raw, fullScan())
			must(t, err)

			// Upload and health must work without upgrading a historical file.
			before := readRows(t, raw, `PRAGMA schema_version`)
			batch, cursor, _, err := readUploadBatch(path, monthCursor{}, testUploadSince)
			must(t, err)
			if len(batch.Rounds) != 1 || len(batch.Scans) != 1 || !reflect.DeepEqual(batch.Rounds[0].HTTPS, old.HTTPS) || cursor.Generation == "" {
				t.Fatalf("before migration: batch %+v, cursor %+v", batch, cursor)
			}
			_, err = readDBHealth(path, cursor, old.At, "")
			must(t, err)
			if got := readRows(t, raw, `PRAGMA schema_version`); !reflect.DeepEqual(got, before) {
				t.Fatal("read-only access changed the schema")
			}

			// Even a scan's preflight, before any new write, applies the step.
			_, err = checkDatabase(dir, old.At, true)
			must(t, err)
			checkJournal(t, raw)
			if version, tables := layout(t, raw); version != 1 || !reflect.DeepEqual(tables, allTables) {
				t.Fatalf("after migration: version %d with tables %v", version, tables)
			}
			again, next, _, err := readUploadBatch(path, monthCursor{}, testUploadSince)
			must(t, err)
			if next != cursor || !reflect.DeepEqual(batch, again) {
				t.Fatalf("migration changed observations or cursor: %+v -> %+v", cursor, next)
			}
			fresh := fullRound()
			fresh.UptimeUS += 60_000_000
			must(t, saveRound(testDB(t, path), fresh))
			batch, next, _, err = readUploadBatch(path, cursor, testUploadSince)
			must(t, err)
			cursor.RoundID++
			if next != cursor || len(batch.Scans) != 0 || len(batch.Rounds) != 1 || !reflect.DeepEqual(batch.Rounds[0].HTTPS, fresh.HTTPS) {
				t.Fatalf("after resuming: batch %+v, cursor %+v", batch, next)
			}
		})
	}
}

func TestUploadRoundRange(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))

	full := fullRound()
	// A synchronized round with no route: no router to ping,
	// no readings, and nothing looked up.
	bare := Round{
		RoundStamp: RoundStamp{At: time.Unix(48, 0).UTC(), ClockSynchronized: true, BootID: "7c1e", UptimeUS: 48_250_000, Version: "cc63008199f7"},
		Probes: []Probe{
			{Role: TargetCloudflare, Target: "1.1.1.1", Sequence: 1, Outcome: ProbeSendError, Error: ProbeErrNetworkUnreachable},
		},
	}
	// A round in which nothing at all could be attempted is still a round:
	// the box was running.
	empty := Round{RoundStamp: RoundStamp{At: time.Unix(108, 0).UTC(), ClockSynchronized: true, BootID: "7c1e", UptimeUS: 108_250_000}}
	for _, r := range []Round{full, bare, empty} {
		must(t, saveRound(db, r))
	}

	// The range is over afterID and at most throughID; the limit cuts it short.
	for _, c := range []struct {
		after, through int64
		limit          int
		want           []int64
	}{
		{0, 3, 10, []int64{1, 2, 3}},
		{1, 2, 10, []int64{2}},
		{1, 99, 1, []int64{2}},
		{3, 99, 10, nil},
		{0, 99, 0, nil},
	} {
		rounds, err := loadRounds(db, c.after, c.through, c.limit, testUploadSince)
		must(t, err)
		var ids []int64
		for _, r := range rounds {
			ids = append(ids, r.id)
			if r.id == 2 && (len(r.Probes) != 1 || r.Probes[0].Outcome != "send_error" || r.Network != nil || len(r.Lookups) != 0) {
				t.Errorf("round 2 read with another's children: %+v", r)
			}
		}
		if !reflect.DeepEqual(ids, c.want) {
			t.Errorf("rounds over %d through %d, limit %d: %v, want %v", c.after, c.through, c.limit, ids, c.want)
		}
	}
}

// Every column of a round and its children holds the field it is named
// for, including the local-only fields deliberately omitted by the uploader.
func TestRoundColumns(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	must(t, saveRound(db, fullRound()))

	for _, c := range []struct {
		query string
		want  [][]any
	}{
		{`SELECT * FROM rounds`, [][]any{
			{int64(1), "2026-11-20T15:41:00.012Z", int64(1), "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578", int64(57_630_620_000), "cc63008199f7",
				int64(6_014_450), int64(5), int64(500_000), int64(2_000_000)},
		}},
		{`SELECT * FROM pings ORDER BY role, seq`, [][]any{
			{int64(1), "1.1.1.1", int64(1), "1.1.1.1", int64(103), "send_error", "network_unreachable", nil, "sendto: network is unreachable"},
			{int64(1), "1.1.1.1", int64(2), "1.1.1.1", int64(500_104), "send_error", "host_unreachable", nil, "sendto: no route to host"},
			{int64(1), "8.8.8.8", int64(1), "8.8.8.8", int64(105), "socket_error", "permission", nil, "socket: permission denied"},
			{int64(1), "8.8.8.8", int64(2), "8.8.8.8", int64(500_106), "unknown", "other", nil, nil},
			{int64(1), "router", int64(1), "192.168.0.1", int64(101), "reply", nil, int64(283), nil},
			{int64(1), "router", int64(2), "192.168.0.1", int64(500_102), "timeout", nil, nil, nil},
		}},
		{`SELECT * FROM dns_lookups ORDER BY name`, [][]any{
			{int64(1), "cloudflare.com", int64(4_000_001), int64(14_200), "resolved", int64(4), "192.168.0.1,1.1.1.1", nil},
			{int64(1), "google.com", int64(4_014_300), int64(2_000_150), "timeout", nil, "192.168.0.1", "lookup google.com.: i/o timeout"},
		}},
		{`SELECT * FROM https_checks ORDER BY target`, [][]any{
			{int64(1), "cloudflare", int64(210), int64(25000), int64(0), int64(4300), int64(10999), int64(24900), int64(204), nil, int64(0)},
			{int64(1), "google", int64(220), int64(4000000), int64(3100), int64(5300), nil, nil, nil, "tls", int64(1)},
		}},
		{`SELECT * FROM network_state`, [][]any{
			{int64(1), int64(1), nil, int64(11),
				"ok", "eth0",
				"absent", int64(1), "up", int64(1000), "full", int64(12), int64(1500),
				"unavailable", int64(13), int64(14), int64(15), int64(16), int64(17), int64(18), int64(19), int64(20), int64(21),
				"read_error", "192.168.0.105", int64(24),
				"ambiguous", "wlan0", int64(0), int64(1), "192.168.0.1"},
		}},
		{`SELECT * FROM device_health`, [][]any{
			{int64(1), int64(31), "ok", int64(48_250), "absent", 0.37, "unavailable", int64(7_654_321), "read_error", "hwmon_in0_lcrit_alarm", int64(1)},
		}},
	} {
		if got := readRows(t, db, c.query); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got  %v\n want %v", c.query, got, c.want)
		}
	}
}

// Uploads must not require access to local-only diagnostics. Exercise the
// same bounded range used for a retry, excluding adjacent scans on both sides.
func TestUploadProjection(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	must(t, saveRound(db, fullRound()))
	failed := failedScan()
	failed.ClockSynchronized = true
	for _, scan := range []Scan{fullScan(), failed, fullScan()} {
		_, err := save(db, scan)
		must(t, err)
	}
	_, err := db.Exec(`DROP TABLE device_health; DROP TABLE scan_samples`)
	must(t, err)
	rounds, err := loadRounds(db, 0, 1, 1, testUploadSince)
	must(t, err)
	if len(rounds) != 1 || len(rounds[0].Probes) != 6 {
		t.Fatalf("unexpected rounds: %+v", rounds)
	}
	scans, err := loadScans(db, 1, 3, 1, testUploadSince)
	must(t, err)
	if len(scans) != 1 || scans[0].id != 2 || scans[0].Passed || scans[0].Network != nil || len(scans[0].Latency) != 1 || len(scans[0].Phases) != 2 {
		t.Fatalf("wrong scan or children: %+v", scans)
	}
}

func TestScanColumns(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	for _, scan := range []Scan{fullScan(), failedScan()} {
		_, err := save(db, scan)
		must(t, err)
	}

	for _, c := range []struct {
		query string
		want  [][]any
	}{
		{`SELECT * FROM scans ORDER BY id`, [][]any{
			{
				int64(1), "2026-11-19T15:04:05.123Z", "2026-11-19T15:04:36.123Z",
				int64(1), "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578", int64(3_600_250_000), int64(31_000_456),
				"5d607fc5af54", int64(1), nil, // a scan that passed has no error
				"ndt-mlab1-lga05.mlab-oti.measurement-lab.org", "198.51.100.7", "203.0.113.5",
				"dl-uuid", 93.5, 12.5, 0.25,
				"ul-uuid", 21.25, 15.75,
				"eth0", "ethernet", int64(1000),
				int64(1_000_000), int64(2_000_000), int64(5_000_000), int64(6_000_000),
			},
			// A failed scan is still saved, with why it failed, and NULL where
			// M-Lab returned nothing.
			{
				int64(2), "2026-11-19T21:04:05.000Z", "2026-11-19T21:04:10.000Z",
				int64(0), "7c1e1234-5462-4e9b-bc1b-974a977e51de", int64(48_250_000), int64(5_000_100),
				"5d607fc5af54+dirty", int64(0), "download: no route to host\nupload: no route to host",
				nil, nil, nil, nil, nil, nil, nil, nil, nil, nil,
				nil, nil, nil, nil, nil, nil, nil,
			},
		}},
		{`SELECT * FROM scan_phases ORDER BY scan_id, direction`, [][]any{
			{int64(1), "download", "complete", int64(5_000_001), int64(5_100_000), int64(5_100_000), int64(15_100_002), int64(10_000_003), int64(116_875_004), int64(2), int64(1), nil},
			{int64(1), "upload", "short", int64(15_600_005), int64(15_700_000), int64(15_700_000), int64(19_700_006), int64(4_000_007), int64(10_625_008), int64(1), int64(0), "upload: stopped after 4s"},
			// The half that could not start, and the half never tried.
			{int64(2), "download", "start_error", int64(5_000_010), int64(5_000_019), nil, nil, nil, nil, int64(0), int64(0), "download: no route to host"},
			{int64(2), "upload", "not_started", int64(5_000_020), nil, nil, nil, nil, nil, int64(0), int64(0), nil},
		}},
		{`SELECT * FROM scan_samples ORDER BY scan_id, direction, seq`, [][]any{
			{int64(1), "download", int64(1), "client", int64(5_250_001), int64(250_002), int64(2_900_003), nil, nil, nil, nil, nil, nil, nil},
			{int64(1), "download", int64(2), "server", int64(5_260_004), int64(255_005), nil,
				int64(13_006), int64(12_507), int64(908), int64(3_000_009), int64(1_010), int64(2_950_011), int64(7_012)},
			{int64(1), "upload", int64(1), "server", int64(15_850_013), nil, nil, nil, nil, nil, nil, nil, nil, nil},
		}},
		{`SELECT * FROM latency_probes ORDER BY scan_id, offset_us`, [][]any{
			{int64(1), "router", int64(1), "before", "192.168.0.1", int64(1_000_001), "reply", nil, int64(301), nil},
			{int64(1), "router", int64(2), "download", "192.168.0.1", int64(6_000_002), "reply", nil, int64(48_302), nil},
			{int64(1), "1.1.1.1", int64(1), "between", "1.1.1.1", int64(15_300_003), "timeout", nil, nil, nil},
			{int64(1), "1.1.1.1", int64(2), "upload", "1.1.1.1", int64(16_300_004), "send_error", "network_unreachable", nil, "sendto: network is unreachable"},
			{int64(1), "8.8.8.8", int64(1), "after", "8.8.8.8", int64(25_000_005), "reply", nil, int64(9_306), nil},
			{int64(2), "1.1.1.1", int64(1), "before", "1.1.1.1", int64(1_000_000), "send_error", "network_unreachable", nil, nil},
		}},
		// A scan's network reading is its own, not a round's.
		{`SELECT round_id, scan_id, offset_us, interface FROM network_state`, [][]any{{nil, int64(1), int64(41), "eth0"}}},
	} {
		if got := readRows(t, db, c.query); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got  %v\n want %v", c.query, got, c.want)
		}
	}
}

// An error's text is cut to a bound on a whole character, so nothing that
// sends a long one can fill the database with it.
func TestDetailIsCut(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	r := Round{Probes: []Probe{{Role: TargetGoogle, Target: "8.8.8.8", Sequence: 1, Outcome: ProbeUnknown,
		Detail: strings.Repeat("é", maxDetailBytes) + "\xff"}}}
	must(t, saveRound(db, r))
	var d string
	must(t, db.QueryRow(`SELECT detail FROM pings`).Scan(&d))
	if d != strings.Repeat("é", maxDetailBytes/2) {
		t.Errorf("detail is %d bytes: %q", len(d), d)
	}
}
