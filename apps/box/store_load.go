package main

import (
	"database/sql"
	"fmt"
	"time"
)

// The uploader is the only reader of complete batches. Project only the
// fields it may send. Local addresses, device readings, error text and NDT
// samples never need to enter the upload path. database/sql scans a nullable
// column into **T as nil for NULL and a pointer for an observed value.
func loadRounds(db *sql.DB, afterID, throughID int64, limit int) ([]wireRound, error) {
	var rounds []wireRound
	at := make(map[int64]int)
	err := queryRows(db, `SELECT id, at, clock_synchronized, boot_id, uptime_us, version,
	       duration_us, probe_count, probe_interval_us, probe_timeout_us
	  FROM rounds WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`, func(row *sql.Rows) error {
		r := wireRound{Probes: []wireProbe{}, Lookups: []wireLookup{}}
		if err := row.Scan(&r.id, &r.At, &r.ClockSynchronized, &r.BootID, &r.UptimeUS, &r.Version,
			&r.DurationUS, &r.ProbeCount, &r.ProbeIntervalUS, &r.ProbeTimeoutUS); err != nil {
			return err
		}
		if _, err := time.Parse(timeFormat, r.At); err != nil {
			return err
		}
		at[r.id] = len(rounds)
		rounds = append(rounds, r)
		return nil
	}, afterID, throughID, limit)
	if err != nil {
		return nil, fmt.Errorf("load rounds: %w", err)
	}
	if len(rounds) == 0 {
		return nil, nil
	}
	first, last := rounds[0].id, rounds[len(rounds)-1].id
	err = queryRows(db, `SELECT round_id, role, seq, offset_us, outcome, coalesce(error,''), rtt_us
	  FROM pings WHERE round_id BETWEEN ? AND ?
	 ORDER BY round_id, role != 'router', role, seq`, func(row *sql.Rows) error {
		var id int64
		var p Probe
		if err := row.Scan(&id, &p.Role, &p.Sequence, &p.OffsetUS, &p.Outcome, &p.Error, &p.RTTUS); err != nil {
			return err
		}
		index, found := at[id]
		if w, ok := wireProbeOf(p); found && ok {
			r := &rounds[index]
			r.Probes = append(r.Probes, w)
		}
		return nil
	}, first, last)
	if err != nil {
		return nil, fmt.Errorf("load pings: %w", err)
	}
	err = queryRows(db, `SELECT round_id, name, offset_us, duration_us, outcome, address_count
	  FROM dns_lookups WHERE round_id BETWEEN ? AND ? ORDER BY round_id, offset_us, name`, func(row *sql.Rows) error {
		var id int64
		var l Lookup
		if err := row.Scan(&id, &l.Name, &l.OffsetUS, &l.DurationUS, &l.Outcome, &l.AddressCount); err != nil {
			return err
		}
		index, found := at[id]
		if w, ok := wireLookupOf(l); found && ok {
			r := &rounds[index]
			r.Lookups = append(r.Lookups, w)
		}
		return nil
	}, first, last)
	if err != nil {
		return nil, fmt.Errorf("load dns lookups: %w", err)
	}
	err = loadNetwork(db, "round_id", first, last, func(id int64, n *wireNetwork) {
		if i, ok := at[id]; ok {
			rounds[i].Network = n
		}
	})
	return rounds, err
}

func loadScans(db *sql.DB, afterID, throughID int64, limit int) ([]wireScan, error) {
	var scans []wireScan
	at := make(map[int64]int)
	err := queryRows(db, `SELECT id, started_at, completed_at, clock_synchronized, boot_id, uptime_us, duration_us,
	       version, passed, DownloadThroughput, DownloadLatency, DownloadRetransmission,
	       UploadThroughput, UploadLatency, link_type, link_speed_mbps
	  FROM scans WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`, func(row *sql.Rows) error {
		s := wireScan{Phases: []wirePhase{}, Latency: []wireLatencyProbe{}}
		if err := row.Scan(&s.id, &s.StartedAt, &s.CompletedAt, &s.ClockSynchronized, &s.BootID, &s.UptimeUS, &s.DurationUS,
			&s.Version, &s.Passed, &s.DownloadThroughput, &s.DownloadLatency, &s.DownloadRetransmission,
			&s.UploadThroughput, &s.UploadLatency, &s.LinkType, &s.LinkSpeedMbps); err != nil {
			return err
		}
		for _, stamp := range []string{s.StartedAt, s.CompletedAt} {
			if _, err := time.Parse(timeFormat, stamp); err != nil {
				return err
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
	}, afterID, throughID, limit)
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
		var p ScanPhase
		if err := row.Scan(&id, &p.Direction, &p.Outcome, &p.StartOffsetUS, &p.SetupEndOffsetUS,
			&p.EndOffsetUS, &p.ElapsedUS, &p.SampleCount, &p.Truncated); err != nil {
			return err
		}
		index, found := at[id]
		if w, ok := wirePhaseOf(p); found && ok {
			s := &scans[index]
			s.Phases = append(s.Phases, w)
		}
		return nil
	}, first, last)
	if err != nil {
		return nil, fmt.Errorf("load scan phases: %w", err)
	}
	err = queryRows(db, `SELECT scan_id, role, seq, phase, offset_us, outcome, coalesce(error,''), rtt_us
	  FROM latency_probes WHERE scan_id BETWEEN ? AND ?
	 ORDER BY scan_id, role != 'router', role, seq`, func(row *sql.Rows) error {
		var id int64
		var p LatencyProbe
		if err := row.Scan(&id, &p.Role, &p.Sequence, &p.Phase, &p.OffsetUS, &p.Outcome, &p.Error, &p.RTTUS); err != nil {
			return err
		}
		index, found := at[id]
		if w, ok := wireLatencyProbeOf(p); found && ok {
			s := &scans[index]
			s.Latency = append(s.Latency, w)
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
		var n NetworkState
		if err := row.Scan(&id, &n.OffsetUS, &n.InterfaceStatus,
			&n.LinkStatus, &n.Carrier, &n.OperState, &n.SpeedMbps, &n.Duplex, &n.CarrierChanges, &n.MTU,
			&n.CountersStatus, &n.RxErrors, &n.TxErrors, &n.RxDropped, &n.TxDropped, &n.RxCRCErrors,
			&n.AddressStatus, &n.RouteStatus, &n.RouteOnWired, &n.HasGateway); err != nil {
			return err
		}
		attach(id, wireNetworkOf(&n))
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
