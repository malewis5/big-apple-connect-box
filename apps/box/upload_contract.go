package main

import (
	"math"
	"strings"
)

// The wire contract of POST /api/v1/ingest, schema 1.
//
// A batch holds parents, each with its children nested inside it: a round
// with its probes, DNS, HTTPS and network reading; a scan with its phases and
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
	HTTPS   []HTTPSCheck `json:"https_checks,omitempty"`
}

// wireProbe is one packet. target is router, 1.1.1.1 or 8.8.8.8. outcome is
// reply, timeout, send_error, socket_error or unknown. error is null or
// network_unreachable, host_unreachable, permission or other.
type wireProbe struct {
	Target   TargetRole   `json:"target"`
	Sequence int          `json:"seq"`
	OffsetUS int64        `json:"offset_us"`
	Outcome  ProbeOutcome `json:"outcome"`
	Error    *ProbeError  `json:"error"`
	RTTUS    *int64       `json:"rtt_us"`
}

// wireLookup is one name lookup. name is cloudflare.com or google.com.
// outcome is resolved, no_addresses, not_found, timeout, temporary, error or
// unknown.
type wireLookup struct {
	Name         string        `json:"name"`
	OffsetUS     int64         `json:"offset_us"`
	DurationUS   int64         `json:"duration_us"`
	Outcome      LookupOutcome `json:"outcome"`
	AddressCount *int          `json:"address_count"`
}

// wireNetwork is a network reading without its names and addresses. Each
// status is ok, absent, unavailable, read_error or ambiguous. oper_state is
// up, down, dormant, lowerlayerdown, notpresent, testing or unknown. duplex
// is full, half or unknown.
type wireNetwork struct {
	OffsetUS int64 `json:"offset_us"`

	InterfaceStatus ReadStatus `json:"interface_status"`

	LinkStatus     ReadStatus `json:"link_status"`
	Carrier        *bool      `json:"carrier"`
	OperState      *string    `json:"oper_state"`
	SpeedMbps      *int       `json:"speed_mbps"`
	Duplex         *string    `json:"duplex"`
	CarrierChanges *int64     `json:"carrier_changes"`
	MTU            *int       `json:"mtu"`

	CountersStatus ReadStatus `json:"counters_status"`
	RxErrors       *int64     `json:"rx_errors"`
	TxErrors       *int64     `json:"tx_errors"`
	RxDropped      *int64     `json:"rx_dropped"`
	TxDropped      *int64     `json:"tx_dropped"`
	RxCRCErrors    *int64     `json:"rx_crc_errors"`

	AddressStatus ReadStatus `json:"address_status"`

	RouteStatus  ReadStatus `json:"route_status"`
	RouteOnWired *bool      `json:"route_on_wired"`
	HasGateway   *bool      `json:"has_gateway"`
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
	Direction        Direction    `json:"direction"`
	Outcome          PhaseOutcome `json:"outcome"`
	StartOffsetUS    int64        `json:"start_offset_us"`
	SetupEndOffsetUS *int64       `json:"setup_end_offset_us"`
	EndOffsetUS      *int64       `json:"end_offset_us"`
	ElapsedUS        *int64       `json:"elapsed_us"`
	SampleCount      int          `json:"sample_count"`
	Truncated        bool         `json:"truncated"`
}

// wireLatencyProbe is one ping sent around or during a speed test. phase is
// before, download, between, upload or after. The rest is as wireProbe, with
// seq running per target across the scan.
type wireLatencyProbe struct {
	Phase LatencyPhase `json:"phase"`
	wireProbe
}

// The SQLite projection reads directly into these allowlisted fields. Check
// their values too: omit children with an unknown identity, and never pass
// through an unrecognized word from a local database.
func (p *wireProbe) sanitize() bool {
	switch p.Target {
	case TargetRouter, TargetCloudflare, TargetGoogle:
	default:
		return false
	}
	switch p.Outcome {
	case ProbeReply, ProbeTimeout, ProbeSendError, ProbeSocketError:
	default:
		p.Outcome = ProbeUnknown
	}
	if p.Outcome != ProbeReply || (p.RTTUS != nil && *p.RTTUS < 0) {
		p.RTTUS = nil
	}
	if p.Outcome != ProbeSendError && p.Outcome != ProbeSocketError {
		p.Error = nil
	} else if p.Error != nil {
		switch *p.Error {
		case ProbeErrNone:
			p.Error = nil
		case ProbeErrNetworkUnreachable, ProbeErrHostUnreachable, ProbeErrPermission:
		default:
			p.Error = new(ProbeErrOther)
		}
	}
	return true
}

func (l *wireLookup) sanitize() bool {
	if l.Name != "cloudflare.com" && l.Name != "google.com" {
		return false
	}
	switch l.Outcome {
	case LookupResolved, LookupNoAddresses, LookupNotFound, LookupTimeout, LookupTemporary, LookupError:
	default:
		l.Outcome = LookupUnknown
	}
	return true
}

func (c HTTPSCheck) uploadable() bool {
	if c.Target != "cloudflare" && c.Target != "google" {
		return false
	}
	if c.FailureStage == nil {
		return true
	}
	switch *c.FailureStage {
	case "dns", "tcp", "tls", "http", "status":
		return true
	}
	return false
}

func wireStatus(s ReadStatus) ReadStatus {
	switch s {
	case ReadOK, ReadAbsent, ReadUnavailable, ReadError, ReadAmbiguous:
		return s
	}
	return ReadUnavailable
}

func (n *wireNetwork) sanitize() {
	n.InterfaceStatus = wireStatus(n.InterfaceStatus)
	n.LinkStatus = wireStatus(n.LinkStatus)
	n.CountersStatus = wireStatus(n.CountersStatus)
	n.AddressStatus = wireStatus(n.AddressStatus)
	n.RouteStatus = wireStatus(n.RouteStatus)
	n.OperState = operState(n.OperState)
	n.Duplex = duplex(n.Duplex)
	n.SpeedMbps = wireLinkSpeed(n.SpeedMbps)
}

func (p *wirePhase) sanitize() bool {
	if p.Direction != DirectionDownload && p.Direction != DirectionUpload {
		return false
	}
	switch p.Outcome {
	case PhaseComplete, PhaseShort, PhaseStartError, PhaseNotStarted:
	default:
		p.Outcome = PhaseUnknown
	}
	return true
}

func (p *wireLatencyProbe) sanitize() bool {
	switch p.Phase {
	case LatencyBefore, LatencyDownload, LatencyBetween, LatencyUpload, LatencyAfter:
		return p.wireProbe.sanitize()
	}
	return false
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
