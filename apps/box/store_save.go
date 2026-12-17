package main

import (
	"database/sql"
	"fmt"
)

// save stores a scan with its phases, samples, loaded-latency pings and
// network reading in a single transaction, all of them or none, and returns
// the scan's id.
func save(db *sql.DB, scan Scan) (int64, error) {
	switch {
	case len(scan.Samples) > maxSamplesPerScan:
		return 0, fmt.Errorf("save scan: %d samples, over the bound of %d", len(scan.Samples), maxSamplesPerScan)
	case len(scan.Latency) > maxLatencyProbesPerScan:
		return 0, fmt.Errorf("save scan: %d latency pings, over the bound of %d", len(scan.Latency), maxLatencyProbesPerScan)
	}
	tx, err := db.Begin()
	if err != nil {
		return 0, fmt.Errorf("save scan: %w", err)
	}
	defer tx.Rollback()

	res, err := tx.Exec(`
		INSERT INTO scans (
			started_at, completed_at, clock_synchronized, boot_id, uptime_us, duration_us,
			version, passed, error,
			ServerFQDN, ServerIP, ClientIP,
			DownloadUUID, DownloadThroughput, DownloadLatency, DownloadRetransmission,
			UploadUUID, UploadThroughput, UploadLatency,
			interface, link_type, link_speed_mbps,
			latency_interval_us, latency_timeout_us, latency_before_us, latency_after_us
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		scan.StartedAt.UTC().Format(timeFormat), scan.CompletedAt.UTC().Format(timeFormat),
		scan.ClockSynchronized, scan.BootID, scan.UptimeUS, scan.DurationUS,
		scan.Version, scan.Passed, text(boundedDetail(scan.Error)),
		scan.ServerFQDN, scan.ServerIP, scan.ClientIP,
		scan.DownloadUUID, scan.DownloadThroughput, scan.DownloadLatency, scan.DownloadRetransmission,
		scan.UploadUUID, scan.UploadThroughput, scan.UploadLatency,
		scan.Interface, scan.Type, scan.SpeedMbps,
		scan.LatencyIntervalUS, scan.LatencyTimeoutUS, scan.LatencyBeforeUS, scan.LatencyAfterUS,
	)
	if err != nil {
		return 0, fmt.Errorf("save scan: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return 0, fmt.Errorf("save scan: %w", err)
	}

	for _, p := range scan.Phases {
		_, err := tx.Exec(`
			INSERT INTO scan_phases (scan_id, direction, outcome, start_offset_us, setup_end_offset_us, stream_start_offset_us, end_offset_us, elapsed_us, bytes, sample_count, truncated, detail)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, p.Direction, p.Outcome, p.StartOffsetUS, p.SetupEndOffsetUS, p.streamStartUS(), p.EndOffsetUS, p.ElapsedUS, p.Bytes, p.SampleCount, p.Truncated, text(boundedDetail(p.Detail)),
		)
		if err != nil {
			return 0, fmt.Errorf("save scan phases: %w", err)
		}
	}
	if len(scan.Samples) > 0 {
		insert, err := tx.Prepare(`
			INSERT INTO scan_samples (scan_id, direction, seq, source, offset_us, elapsed_us, num_bytes,
				rtt_us, min_rtt_us, rtt_var_us, bytes_sent, bytes_received, bytes_acked, bytes_retrans)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return 0, fmt.Errorf("save scan samples: %w", err)
		}
		defer insert.Close()
		for _, s := range scan.Samples {
			_, err := insert.Exec(id, s.Direction, s.Sequence, s.Source, s.OffsetUS, s.ElapsedUS, s.NumBytes,
				s.RTTUS, s.MinRTTUS, s.RTTVarUS, s.BytesSent, s.BytesReceived, s.BytesAcked, s.BytesRetrans)
			if err != nil {
				return 0, fmt.Errorf("save scan samples: %w", err)
			}
		}
	}
	if len(scan.Latency) > 0 {
		insert, err := tx.Prepare(`
			INSERT INTO latency_probes (scan_id, role, seq, phase, target, offset_us, outcome, error, rtt_us, detail)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return 0, fmt.Errorf("save latency pings: %w", err)
		}
		defer insert.Close()
		for _, p := range scan.Latency {
			_, err := insert.Exec(id, p.Role, p.Sequence, p.Phase, p.Target, p.OffsetUS, p.Outcome, text(string(p.Error)), p.RTTUS, text(boundedDetail(p.Detail)))
			if err != nil {
				return 0, fmt.Errorf("save latency pings: %w", err)
			}
		}
	}
	if err := saveNetwork(tx, nil, &id, scan.Network); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("save scan: %w", err)
	}
	return id, nil
}

// saveRound stores a round with its pings, DNS lookups and readings in a
// single transaction, all of them or none.
func saveRound(db *sql.DB, r Round) error {
	switch {
	case len(r.Probes) > maxProbesPerRound:
		return fmt.Errorf("save round: %d pings, over the bound of %d", len(r.Probes), maxProbesPerRound)
	case len(r.Lookups) > maxLookupsPerRound:
		return fmt.Errorf("save round: %d dns lookups, over the bound of %d", len(r.Lookups), maxLookupsPerRound)
	}
	tx, err := db.Begin()
	if err != nil {
		return fmt.Errorf("save round: %w", err)
	}
	defer tx.Rollback()

	res, err := tx.Exec(`
		INSERT INTO rounds (at, clock_synchronized, boot_id, uptime_us, version, duration_us, probe_count, probe_interval_us, probe_timeout_us)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		r.At.UTC().Format(timeFormat), r.ClockSynchronized, r.BootID, r.UptimeUS, r.Version,
		r.DurationUS, r.ProbeCount, r.ProbeIntervalUS, r.ProbeTimeoutUS,
	)
	if err != nil {
		return fmt.Errorf("save round: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return fmt.Errorf("save round: %w", err)
	}

	for _, p := range r.Probes {
		_, err := tx.Exec(`
			INSERT INTO pings (round_id, role, seq, target, offset_us, outcome, error, rtt_us, detail)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, p.Role, p.Sequence, p.Target, p.OffsetUS, p.Outcome, text(string(p.Error)), p.RTTUS, text(boundedDetail(p.Detail)),
		)
		if err != nil {
			return fmt.Errorf("save pings: %w", err)
		}
	}
	for _, l := range r.Lookups {
		_, err := tx.Exec(`
			INSERT INTO dns_lookups (round_id, name, offset_us, duration_us, outcome, address_count, nameservers, detail)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			id, l.Name, l.OffsetUS, l.DurationUS, l.Outcome, l.AddressCount, text(l.Nameservers), text(boundedDetail(l.Detail)),
		)
		if err != nil {
			return fmt.Errorf("save dns lookups: %w", err)
		}
	}
	if len(r.HTTPS) != 0 {
		if _, err := tx.Exec(httpsSchema); err != nil {
			return fmt.Errorf("create https checks: %w", err)
		}
		for _, c := range r.HTTPS {
			_, err := tx.Exec(`
				INSERT INTO https_checks (round_id, target, offset_us, duration_us, dns_us, tcp_us, tls_us, ttfb_us, status, failure_stage, timed_out)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				id, c.Target, c.OffsetUS, c.DurationUS, c.DNSUS, c.TCPUS, c.TLSUS, c.TTFBUS, c.Status, c.FailureStage, c.TimedOut)
			if err != nil {
				return fmt.Errorf("save https checks: %w", err)
			}
		}
	}
	if err := saveNetwork(tx, &id, nil, r.Network); err != nil {
		return err
	}
	if d := r.Device; d != nil {
		_, err := tx.Exec(`
			INSERT INTO device_health (round_id, offset_us, temp_status, cpu_temp_milli_c, load_status, load1,
				memory_status, mem_available_kb, power_status, power_source, power_value)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, d.OffsetUS, d.TempStatus, d.CPUTempMilliC, d.LoadStatus, d.Load1,
			d.MemoryStatus, d.MemAvailableKB, d.PowerStatus, text(d.PowerSource), d.PowerValue,
		)
		if err != nil {
			return fmt.Errorf("save device health: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("save round: %w", err)
	}
	return nil
}

// saveNetwork stores a network reading under its round or its scan. A nil
// reading is one that was not attempted, and stores nothing.
func saveNetwork(tx *sql.Tx, roundID, scanID *int64, n *NetworkState) error {
	if n == nil {
		return nil
	}
	_, err := tx.Exec(`
		INSERT INTO network_state (round_id, scan_id, offset_us,
			interface_status, interface,
			link_status, carrier, oper_state, speed_mbps, duplex, carrier_changes, mtu,
			counters_status, rx_errors, tx_errors, rx_dropped, tx_dropped, rx_crc_errors,
			rx_bytes, tx_bytes, rx_packets, tx_packets,
			address_status, ipv4, prefix_len,
			route_status, route_interface, route_on_wired, has_gateway, gateway)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		roundID, scanID, n.OffsetUS,
		n.InterfaceStatus, n.Interface,
		n.LinkStatus, n.Carrier, n.OperState, n.SpeedMbps, n.Duplex, n.CarrierChanges, n.MTU,
		n.CountersStatus, n.RxErrors, n.TxErrors, n.RxDropped, n.TxDropped, n.RxCRCErrors,
		n.RxBytes, n.TxBytes, n.RxPackets, n.TxPackets,
		n.AddressStatus, n.IPv4, n.PrefixLen,
		n.RouteStatus, n.RouteInterface, n.RouteOnWired, n.HasGateway, n.Gateway,
	)
	if err != nil {
		return fmt.Errorf("save network state: %w", err)
	}
	return nil
}
