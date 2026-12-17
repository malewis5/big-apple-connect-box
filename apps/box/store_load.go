package main

import (
	"database/sql"
	"fmt"
	"time"
)

// A storedRound is a round as saved, with its row id. The id orders rows
// within one monthly database and means nothing outside it.
type storedRound struct {
	ID int64
	Round
}

// A storedScan is a scan as saved, with its row id.
type storedScan struct {
	ID int64
	Scan
}

// opt scans a column that may be NULL into a pointer: nil for NULL.
type opt[T any] struct{ p **T }

func (o opt[T]) Scan(src any) error {
	*o.p = nil
	if src == nil {
		return nil
	}
	var v sql.Null[T]
	if err := v.Scan(src); err != nil {
		return err
	}
	*o.p = &v.V
	return nil
}

func nullable[T any](p **T) opt[T] { return opt[T]{p} }

// orEmpty scans a text column that may be NULL into a string: "" for NULL.
type orEmpty[T ~string] struct{ p *T }

func (o orEmpty[T]) Scan(src any) error {
	var v sql.NullString
	if err := v.Scan(src); err != nil {
		return err
	}
	*o.p = T(v.String)
	return nil
}

func emptied[T ~string](p *T) orEmpty[T] { return orEmpty[T]{p} }

// clock scans a time saved in timeFormat.
type clock struct{ p *time.Time }

func (c clock) Scan(src any) error {
	var v string
	switch s := src.(type) {
	case string:
		v = s
	case []byte:
		v = string(s)
	default:
		return fmt.Errorf("time is %T, not text", src)
	}
	at, err := time.Parse(timeFormat, v)
	if err != nil {
		return err
	}
	*c.p = at
	return nil
}

// loadRounds returns up to limit rounds whose ids are over afterID and at
// most throughID, in id order, each whole: with its pings in role and
// sequence order, its lookups, and its readings. A round is saved in one
// transaction, so one that is returned has all of its children.
func loadRounds(db *sql.DB, afterID, throughID int64, limit int) ([]storedRound, error) {
	rows, err := db.Query(`
		SELECT id, at, clock_synchronized, boot_id, uptime_us, version, duration_us, probe_count, probe_interval_us, probe_timeout_us
		  FROM rounds WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`, afterID, throughID, limit)
	if err != nil {
		return nil, fmt.Errorf("load rounds: %w", err)
	}
	var rounds []storedRound
	at := map[int64]int{} // a round's place in rounds, by its id
	err = each(rows, func() error {
		var r storedRound
		if err := rows.Scan(&r.ID, clock{&r.At}, &r.ClockSynchronized, &r.BootID, &r.UptimeUS, &r.Version,
			&r.DurationUS, &r.ProbeCount, &r.ProbeIntervalUS, &r.ProbeTimeoutUS); err != nil {
			return err
		}
		at[r.ID] = len(rounds)
		rounds = append(rounds, r)
		return nil
	})
	if err != nil || len(rounds) == 0 {
		return nil, wrap("load rounds", err)
	}
	first, last := rounds[0].ID, rounds[len(rounds)-1].ID

	rows, err = db.Query(`
		SELECT round_id, role, seq, target, offset_us, outcome, error, rtt_us, detail
		  FROM pings WHERE round_id >= ? AND round_id <= ?
		 ORDER BY round_id, CASE role WHEN 'router' THEN 0 ELSE 1 END, role, seq`, first, last)
	if err != nil {
		return nil, fmt.Errorf("load pings: %w", err)
	}
	err = each(rows, func() error {
		var id int64
		var p Probe
		if err := rows.Scan(&id, &p.Role, &p.Sequence, &p.Target, &p.OffsetUS, &p.Outcome,
			emptied(&p.Error), nullable(&p.RTTUS), emptied(&p.Detail)); err != nil {
			return err
		}
		if i, ok := at[id]; ok {
			rounds[i].Probes = append(rounds[i].Probes, p)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("load pings: %w", err)
	}

	rows, err = db.Query(`
		SELECT round_id, name, offset_us, duration_us, outcome, address_count, nameservers, detail
		  FROM dns_lookups WHERE round_id >= ? AND round_id <= ? ORDER BY round_id, offset_us, name`, first, last)
	if err != nil {
		return nil, fmt.Errorf("load dns lookups: %w", err)
	}
	err = each(rows, func() error {
		var id int64
		var l Lookup
		if err := rows.Scan(&id, &l.Name, &l.OffsetUS, &l.DurationUS, &l.Outcome,
			nullable(&l.AddressCount), emptied(&l.Nameservers), emptied(&l.Detail)); err != nil {
			return err
		}
		if i, ok := at[id]; ok {
			rounds[i].Lookups = append(rounds[i].Lookups, l)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("load dns lookups: %w", err)
	}

	err = loadNetwork(db, "round_id", first, last, func(id int64, n *NetworkState) {
		if i, ok := at[id]; ok {
			rounds[i].Network = n
		}
	})
	if err != nil {
		return nil, err
	}

	rows, err = db.Query(`
		SELECT round_id, offset_us, temp_status, cpu_temp_milli_c, load_status, load1,
		       memory_status, mem_available_kb, power_status, power_source, power_value
		  FROM device_health WHERE round_id >= ? AND round_id <= ?`, first, last)
	if err != nil {
		return nil, fmt.Errorf("load device health: %w", err)
	}
	err = each(rows, func() error {
		var id int64
		var d DeviceHealth
		if err := rows.Scan(&id, &d.OffsetUS, &d.TempStatus, nullable(&d.CPUTempMilliC), &d.LoadStatus, nullable(&d.Load1),
			&d.MemoryStatus, nullable(&d.MemAvailableKB), &d.PowerStatus, emptied(&d.PowerSource), nullable(&d.PowerValue)); err != nil {
			return err
		}
		if i, ok := at[id]; ok {
			rounds[i].Device = &d
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("load device health: %w", err)
	}
	return rounds, nil
}

// loadScans returns up to limit scans whose ids are over afterID and at most
// throughID, in id order, each with its phases, loaded-latency pings and
// network reading. The NDT7 samples, up to maxSamplesPerScan a scan, are
// read only when samples is true: the uploader has no use for them.
func loadScans(db *sql.DB, afterID, throughID int64, limit int, samples bool) ([]storedScan, error) {
	rows, err := db.Query(`
		SELECT id, started_at, completed_at, clock_synchronized, boot_id, uptime_us, duration_us,
		       version, passed, error,
		       ServerFQDN, ServerIP, ClientIP,
		       DownloadUUID, DownloadThroughput, DownloadLatency, DownloadRetransmission,
		       UploadUUID, UploadThroughput, UploadLatency,
		       interface, link_type, link_speed_mbps,
		       latency_interval_us, latency_timeout_us, latency_before_us, latency_after_us
		  FROM scans WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`, afterID, throughID, limit)
	if err != nil {
		return nil, fmt.Errorf("load scans: %w", err)
	}
	var scans []storedScan
	at := map[int64]int{}
	err = each(rows, func() error {
		var s storedScan
		if err := rows.Scan(&s.ID, clock{&s.StartedAt}, clock{&s.CompletedAt}, &s.ClockSynchronized, &s.BootID, &s.UptimeUS, &s.DurationUS,
			&s.Version, &s.Passed, emptied(&s.Error),
			nullable(&s.ServerFQDN), nullable(&s.ServerIP), nullable(&s.ClientIP),
			nullable(&s.DownloadUUID), nullable(&s.DownloadThroughput), nullable(&s.DownloadLatency), nullable(&s.DownloadRetransmission),
			nullable(&s.UploadUUID), nullable(&s.UploadThroughput), nullable(&s.UploadLatency),
			nullable(&s.Interface), nullable(&s.Type), nullable(&s.SpeedMbps),
			nullable(&s.LatencyIntervalUS), nullable(&s.LatencyTimeoutUS), nullable(&s.LatencyBeforeUS), nullable(&s.LatencyAfterUS)); err != nil {
			return err
		}
		at[s.ID] = len(scans)
		scans = append(scans, s)
		return nil
	})
	if err != nil || len(scans) == 0 {
		return nil, wrap("load scans", err)
	}
	first, last := scans[0].ID, scans[len(scans)-1].ID

	rows, err = db.Query(`
		SELECT scan_id, direction, outcome, start_offset_us, setup_end_offset_us, stream_start_offset_us, end_offset_us, elapsed_us, bytes, sample_count, truncated, detail
		  FROM scan_phases WHERE scan_id >= ? AND scan_id <= ? ORDER BY scan_id, direction`, first, last)
	if err != nil {
		return nil, fmt.Errorf("load scan phases: %w", err)
	}
	err = each(rows, func() error {
		var id int64
		var p ScanPhase
		if err := rows.Scan(&id, &p.Direction, &p.Outcome, &p.StartOffsetUS, nullable(&p.SetupEndOffsetUS), nullable(&p.StreamStartOffsetUS), nullable(&p.EndOffsetUS), nullable(&p.ElapsedUS),
			nullable(&p.Bytes), &p.SampleCount, &p.Truncated, emptied(&p.Detail)); err != nil {
			return err
		}
		if i, ok := at[id]; ok {
			scans[i].Phases = append(scans[i].Phases, p)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("load scan phases: %w", err)
	}

	rows, err = db.Query(`
		SELECT scan_id, role, seq, phase, target, offset_us, outcome, error, rtt_us, detail
		  FROM latency_probes WHERE scan_id >= ? AND scan_id <= ?
		 ORDER BY scan_id, CASE role WHEN 'router' THEN 0 ELSE 1 END, role, seq`, first, last)
	if err != nil {
		return nil, fmt.Errorf("load latency pings: %w", err)
	}
	err = each(rows, func() error {
		var id int64
		var p LatencyProbe
		if err := rows.Scan(&id, &p.Role, &p.Sequence, &p.Phase, &p.Target, &p.OffsetUS, &p.Outcome,
			emptied(&p.Error), nullable(&p.RTTUS), emptied(&p.Detail)); err != nil {
			return err
		}
		if i, ok := at[id]; ok {
			scans[i].Latency = append(scans[i].Latency, p)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("load latency pings: %w", err)
	}

	err = loadNetwork(db, "scan_id", first, last, func(id int64, n *NetworkState) {
		if i, ok := at[id]; ok {
			scans[i].Network = n
		}
	})
	if err != nil || !samples {
		return scans, err
	}

	rows, err = db.Query(`
		SELECT scan_id, direction, seq, source, offset_us, elapsed_us, num_bytes,
		       rtt_us, min_rtt_us, rtt_var_us, bytes_sent, bytes_received, bytes_acked, bytes_retrans
		  FROM scan_samples WHERE scan_id >= ? AND scan_id <= ? ORDER BY scan_id, direction, seq`, first, last)
	if err != nil {
		return nil, fmt.Errorf("load scan samples: %w", err)
	}
	err = each(rows, func() error {
		var id int64
		var s ScanSample
		if err := rows.Scan(&id, &s.Direction, &s.Sequence, &s.Source, &s.OffsetUS, nullable(&s.ElapsedUS), nullable(&s.NumBytes),
			nullable(&s.RTTUS), nullable(&s.MinRTTUS), nullable(&s.RTTVarUS),
			nullable(&s.BytesSent), nullable(&s.BytesReceived), nullable(&s.BytesAcked), nullable(&s.BytesRetrans)); err != nil {
			return err
		}
		if i, ok := at[id]; ok {
			scans[i].Samples = append(scans[i].Samples, s)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("load scan samples: %w", err)
	}
	return scans, nil
}

// loadNetwork hands attach each network reading whose parent's id, in the
// column named parent, is from first to last.
func loadNetwork(db *sql.DB, parent string, first, last int64, attach func(id int64, n *NetworkState)) error {
	rows, err := db.Query(`
		SELECT `+parent+`, offset_us,
		       interface_status, interface,
		       link_status, carrier, oper_state, speed_mbps, duplex, carrier_changes, mtu,
		       counters_status, rx_errors, tx_errors, rx_dropped, tx_dropped, rx_crc_errors,
		       rx_bytes, tx_bytes, rx_packets, tx_packets,
		       address_status, ipv4, prefix_len,
		       route_status, route_interface, route_on_wired, has_gateway, gateway
		  FROM network_state WHERE `+parent+` >= ? AND `+parent+` <= ?`, first, last)
	if err != nil {
		return fmt.Errorf("load network state: %w", err)
	}
	err = each(rows, func() error {
		var id int64
		n := new(NetworkState)
		if err := rows.Scan(&id, &n.OffsetUS,
			&n.InterfaceStatus, nullable(&n.Interface),
			&n.LinkStatus, nullable(&n.Carrier), nullable(&n.OperState), nullable(&n.SpeedMbps), nullable(&n.Duplex), nullable(&n.CarrierChanges), nullable(&n.MTU),
			&n.CountersStatus, nullable(&n.RxErrors), nullable(&n.TxErrors), nullable(&n.RxDropped), nullable(&n.TxDropped), nullable(&n.RxCRCErrors),
			nullable(&n.RxBytes), nullable(&n.TxBytes), nullable(&n.RxPackets), nullable(&n.TxPackets),
			&n.AddressStatus, nullable(&n.IPv4), nullable(&n.PrefixLen),
			&n.RouteStatus, nullable(&n.RouteInterface), nullable(&n.RouteOnWired), nullable(&n.HasGateway), nullable(&n.Gateway)); err != nil {
			return err
		}
		attach(id, n)
		return nil
	})
	if err != nil {
		return fmt.Errorf("load network state: %w", err)
	}
	return nil
}

// each calls row for every row and closes rows.
func each(rows *sql.Rows, row func() error) error {
	defer rows.Close()
	for rows.Next() {
		if err := row(); err != nil {
			return err
		}
	}
	return rows.Err()
}

func wrap(what string, err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("%s: %w", what, err)
}
