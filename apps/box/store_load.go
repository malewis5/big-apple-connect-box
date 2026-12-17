package main

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// The lexical cutoff is valid only for fixed-width UTC timestamps. Parse
// alone also accepts e.g. a single-digit hour, which could sort too late.
func canonicalUploadTime(stamp string) bool {
	at, err := time.Parse(timeFormat, stamp)
	return err == nil && at.Format(timeFormat) == stamp
}

// Filter parents before LIMIT for both fresh data and retries. IDs need not
// be ordered by time. Child rows belong only to the selected parent IDs.
// The uploader is the only reader of complete batches. Project only the
// fields it may send. Local addresses, device readings, error text and NDT
// samples never need to enter the upload path. database/sql scans a nullable
// column into **T as nil for NULL and a pointer for an observed value.
func loadRounds(db *sql.DB, afterID, throughID int64, limit int, since string) ([]wireRound, error) {
	var rounds []wireRound
	at := make(map[int64]int)
	err := queryRows(db, `SELECT id, at, clock_synchronized, boot_id, uptime_us, version,
	       duration_us, probe_count, probe_interval_us, probe_timeout_us
	  FROM rounds WHERE id > ? AND id <= ? AND clock_synchronized = 1 AND at >= ?
	 ORDER BY id LIMIT ?`, func(row *sql.Rows) error {
		r := wireRound{Probes: []wireProbe{}, Lookups: []wireLookup{}}
		if err := row.Scan(&r.id, &r.At, &r.ClockSynchronized, &r.BootID, &r.UptimeUS, &r.Version,
			&r.DurationUS, &r.ProbeCount, &r.ProbeIntervalUS, &r.ProbeTimeoutUS); err != nil {
			return err
		}
		if !canonicalUploadTime(r.At) {
			return errors.New("invalid round timestamp")
		}
		at[r.id] = len(rounds)
		rounds = append(rounds, r)
		return nil
	}, afterID, throughID, since, limit)
	if err != nil {
		return nil, fmt.Errorf("load rounds: %w", err)
	}
	if len(rounds) == 0 {
		return nil, nil
	}
	first, last := rounds[0].id, rounds[len(rounds)-1].id
	err = queryRows(db, `SELECT round_id, role, seq, offset_us, outcome, error, rtt_us
	  FROM pings WHERE round_id BETWEEN ? AND ?
	 ORDER BY round_id, role != 'router', role, seq`, func(row *sql.Rows) error {
		var id int64
		var p wireProbe
		if err := row.Scan(&id, &p.Target, &p.Sequence, &p.OffsetUS, &p.Outcome, &p.Error, &p.RTTUS); err != nil {
			return err
		}
		if index, found := at[id]; found && p.sanitize() {
			r := &rounds[index]
			r.Probes = append(r.Probes, p)
		}
		return nil
	}, first, last)
	if err != nil {
		return nil, fmt.Errorf("load pings: %w", err)
	}
	err = queryRows(db, `SELECT round_id, name, offset_us, duration_us, outcome, address_count
	  FROM dns_lookups WHERE round_id BETWEEN ? AND ? ORDER BY round_id, offset_us, name`, func(row *sql.Rows) error {
		var id int64
		var l wireLookup
		if err := row.Scan(&id, &l.Name, &l.OffsetUS, &l.DurationUS, &l.Outcome, &l.AddressCount); err != nil {
			return err
		}
		if index, found := at[id]; found && l.sanitize() {
			r := &rounds[index]
			r.Lookups = append(r.Lookups, l)
		}
		return nil
	}, first, last)
	if err != nil {
		return nil, fmt.Errorf("load dns lookups: %w", err)
	}
	// Older monthly files remain readable without opening them for writes.
	var hasHTTPS bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='https_checks')`).Scan(&hasHTTPS); err != nil {
		return nil, err
	}
	if hasHTTPS {
		err = queryRows(db, `SELECT round_id, target, offset_us, duration_us, dns_us, tcp_us, tls_us, ttfb_us, status, failure_stage, timed_out
	  FROM https_checks WHERE round_id BETWEEN ? AND ? ORDER BY round_id, target`, func(row *sql.Rows) error {
			var id int64
			var c HTTPSCheck
			if err := row.Scan(&id, &c.Target, &c.OffsetUS, &c.DurationUS, &c.DNSUS, &c.TCPUS, &c.TLSUS, &c.TTFBUS, &c.Status, &c.FailureStage, &c.TimedOut); err != nil {
				return err
			}
			if i, ok := at[id]; ok && c.uploadable() {
				rounds[i].HTTPS = append(rounds[i].HTTPS, c)
			}
			return nil
		}, first, last)
		if err != nil {
			return nil, fmt.Errorf("load https checks: %w", err)
		}
	}
	err = loadNetwork(db, "round_id", first, last, func(id int64, n *wireNetwork) {
		if i, ok := at[id]; ok {
			rounds[i].Network = n
		}
	})
	return rounds, err
}

func loadScans(db *sql.DB, afterID, throughID int64, limit int, since string) ([]wireScan, error) {
	var scans []wireScan
	at := make(map[int64]int)
	err := queryRows(db, `SELECT id, started_at, completed_at, clock_synchronized, boot_id, uptime_us, duration_us,
	       version, passed, DownloadThroughput, DownloadLatency, DownloadRetransmission,
	       UploadThroughput, UploadLatency, link_type, link_speed_mbps
	  FROM scans WHERE id > ? AND id <= ? AND clock_synchronized = 1 AND started_at >= ?
	 ORDER BY id LIMIT ?`, func(row *sql.Rows) error {
		s := wireScan{Phases: []wirePhase{}, Latency: []wireLatencyProbe{}}
		if err := row.Scan(&s.id, &s.StartedAt, &s.CompletedAt, &s.ClockSynchronized, &s.BootID, &s.UptimeUS, &s.DurationUS,
			&s.Version, &s.Passed, &s.DownloadThroughput, &s.DownloadLatency, &s.DownloadRetransmission,
			&s.UploadThroughput, &s.UploadLatency, &s.LinkType, &s.LinkSpeedMbps); err != nil {
			return err
		}
		for _, stamp := range []string{s.StartedAt, s.CompletedAt} {
			if !canonicalUploadTime(stamp) {
				return errors.New("invalid scan timestamp")
			}
		}
		s.DownloadThroughput = wireMetric(s.DownloadThroughput)
		s.DownloadLatency = wireMetric(s.DownloadLatency)
		s.DownloadRetransmission = wireMetric(s.DownloadRetransmission)
		s.UploadThroughput = wireMetric(s.UploadThroughput)
		s.UploadLatency = wireMetric(s.UploadLatency)
		s.LinkType = wireLinkType(s.LinkType)
		s.LinkSpeedMbps = wireLinkSpeed(s.LinkSpeedMbps)
		at[s.id] = len(scans)
		scans = append(scans, s)
		return nil
	}, afterID, throughID, since, limit)
	if err != nil {
		return nil, fmt.Errorf("load scans: %w", err)
	}
	if len(scans) == 0 {
		return nil, nil
	}
	first, last := scans[0].id, scans[len(scans)-1].id
	err = queryRows(db, `SELECT scan_id, direction, outcome, start_offset_us, setup_end_offset_us,
	       end_offset_us, elapsed_us, sample_count, truncated
	  FROM scan_phases WHERE scan_id BETWEEN ? AND ? ORDER BY scan_id, direction`, func(row *sql.Rows) error {
		var id int64
		var p wirePhase
		if err := row.Scan(&id, &p.Direction, &p.Outcome, &p.StartOffsetUS, &p.SetupEndOffsetUS,
			&p.EndOffsetUS, &p.ElapsedUS, &p.SampleCount, &p.Truncated); err != nil {
			return err
		}
		if index, found := at[id]; found && p.sanitize() {
			s := &scans[index]
			s.Phases = append(s.Phases, p)
		}
		return nil
	}, first, last)
	if err != nil {
		return nil, fmt.Errorf("load scan phases: %w", err)
	}
	err = queryRows(db, `SELECT scan_id, role, seq, phase, offset_us, outcome, error, rtt_us
	  FROM latency_probes WHERE scan_id BETWEEN ? AND ?
	 ORDER BY scan_id, role != 'router', role, seq`, func(row *sql.Rows) error {
		var id int64
		var p wireLatencyProbe
		if err := row.Scan(&id, &p.Target, &p.Sequence, &p.Phase, &p.OffsetUS, &p.Outcome, &p.Error, &p.RTTUS); err != nil {
			return err
		}
		if index, found := at[id]; found && p.sanitize() {
			s := &scans[index]
			s.Latency = append(s.Latency, p)
		}
		return nil
	}, first, last)
	if err != nil {
		return nil, fmt.Errorf("load latency pings: %w", err)
	}
	err = loadNetwork(db, "scan_id", first, last, func(id int64, n *wireNetwork) {
		if i, ok := at[id]; ok {
			scans[i].Network = n
		}
	})
	return scans, err
}

func loadNetwork(db *sql.DB, parent string, first, last int64, attach func(int64, *wireNetwork)) error {
	return queryRows(db, `SELECT `+parent+`, offset_us, interface_status,
	       link_status, carrier, oper_state, speed_mbps, duplex, carrier_changes, mtu,
	       counters_status, rx_errors, tx_errors, rx_dropped, tx_dropped, rx_crc_errors,
	       address_status, route_status, route_on_wired, has_gateway
	  FROM network_state WHERE `+parent+` BETWEEN ? AND ?`, func(row *sql.Rows) error {
		var id int64
		var n wireNetwork
		if err := row.Scan(&id, &n.OffsetUS, &n.InterfaceStatus,
			&n.LinkStatus, &n.Carrier, &n.OperState, &n.SpeedMbps, &n.Duplex, &n.CarrierChanges, &n.MTU,
			&n.CountersStatus, &n.RxErrors, &n.TxErrors, &n.RxDropped, &n.TxDropped, &n.RxCRCErrors,
			&n.AddressStatus, &n.RouteStatus, &n.RouteOnWired, &n.HasGateway); err != nil {
			return err
		}
		n.sanitize()
		attach(id, &n)
		return nil
	}, first, last)
}

func queryRows(db *sql.DB, query string, visit func(*sql.Rows) error, args ...any) error {
	rows, err := db.Query(query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := visit(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}
