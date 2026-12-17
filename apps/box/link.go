package main

import (
	"errors"
	"io/fs"
	"strconv"
	"strings"
)

const sysClassNetPath = "/sys/class/net/"

// Link describes how the box is connected to the router on its default route:
// the interface name, whether it is known to be wired Ethernet, and the link's
// negotiated speed in Mbit/s when the kernel reports one.
//
// Any field the kernel does not report is nil, so an unknown value is never
// stored as empty or zero.
type Link struct {
	Interface *string
	Type      *string
	SpeedMbps *int
}

// scanLink describes the default route at the same instant as the scan's
// network snapshot. Never attribute the wired speed to an alternate route.
func scanLink(n NetworkState) Link {
	if n.RouteStatus != ReadOK || n.RouteInterface == nil {
		return Link{}
	}
	link := Link{Interface: n.RouteInterface}
	if n.RouteOnWired != nil && *n.RouteOnWired {
		link.Type = text("ethernet")
		link.SpeedMbps = n.SpeedMbps
	}
	return link
}

// parseDevtype reads DEVTYPE=... from a Linux /sys/class/net/<iface>/uevent file.
func parseDevtype(uevent string) string {
	for line := range strings.SplitSeq(uevent, "\n") {
		if devtype, ok := strings.CutPrefix(strings.TrimSpace(line), "DEVTYPE="); ok {
			return devtype
		}
	}
	return ""
}

// findWiredInterface scans /sys/class/net for physical wired Ethernet
// interfaces without consulting the routing table. A candidate must have ARP
// type 1 (Ethernet), a backing /device/uevent (excluding virtual interfaces),
// no DEVTYPE in uevent (excluding wlan, wwan, bridge, vlan, etc.), and no
// wireless sysfs directory.
func findWiredInterface(h host) (ReadStatus, string) {
	names, err := h.ReadDir(strings.TrimSuffix(sysClassNetPath, "/"))
	if err != nil {
		return readFailure(err), ""
	}

	var candidates []string
	var readErr bool
	for _, name := range names {
		if name == "" || name == "lo" || strings.Contains(name, "/") || name == "." || name == ".." {
			continue
		}
		dev := sysClassNetPath + name

		rawType, err := h.ReadFile(dev + "/type")
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				readErr = true
			}
			continue
		}
		if strings.TrimSpace(rawType) != "1" {
			continue
		}

		// Physical interfaces have a backing device entry in sysfs; virtual
		// interfaces (bridges, veth, docker, dummy, tun) do not.
		if _, err := h.ReadFile(dev + "/device/uevent"); err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				readErr = true
			}
			continue
		}

		uevent, err := h.ReadFile(dev + "/uevent")
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				readErr = true
			}
			continue
		}
		if parseDevtype(uevent) != "" {
			continue
		}

		if _, err := h.ReadDir(dev + "/wireless"); err == nil {
			continue
		}

		candidates = append(candidates, name)
	}

	switch len(candidates) {
	case 1:
		return ReadOK, candidates[0]
	case 0:
		if readErr {
			return ReadError, ""
		}
		return ReadAbsent, ""
	default:
		return ReadAmbiguous, ""
	}
}

func readWiredLink(h host, iface string, ns *NetworkState) {
	dev := sysClassNetPath + iface
	// A partial snapshot is still useful. Missing or invalid fields stay nil.
	status := ReadUnavailable
	read := func(name string) (string, bool) {
		raw, err := h.ReadFile(dev + "/" + name)
		if err != nil && readFailure(err) == ReadError {
			status = ReadError
		}
		return strings.TrimSpace(raw), err == nil
	}
	if raw, ok := read("carrier"); ok {
		switch raw {
		case "0", "1":
			ns.Carrier = new(raw == "1")
		default:
			status = ReadError
		}
	}
	if raw, ok := read("operstate"); ok {
		ns.OperState = text(normalizeOperState(raw))
	}
	if raw, ok := read("duplex"); ok {
		ns.Duplex = text(normalizeDuplex(raw))
	}
	if raw, ok := read("carrier_changes"); ok {
		if v, err := parseNonNegInt64(raw); err == nil {
			ns.CarrierChanges = new(v)
		} else {
			status = ReadError
		}
	}
	if raw, ok := read("mtu"); ok {
		if v, err := strconv.Atoi(raw); err == nil && v > 0 {
			ns.MTU = new(v)
		} else {
			status = ReadError
		}
	}
	if raw, ok := read("speed"); ok {
		if mbps, err := strconv.Atoi(raw); err != nil {
			status = ReadError
		} else {
			// Linux reports -1 for an unknown speed on a readable link.
			status = ReadOK
			if mbps > 0 {
				ns.SpeedMbps = new(mbps)
			}
		}
	}
	if ns.Carrier != nil || ns.OperState != nil || ns.Duplex != nil || ns.CarrierChanges != nil || ns.MTU != nil {
		status = ReadOK
	}
	ns.LinkStatus = status
}

func readWiredCounters(h host, iface string, ns *NetworkState) {
	base := sysClassNetPath + iface + "/statistics/"
	fields := []struct {
		file string
		dst  **int64
	}{
		{"rx_errors", &ns.RxErrors},
		{"tx_errors", &ns.TxErrors},
		{"rx_dropped", &ns.RxDropped},
		{"tx_dropped", &ns.TxDropped},
		{"rx_crc_errors", &ns.RxCRCErrors},
		{"rx_bytes", &ns.RxBytes},
		{"tx_bytes", &ns.TxBytes},
		{"rx_packets", &ns.RxPackets},
		{"tx_packets", &ns.TxPackets},
	}

	var anyOK, anyNonNotExistErr bool
	for _, f := range fields {
		raw, err := h.ReadFile(base + f.file)
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				anyNonNotExistErr = true
			}
			continue
		}
		v, err := parseNonNegInt64(raw)
		if err != nil {
			anyNonNotExistErr = true
			continue
		}
		*f.dst = new(v)
		anyOK = true
	}

	switch {
	case anyOK:
		ns.CountersStatus = ReadOK
	case anyNonNotExistErr:
		ns.CountersStatus = ReadError
	default:
		ns.CountersStatus = ReadUnavailable
	}
}

func normalizeOperState(raw string) string {
	switch s := strings.ToLower(strings.TrimSpace(raw)); s {
	case "":
		return ""
	case "up", "down", "dormant", "lowerlayerdown", "notpresent", "testing", "unknown":
		return s
	default:
		return "unknown"
	}
}

func normalizeDuplex(raw string) string {
	switch s := strings.ToLower(strings.TrimSpace(raw)); s {
	case "":
		return ""
	case "full", "half", "unknown":
		return s
	default:
		return "unknown"
	}
}
