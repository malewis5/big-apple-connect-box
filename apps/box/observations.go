package main

import (
	"strings"
	"time"
	"unicode/utf8"
)

// Shared observation types for wired diagnostics. They are what the
// collectors produce, what the store saves and what the uploader reads.
//
// Units and clocks, everywhere in this file:
//
//   - A field ending in US is an int64 count of microseconds.
//   - UptimeUS is the kernel's time since the box started, read once when the
//     parent (a round or a scan) begins. With BootID it is the parent's key.
//   - An OffsetUS is measured on Go's monotonic clock from the moment the
//     parent's stamp was read: h.Now().Sub(start).Microseconds(). It is never
//     the difference of two wall-clock times.
//   - At is the box's wall clock at that same moment, kept as read. It is
//     never corrected afterwards; ClockSynchronized says whether to trust it.
//
// Uncertainty: a nil pointer is a value that was not observed. Zero is an
// observed zero. Where absence is ambiguous a ReadStatus says which kind it
// is. Nothing here is a conclusion: loss, jitter, counter deltas and outages
// are worked out from these rows later.

// Bounds on the children of one parent. A collector stops at the bound and
// says so (ScanPhase.Truncated); the store and the uploader refuse more.
const (
	maxProbesPerRound       = 32   // 3 targets x 5 packets is 15
	maxLookupsPerRound      = 8    // 2 names today
	maxLatencyProbesPerScan = 600  // 3 targets, one a second, for a scan's longest run
	maxSamplesPerScan       = 2048 // NDT7 measurements kept locally, both directions
	maxDetailBytes          = 200  // local-only error text
)

// Keep local errors within the storage bound without splitting a character.
func boundedDetail(s string) string {
	s = strings.ToValidUTF8(s, "?")
	if len(s) > maxDetailBytes {
		s = s[:maxDetailBytes]
		for !utf8.ValidString(s) {
			s = s[:len(s)-1]
		}
	}
	return s
}

// The schedule of a round's bursts. A round records the values it used, so
// rounds from two builds can be compared.
const (
	probesPerTarget = 5
	probeInterval   = 500 * time.Millisecond
	probeTimeout    = 2 * time.Second
)

// A RoundStamp is the state of the box when a round or a scan began.
type RoundStamp struct {
	At                time.Time // the box's wall clock
	ClockSynchronized bool      // whether the time service had set that clock since start-up
	BootID            string    // the kernel's id for this start-up
	UptimeUS          int64     // microseconds since the box started
	Version           string    // the build of this program
}

// A Round is one minute's pings, DNS and HTTPS checks and one snapshot of
// the network and the box itself. It is saved whole or not at all.
type Round struct {
	RoundStamp
	DurationUS int64 // from the stamp to the last observation

	// The burst schedule this round used.
	ProbeCount      int   // packets planned per target
	ProbeIntervalUS int64 // planned gap between a target's packets
	ProbeTimeoutUS  int64 // how long each packet waited for its reply

	Probes  []Probe
	Lookups []Lookup
	HTTPS   []HTTPSCheck
	Network *NetworkState // nil when the reading was not attempted
	Device  *DeviceHealth // nil when the reading was not attempted; never uploaded
}

// HTTPSCheck is also the complete wire allowlist. No addresses, response
// content, headers, certificate details or free-text errors are recorded.
// TTFB is measured from request start, including connection setup.
type HTTPSCheck struct {
	Target       string  `json:"target"`
	OffsetUS     int64   `json:"offset_us"`
	DurationUS   int64   `json:"duration_us"`
	DNSUS        *int64  `json:"dns_us"`
	TCPUS        *int64  `json:"tcp_us"`
	TLSUS        *int64  `json:"tls_us"`
	TTFBUS       *int64  `json:"ttfb_us"`
	Status       *int    `json:"status"`
	FailureStage *string `json:"failure_stage"` // nil only for the expected HTTP 204
	TimedOut     bool    `json:"timed_out"`
}

// A TargetRole says what a ping was aimed at. It is the only form of the
// target that leaves the box.
type TargetRole string

const (
	TargetRouter     TargetRole = "router"
	TargetCloudflare TargetRole = "1.1.1.1"
	TargetGoogle     TargetRole = "8.8.8.8"
)

// A ProbeOutcome is what one echo request directly came to.
type ProbeOutcome string

const (
	ProbeReply       ProbeOutcome = "reply"        // the target's reply arrived before the deadline
	ProbeTimeout     ProbeOutcome = "timeout"      // sent; no reply before the deadline
	ProbeSendError   ProbeOutcome = "send_error"   // the kernel refused to send it: not packet loss
	ProbeSocketError ProbeOutcome = "socket_error" // no socket could be opened: nothing was sent
	ProbeUnknown     ProbeOutcome = "unknown"      // none of the above could be established
)

// A ProbeError is the kernel's reason for a send or socket error, taken from
// the error's type (errors.Is on the errno), never from its text.
type ProbeError string

const (
	ProbeErrNone               ProbeError = ""
	ProbeErrNetworkUnreachable ProbeError = "network_unreachable" // ENETUNREACH
	ProbeErrHostUnreachable    ProbeError = "host_unreachable"    // EHOSTUNREACH
	ProbeErrPermission         ProbeError = "permission"          // EACCES, EPERM
	ProbeErrOther              ProbeError = "other"
)

// A Probe is one echo request and what came of it. One packet, one Probe.
type Probe struct {
	Role     TargetRole
	Target   string // the address pinged; local only
	Sequence int    // from 1, per target within the parent
	OffsetUS int64  // when the send was attempted
	Outcome  ProbeOutcome
	Error    ProbeError // set with send_error and socket_error
	RTTUS    *int64     // the reply's round-trip time; nil unless Outcome is reply
	Detail   string     // the error's text, cut to maxDetailBytes; local only
}

// A LookupOutcome is what the resolver directly reported.
type LookupOutcome string

const (
	LookupResolved    LookupOutcome = "resolved"     // at least one address
	LookupNoAddresses LookupOutcome = "no_addresses" // answered without error and without addresses
	LookupNotFound    LookupOutcome = "not_found"    // net.DNSError.IsNotFound
	LookupTimeout     LookupOutcome = "timeout"      // the deadline passed
	LookupTemporary   LookupOutcome = "temporary"    // net.DNSError.IsTemporary, not a timeout
	LookupError       LookupOutcome = "error"        // any other error
	LookupUnknown     LookupOutcome = "unknown"
)

// A Lookup is one name lookup through the box's configured resolver.
type Lookup struct {
	Name         string
	OffsetUS     int64 // when the lookup started
	DurationUS   int64 // how long it took, whether or not it resolved
	Outcome      LookupOutcome
	AddressCount *int   // addresses returned, A and AAAA together; nil when the lookup failed
	Nameservers  string // comma-separated, from /etc/resolv.conf; local only
	Detail       string // the error's text, cut to maxDetailBytes; local only
}

// A ReadStatus says how a local read went, so a missing value is not
// mistaken for another kind of missing.
type ReadStatus string

const (
	ReadOK          ReadStatus = "ok"          // read; the values beside it are as reported
	ReadAbsent      ReadStatus = "absent"      // the source was read and the thing is not there
	ReadUnavailable ReadStatus = "unavailable" // this system has no such source
	ReadError       ReadStatus = "read_error"  // the source exists and could not be read or parsed
	ReadAmbiguous   ReadStatus = "ambiguous"   // more than one candidate; none was chosen
)

// A NetworkState is one reading of the wired interface and of the box's
// address and default route. The wired interface is found on its own, not
// through the default route, so it is read with the cable out.
//
// Each group has one status. Within a group read as ok, a nil field is one
// the kernel did not report.
type NetworkState struct {
	OffsetUS int64 // when the reading began

	// The wired interface. absent: the box has none. ambiguous: several.
	InterfaceStatus ReadStatus
	Interface       *string // its name; local only

	// Link, from /sys/class/net/<interface>.
	LinkStatus     ReadStatus
	Carrier        *bool
	OperState      *string // the kernel's word: up, down, dormant, lowerlayerdown, notpresent, testing, unknown
	SpeedMbps      *int    // nil when the kernel reports none or -1
	Duplex         *string // full, half or unknown
	CarrierChanges *int64  // cumulative
	MTU            *int

	// Counters, cumulative since the interface came up, exactly as reported.
	// They reset; nothing here is a rate or a difference.
	CountersStatus ReadStatus
	RxErrors       *int64
	TxErrors       *int64
	RxDropped      *int64
	TxDropped      *int64
	RxCRCErrors    *int64
	RxBytes        *int64 // traffic volume; local only
	TxBytes        *int64 // local only
	RxPackets      *int64 // local only
	TxPackets      *int64 // local only

	// The wired interface's IPv4 address. absent: it has none.
	AddressStatus ReadStatus
	IPv4          *string // local only
	PrefixLen     *int    // local only

	// The default route. absent: the table was read and has none.
	RouteStatus    ReadStatus
	RouteInterface *string // local only
	RouteOnWired   *bool   // whether the route leaves by the wired interface
	HasGateway     *bool   // false: a route without a gateway, so no router to ping
	Gateway        *string // local only
}

// A DeviceHealth is one reading of the box itself. It stays on the box.
type DeviceHealth struct {
	OffsetUS int64 // when the reading began

	TempStatus    ReadStatus
	CPUTempMilliC *int // thousandths of a degree Celsius

	LoadStatus ReadStatus
	Load1      *float64 // one-minute load average; not CPU use

	MemoryStatus   ReadStatus
	MemAvailableKB *int64

	// PowerSource names what PowerValue is, such as hwmon_in0_lcrit_alarm.
	// An alarm bit is not the firmware's full throttling mask.
	PowerStatus ReadStatus
	PowerSource string
	PowerValue  *int64
}

// A Direction is one half of a speed test.
type Direction string

const (
	DirectionDownload Direction = "download"
	DirectionUpload   Direction = "upload"
)

// A PhaseOutcome is how one half of a speed test ended.
type PhaseOutcome string

const (
	PhaseComplete   PhaseOutcome = "complete"    // ran at least minDuration
	PhaseShort      PhaseOutcome = "short"       // started and stopped early
	PhaseStartError PhaseOutcome = "start_error" // could not start
	PhaseNotStarted PhaseOutcome = "not_started" // never attempted, such as after the scan's deadline
	PhaseUnknown    PhaseOutcome = "unknown"
)

// A ScanPhase is the evidence for one half of a speed test, kept even when
// the other half failed.
type ScanPhase struct {
	Direction        Direction
	Outcome          PhaseOutcome
	StartOffsetUS    int64  // when the start was attempted
	SetupEndOffsetUS *int64 // when Start returned, including failures; nil when not attempted
	EndOffsetUS      *int64 // when its stream ended; nil when it never started
	ElapsedUS        *int64 // receiver counter: client AppInfo for download, server TCPInfo for upload
	Bytes            *int64 // the bytes that counter goes with; local only
	SampleCount      int    // samples seen, kept or not
	Truncated        bool   // samples past the bound were dropped
	Detail           string // the error's text, cut to maxDetailBytes; local only
}

// Start returns an open stream or an error. Only a stream has an end.
// Keep its start as a derived value for the local scan_phases column.
func (p ScanPhase) streamStartUS() *int64 {
	if p.EndOffsetUS == nil {
		return nil
	}
	return p.SetupEndOffsetUS
}

// A SampleSource is which side of the test reported a sample.
type SampleSource string

const (
	SourceClient SampleSource = "client"
	SourceServer SampleSource = "server"
)

// A ScanSample is the numbers of one NDT7 measurement. Samples stay on the
// box. A field the measurement did not carry is nil.
type ScanSample struct {
	Direction Direction
	Source    SampleSource
	Sequence  int   // from 1, per direction
	OffsetUS  int64 // when the box received it

	ElapsedUS *int64 // AppInfo if present, except server upload prefers TCPInfo; otherwise TCPInfo
	NumBytes  *int64 // AppInfo.NumBytes

	// TCPInfo, in the kernel's units: microseconds and bytes.
	RTTUS         *int64
	MinRTTUS      *int64
	RTTVarUS      *int64
	BytesSent     *int64
	BytesReceived *int64
	BytesAcked    *int64
	BytesRetrans  *int64
}

// A LatencyPhase is where in a scan a loaded-latency ping was sent.
type LatencyPhase string

const (
	LatencyBefore   LatencyPhase = "before"   // before the download starts
	LatencyDownload LatencyPhase = "download" // while the download runs
	LatencyBetween  LatencyPhase = "between"  // after the download, before the upload
	LatencyUpload   LatencyPhase = "upload"   // while the upload runs
	LatencyAfter    LatencyPhase = "after"    // after the upload ends
)

// A LatencyProbe is one ping sent around or during a speed test. Its
// Sequence runs from 1 per target across the whole scan and its OffsetUS is
// from the scan's stamp. It is never a vote in a round.
type LatencyProbe struct {
	Phase LatencyPhase
	Probe
}

// ScanEvidence is what a scan records beside M-Lab's summary: where it sits
// in the boot, each half's evidence, the measurements, and the pings sent
// around it. Scan embeds it.
type ScanEvidence struct {
	ClockSynchronized bool
	BootID            string
	UptimeUS          int64 // at StartedAt
	DurationUS        int64 // from StartedAt to CompletedAt, on the monotonic clock

	// Planned latency probe schedule, local only. Probe offsets are actual sends.
	LatencyIntervalUS *int64
	LatencyTimeoutUS  *int64
	LatencyBeforeUS   *int64
	LatencyAfterUS    *int64

	Phases  []ScanPhase    // download, then upload
	Samples []ScanSample   // local only
	Latency []LatencyProbe // at most maxLatencyProbesPerScan
	Network *NetworkState  // read before the test; nil when not attempted
}
