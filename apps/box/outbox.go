package main

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// These types deliberately do not embed Scan, Ping, DNSLookup or Link. New
// local measurements are private unless a field is explicitly added here.
type batch interface {
	errorKind() string
	kind() string
}
type sharedScan struct {
	Schema                 int      `json:"schema"`
	Kind                   string   `json:"kind"`
	StartedAt              string   `json:"started_at"`
	CompletedAt            string   `json:"completed_at"`
	Version                string   `json:"version"`
	Passed                 bool     `json:"passed"`
	ErrorKind              string   `json:"error_kind"`
	ServerFQDN             *string  `json:"server_fqdn"`
	DownloadThroughput     *float64 `json:"download_throughput"`
	DownloadLatency        *float64 `json:"download_latency"`
	DownloadRetransmission *float64 `json:"download_retransmission"`
	UploadThroughput       *float64 `json:"upload_throughput"`
	UploadLatency          *float64 `json:"upload_latency"`
	LinkType               *string  `json:"link_type"`
	LinkSpeedMbps          *int     `json:"link_speed_mbps"`
}

func (s sharedScan) kind() string      { return s.Kind }
func (s sharedScan) errorKind() string { return s.ErrorKind }

// A numeric address is not a server name, even if the client supplied it as
// one. Ignore strings that aren't public DNS names (ports, paths, messages).
var dnsName = regexp.MustCompile(`(?i)^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])?$`)

func scanBatch(s Scan) sharedScan {
	kind := "none"
	if !s.Passed {
		kind = "scan"
	}
	name := s.ServerFQDN
	if name != nil {
		fqdn := strings.TrimSuffix(*name, ".")
		if net.ParseIP(fqdn) != nil || !dnsName.MatchString(fqdn) {
			name = nil
		}
	}
	link := s.Type
	if link != nil {
		switch *link {
		case "ethernet", "wifi", "bridge", "vlan", "bond", "wwan", "tun":
		default:
			link = text("other")
		}
	}
	return sharedScan{
		Schema: 1, Kind: "scan", Version: s.Version, Passed: s.Passed, ErrorKind: kind,
		StartedAt: s.StartedAt.UTC().Format(timeFormat), CompletedAt: s.CompletedAt.UTC().Format(timeFormat),
		ServerFQDN: name, LinkType: link, LinkSpeedMbps: s.SpeedMbps,
		DownloadThroughput: s.DownloadThroughput, DownloadLatency: s.DownloadLatency, DownloadRetransmission: s.DownloadRetransmission,
		UploadThroughput: s.UploadThroughput, UploadLatency: s.UploadLatency,
	}
}

type sharedPings struct {
	Schema            int      `json:"schema"`
	Kind              string   `json:"kind"`
	At                string   `json:"at"`
	ClockSynchronized bool     `json:"clock_synchronized"`
	UptimeS           int64    `json:"uptime_s"`
	Version           string   `json:"version"`
	RouterOK          bool     `json:"router_ok"`
	RouterRTT         *float64 `json:"router_rtt_ms"`
	InternetOK        bool     `json:"internet_ok"`
	InternetRTT       *float64 `json:"internet_rtt_ms"`
	DNSOK             bool     `json:"dns_ok"`
	DNSRTT            *float64 `json:"dns_rtt_ms"`
}

func (p sharedPings) kind() string { return p.Kind }
func (p sharedPings) errorKind() string {
	if !p.InternetOK {
		return "network"
	}
	if !p.DNSOK {
		return "dns"
	}
	return "none"
}

// A group succeeds when any target replies. Report the fastest reply; do
// not send which router, resolver or public target supplied it.
func pingBatch(pings []Ping, lookups []DNSLookup) sharedPings {
	first := pings[0]
	b := sharedPings{
		Schema: 1, Kind: "pings", Version: first.Version, At: first.At.UTC().Format(timeFormat),
		ClockSynchronized: first.ClockSynchronized, UptimeS: int64(first.Uptime),
	}
	for i, p := range pings {
		if p.Received == 0 {
			continue
		}
		if i < len(pings)-len(internetTargets) {
			b.RouterOK = true
			b.RouterRTT = p.RTT
		} else {
			b.InternetOK = true
			b.InternetRTT = faster(b.InternetRTT, p.RTT)
		}
	}
	for _, d := range lookups {
		if d.Resolved {
			b.DNSOK = true
			b.DNSRTT = faster(b.DNSRTT, d.RTT)
		}
	}
	return b
}
func faster(a, b *float64) *float64 {
	if a == nil || (b != nil && *b < *a) {
		return b
	}
	return a
}

func shareData(dir string) (bool, error) {
	data, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if errors.Is(err, os.ErrNotExist) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	// An omitted setting means true. Malformed content, including an explicit
	// null, must not accidentally enable sharing.
	var cfg map[string]json.RawMessage
	if err := json.Unmarshal(data, &cfg); err != nil {
		return false, err
	}
	if cfg == nil {
		return false, errors.New("invalid sharing config")
	}
	value, ok := cfg["share_data"]
	if !ok {
		return true, nil
	}
	switch string(value) {
	case "true":
		return true, nil
	case "false":
		return false, nil
	}
	return false, errors.New("invalid share_data setting")
}

const maxBatches = 100

func enqueue(dir string, at time.Time, b batch) error {
	share, err := shareData(dir)
	if err != nil {
		return err
	}
	out := filepath.Join(dir, "outbox")
	if !share {
		entries, err := os.ReadDir(out)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, e := range entries {
			if !e.IsDir() && strings.HasSuffix(e.Name(), ".json.gz") {
				if err := removeBatch(out, e.Name()); err != nil {
					return err
				}
			}
		}
		return nil
	}
	// tmpfiles creates this on an installed box. Support standalone runs too.
	if err := os.Mkdir(out, 0770); err == nil {
		if err := os.Chmod(out, 0770); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrExist) {
		return err
	}
	entries, err := os.ReadDir(out)
	if err != nil {
		return err
	}
	type file struct {
		ms   int64
		name string
	}
	ms := at.UnixMilli()
	name := fmt.Sprintf("%d-%s.json.gz", ms, b.kind())
	var files []file
	occupied := make(map[string]bool, len(entries))
	for _, e := range entries {
		occupied[e.Name()] = true
		if !e.Type().IsRegular() {
			continue
		}
		stem, ok := strings.CutSuffix(e.Name(), ".json.gz")
		if !ok {
			continue
		}
		pos := strings.LastIndexByte(stem, '-')
		if pos < 0 || (stem[pos+1:] != "pings" && stem[pos+1:] != "scan") {
			continue
		}
		ms, err := strconv.ParseInt(stem[:pos], 10, 64)
		if err == nil {
			files = append(files, file{ms, e.Name()})
		}
	}
	// Two rounds can share a wall-clock millisecond after a clock reset.
	for occupied[name] {
		ms++
		name = fmt.Sprintf("%d-%s.json.gz", ms, b.kind())
	}
	sort.SliceStable(files, func(i, j int) bool { return files[i].ms < files[j].ms })
	// Reserve one place for the observation we just made, even when every
	// older batch was stamped by a clock that was years ahead.
	for _, f := range files[:max(0, len(files)-(maxBatches-1))] {
		if err := removeBatch(out, f.name); err != nil {
			return err
		}
	}
	return atomicFile(dir, filepath.Join(out, name), 0660, func(w io.Writer) error {
		gz := gzip.NewWriter(w)
		return errors.Join(json.NewEncoder(gz).Encode(b), gz.Close())
	})
}

func removeBatch(out, name string) error {
	err := os.Remove(filepath.Join(out, name))
	if errors.Is(err, os.ErrNotExist) {
		return nil // the uploader already drained it
	}
	return err
}
