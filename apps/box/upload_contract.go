package main

import (
	"math"
	"strings"
)

// The wire contract of POST /api/v1/ingest, schema 1.
//
// A batch holds parents, each with its children nested inside it: a round
// with its probes, lookups and network reading; a scan with its phases and
// loaded-latency probes. The server stores a parent and all of its children
// in one transaction, or, when it already holds that parent's key, none of
// them. A retry is therefore safe, and a parent never arrives without its
// children.
//
// Keys: a round is (box, boot_id, uptime_us). A scan is the same. The box is
// known from the bearer token and is not in the body.
//
// Units: a field ending in _us is an integer count of microseconds. Offsets
// are from the parent's start on the box's monotonic clock. Times are UTC,
// RFC 3339 with milliseconds.
//
// Privacy: these structs are the allowlist. Only what has a field here can
// be marshaled, and every field is a number, a boolean, a time, the build
// version, the boot id, or a word from a closed set. Addresses, interface
// names, nameservers, M-Lab ids, error text, device health, NDT samples and
// traffic volume have no field and stay on the box.
//
// Unknown is null. A null is never sent as zero.

const wireSchema = 1

type wireBatch struct {
	Schema     int         `json:"schema"`
	AppVersion string      `json:"app_version"`
	Rounds     []wireRound `json:"rounds,omitempty"`
	Scans      []wireScan  `json:"scans,omitempty"`
}

// wireAck is the server's answer. Accepted counts the parents it newly
// stored; a parent it already held is not counted. Both counts must be
// present: a missing count is not a zero.
type wireAck struct {
	BoxID    string `json:"box_id"`
	Schema   int    `json:"schema"`
	Accepted struct {
		Rounds *int `json:"rounds"`
		Scans  *int `json:"scans"`
	} `json:"accepted"`
}

type wireRound struct {
	id int64 // local SQLite row id; never marshaled

	BootID            string `json:"boot_id"`
	UptimeUS          int64  `json:"uptime_us"`
	At                string `json:"at"`
	ClockSynchronized bool   `json:"clock_synchronized"`
	Version           string `json:"version"`
	DurationUS        int64  `json:"duration_us"`

	ProbeCount      int   `json:"probe_count"`
	ProbeIntervalUS int64 `json:"probe_interval_us"`
	ProbeTimeoutUS  int64 `json:"probe_timeout_us"`

	Network *wireNetwork `json:"network"`
	Probes  []wireProbe  `json:"probes"`
	Lookups []wireLookup `json:"lookups"`
}

// wireProbe is one packet. target is router, 1.1.1.1 or 8.8.8.8. outcome is
// reply, timeout, send_error, socket_error or unknown. error is null or
// network_unreachable, host_unreachable, permission or other.
type wireProbe struct {
	Target   string  `json:"target"`
	Sequence int     `json:"seq"`
	OffsetUS int64   `json:"offset_us"`
	Outcome  string  `json:"outcome"`
	Error    *string `json:"error"`
	RTTUS    *int64  `json:"rtt_us"`
}

// wireLookup is one name lookup. name is cloudflare.com or google.com.
// outcome is resolved, no_addresses, not_found, timeout, temporary, error or
// unknown.
type wireLookup struct {
	Name         string `json:"name"`
	OffsetUS     int64  `json:"offset_us"`
	DurationUS   int64  `json:"duration_us"`
	Outcome      string `json:"outcome"`
	AddressCount *int   `json:"address_count"`
}

// wireNetwork is a network reading without its names and addresses. Each
// status is ok, absent, unavailable, read_error or ambiguous. oper_state is
// up, down, dormant, lowerlayerdown, notpresent, testing or unknown. duplex
// is full, half or unknown.
type wireNetwork struct {
	OffsetUS int64 `json:"offset_us"`

	InterfaceStatus string `json:"interface_status"`

	LinkStatus     string  `json:"link_status"`
	Carrier        *bool   `json:"carrier"`
	OperState      *string `json:"oper_state"`
	SpeedMbps      *int    `json:"speed_mbps"`
	Duplex         *string `json:"duplex"`
	CarrierChanges *int64  `json:"carrier_changes"`
	MTU            *int    `json:"mtu"`

	CountersStatus string `json:"counters_status"`
	RxErrors       *int64 `json:"rx_errors"`
	TxErrors       *int64 `json:"tx_errors"`
	RxDropped      *int64 `json:"rx_dropped"`
	TxDropped      *int64 `json:"tx_dropped"`
	RxCRCErrors    *int64 `json:"rx_crc_errors"`

	AddressStatus string `json:"address_status"`

	RouteStatus  string `json:"route_status"`
	RouteOnWired *bool  `json:"route_on_wired"`
	HasGateway   *bool  `json:"has_gateway"`
}

type wireScan struct {
	id int64 // local SQLite row id; never marshaled

	BootID            string `json:"boot_id"`
	UptimeUS          int64  `json:"uptime_us"`
	StartedAt         string `json:"started_at"`
	CompletedAt       string `json:"completed_at"`
	ClockSynchronized bool   `json:"clock_synchronized"`
	Version           string `json:"version"`
	DurationUS        int64  `json:"duration_us"`
	Passed            bool   `json:"passed"`

	// M-Lab's summary, in its units: Mbit/s, ms and %. Both latencies are
	// the minimum TCP round-trip time of the test, not latency under load.
	DownloadThroughput     *float64 `json:"download_throughput"`
	DownloadLatency        *float64 `json:"download_latency"`
	DownloadRetransmission *float64 `json:"download_retransmission"`
	UploadThroughput       *float64 `json:"upload_throughput"`
	UploadLatency          *float64 `json:"upload_latency"`

	LinkType      *string `json:"link_type"` // ethernet, wifi or other
	LinkSpeedMbps *int    `json:"link_speed_mbps"`

	Network *wireNetwork       `json:"network"`
	Phases  []wirePhase        `json:"phases"`
	Latency []wireLatencyProbe `json:"latency"`
}

// wirePhase is one half of a speed test. direction is download or upload.
// outcome is complete, short, start_error, not_started or unknown.
type wirePhase struct {
	Direction        string `json:"direction"`
	Outcome          string `json:"outcome"`
	StartOffsetUS    int64  `json:"start_offset_us"`
	SetupEndOffsetUS *int64 `json:"setup_end_offset_us"`
	EndOffsetUS      *int64 `json:"end_offset_us"`
	ElapsedUS        *int64 `json:"elapsed_us"`
	SampleCount      int    `json:"sample_count"`
	Truncated        bool   `json:"truncated"`
}

// wireLatencyProbe is one ping sent around or during a speed test. phase is
// before, download, between, upload or after. The rest is as wireProbe, with
// seq running per target across the scan.
type wireLatencyProbe struct {
	Phase string `json:"phase"`
	wireProbe
}

// Each closed set below is the whole of what its field may say on the wire.
// A word outside its set is sent as unknown, never as it stands.

func wireTarget(r TargetRole) (string, bool) {
	switch r {
	case TargetRouter, TargetCloudflare, TargetGoogle:
		return string(r), true
	}
	return "", false
}

func wireLookupName(name string) (string, bool) {
	switch name {
	case "cloudflare.com", "google.com":
		return name, true
	}
	return "", false
}

func wireProbeOutcome(o ProbeOutcome) string {
	switch o {
	case ProbeReply, ProbeTimeout, ProbeSendError, ProbeSocketError:
		return string(o)
	}
	return string(ProbeUnknown)
}

// wireProbeError is the kernel's reason, which only a packet that never left
// the box has.
func wireProbeError(o ProbeOutcome, e ProbeError) *string {
	if o != ProbeSendError && o != ProbeSocketError {
		return nil
	}
	switch e {
	case ProbeErrNone:
		return nil
	case ProbeErrNetworkUnreachable, ProbeErrHostUnreachable, ProbeErrPermission:
		s := string(e)
		return &s
	}
	s := string(ProbeErrOther)
	return &s
}

func wireLookupOutcome(o LookupOutcome) string {
	switch o {
	case LookupResolved, LookupNoAddresses, LookupNotFound, LookupTimeout, LookupTemporary, LookupError:
		return string(o)
	}
	return string(LookupUnknown)
}

func wireStatus(s ReadStatus) string {
	switch s {
	case ReadOK, ReadAbsent, ReadUnavailable, ReadError, ReadAmbiguous:
		return string(s)
	}
	// An unset status is a reading that was not made.
	return string(ReadUnavailable)
}

func wireWord(v *string, allowed ...string) *string {
	if v == nil {
		return nil
	}
	for _, a := range allowed {
		if *v == a {
			return &a
		}
	}
	unknown := "unknown"
	return &unknown
}

func wirePhaseOutcome(o PhaseOutcome) string {
	switch o {
	case PhaseComplete, PhaseShort, PhaseStartError, PhaseNotStarted:
		return string(o)
	}
	return string(PhaseUnknown)
}

// wireProbeOf returns false for a probe that cannot be sent: one whose
// target is outside the allowlist.
func wireProbeOf(p Probe) (wireProbe, bool) {
	target, ok := wireTarget(p.Role)
	if !ok {
		return wireProbe{}, false
	}
	w := wireProbe{
		Target:   target,
		Sequence: p.Sequence,
		OffsetUS: p.OffsetUS,
		Outcome:  wireProbeOutcome(p.Outcome),
		Error:    wireProbeError(p.Outcome, p.Error),
	}
	// A round-trip time belongs to a reply and to nothing else.
	if p.Outcome == ProbeReply && p.RTTUS != nil && *p.RTTUS >= 0 {
		w.RTTUS = p.RTTUS
	}
	return w, true
}

func wireLookupOf(l Lookup) (wireLookup, bool) {
	name, ok := wireLookupName(l.Name)
	if !ok {
		return wireLookup{}, false
	}
	return wireLookup{
		Name:         name,
		OffsetUS:     l.OffsetUS,
		DurationUS:   l.DurationUS,
		Outcome:      wireLookupOutcome(l.Outcome),
		AddressCount: l.AddressCount,
	}, true
}

func wireNetworkOf(n *NetworkState) *wireNetwork {
	if n == nil {
		return nil
	}
	return &wireNetwork{
		OffsetUS:        n.OffsetUS,
		InterfaceStatus: wireStatus(n.InterfaceStatus),
		LinkStatus:      wireStatus(n.LinkStatus),
		Carrier:         n.Carrier,
		OperState:       wireWord(n.OperState, "up", "down", "dormant", "lowerlayerdown", "notpresent", "testing"),
		SpeedMbps:       wireLinkSpeed(n.SpeedMbps),
		Duplex:          wireWord(n.Duplex, "full", "half"),
		CarrierChanges:  n.CarrierChanges,
		MTU:             n.MTU,
		CountersStatus:  wireStatus(n.CountersStatus),
		RxErrors:        n.RxErrors,
		TxErrors:        n.TxErrors,
		RxDropped:       n.RxDropped,
		TxDropped:       n.TxDropped,
		RxCRCErrors:     n.RxCRCErrors,
		AddressStatus:   wireStatus(n.AddressStatus),
		RouteStatus:     wireStatus(n.RouteStatus),
		RouteOnWired:    n.RouteOnWired,
		HasGateway:      n.HasGateway,
	}
}

// wireRoundOf is a round as it leaves the box. Children are never nil, so an
// empty list is sent as [] and not as null.
func wireRoundOf(r Round) wireRound {
	w := wireRound{
		BootID:            r.BootID,
		UptimeUS:          r.UptimeUS,
		At:                r.At.UTC().Format(timeFormat),
		ClockSynchronized: r.ClockSynchronized,
		Version:           r.Version,
		DurationUS:        r.DurationUS,
		ProbeCount:        r.ProbeCount,
		ProbeIntervalUS:   r.ProbeIntervalUS,
		ProbeTimeoutUS:    r.ProbeTimeoutUS,
		Network:           wireNetworkOf(r.Network),
		Probes:            []wireProbe{},
		Lookups:           []wireLookup{},
	}
	for _, p := range r.Probes {
		if wp, ok := wireProbeOf(p); ok {
			w.Probes = append(w.Probes, wp)
		}
	}
	for _, l := range r.Lookups {
		if wl, ok := wireLookupOf(l); ok {
			w.Lookups = append(w.Lookups, wl)
		}
	}
	return w
}

func wirePhaseOf(p ScanPhase) (wirePhase, bool) {
	if p.Direction != DirectionDownload && p.Direction != DirectionUpload {
		return wirePhase{}, false
	}
	return wirePhase{
		Direction:        string(p.Direction),
		Outcome:          wirePhaseOutcome(p.Outcome),
		StartOffsetUS:    p.StartOffsetUS,
		SetupEndOffsetUS: p.SetupEndOffsetUS,
		EndOffsetUS:      p.EndOffsetUS,
		ElapsedUS:        p.ElapsedUS,
		SampleCount:      p.SampleCount,
		Truncated:        p.Truncated,
	}, true
}

func wireLatencyProbeOf(p LatencyProbe) (wireLatencyProbe, bool) {
	switch p.Phase {
	case LatencyBefore, LatencyDownload, LatencyBetween, LatencyUpload, LatencyAfter:
	default:
		return wireLatencyProbe{}, false
	}
	wp, ok := wireProbeOf(p.Probe)
	if !ok {
		return wireLatencyProbe{}, false
	}
	return wireLatencyProbe{Phase: string(p.Phase), wireProbe: wp}, true
}

// wireEvidenceOf fills a scan's nested evidence and its place in the boot.
// The caller sets the summary, times and link fields.
func wireEvidenceOf(w *wireScan, e ScanEvidence) {
	w.BootID = e.BootID
	w.UptimeUS = e.UptimeUS
	w.ClockSynchronized = e.ClockSynchronized
	w.DurationUS = e.DurationUS
	w.Network = wireNetworkOf(e.Network)
	w.Phases = []wirePhase{}
	w.Latency = []wireLatencyProbe{}
	for _, p := range e.Phases {
		if wp, ok := wirePhaseOf(p); ok {
			w.Phases = append(w.Phases, wp)
		}
	}
	for _, p := range e.Latency {
		if wp, ok := wireLatencyProbeOf(p); ok {
			w.Latency = append(w.Latency, wp)
		}
	}
}

func wireStoredRoundOf(r storedRound) wireRound {
	w := wireRoundOf(r.Round)
	w.id = r.ID
	return w
}

// wireScanOf is a scan as it leaves the box: M-Lab's numbers, the link's
// type and speed, and the evidence, without the server, the addresses, the
// test ids, the error or the samples.
func wireScanOf(s storedScan) wireScan {
	w := wireScan{
		id:                     s.ID,
		StartedAt:              s.StartedAt.UTC().Format(timeFormat),
		CompletedAt:            s.CompletedAt.UTC().Format(timeFormat),
		Version:                s.Version,
		Passed:                 s.Passed,
		DownloadThroughput:     wireMetric(s.DownloadThroughput),
		DownloadLatency:        wireMetric(s.DownloadLatency),
		DownloadRetransmission: wireMetric(s.DownloadRetransmission),
		UploadThroughput:       wireMetric(s.UploadThroughput),
		UploadLatency:          wireMetric(s.UploadLatency),
		LinkType:               wireLinkType(s.Type),
		LinkSpeedMbps:          wireLinkSpeed(s.SpeedMbps),
	}
	wireEvidenceOf(&w, s.ScanEvidence)
	return w
}

// wireMetric is null for a number JSON cannot carry or the server refuses.
func wireMetric(v *float64) *float64 {
	if v == nil || math.IsNaN(*v) || math.IsInf(*v, 0) || *v < 0 {
		return nil
	}
	return v
}

func wireLinkType(v *string) *string {
	if v == nil || *v == "" {
		return nil
	}
	out := "other"
	switch strings.ToLower(strings.TrimSpace(*v)) {
	case "ethernet":
		out = "ethernet"
	case "wifi", "wlan":
		out = "wifi"
	}
	return &out
}

func wireLinkSpeed(v *int) *int {
	if v == nil || *v < 0 || *v > maxLinkSpeedMbps {
		return nil
	}
	return v
}
