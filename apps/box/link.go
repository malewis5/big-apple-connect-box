package main

import (
	"errors"
	"io/fs"
	"slices"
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
	names, err := readDirNames(h, sysClassNetPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return ReadUnavailable, ""
		}
		return ReadError, ""
	}
	sorted := slices.Clone(names)
	slices.Sort(sorted)

	var candidates []string
	var readErr bool
	for _, name := range sorted {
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

		if _, err := readDirNames(h, dev+"/wireless"); err == nil {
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
	var anyOK, anyNonNotExistErr bool
	recordErr := func(err error) {
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			anyNonNotExistErr = true
		}
	}

	if raw, err := h.ReadFile(dev + "/carrier"); err == nil {
		switch strings.TrimSpace(raw) {
		case "0":
			ns.Carrier = new(false)
			anyOK = true
		case "1":
			ns.Carrier = new(true)
			anyOK = true
		default:
			anyNonNotExistErr = true
		}
	} else {
		recordErr(err)
	}

	if raw, err := h.ReadFile(dev + "/operstate"); err == nil {
		if state := normalizeOperState(raw); state != "" {
			ns.OperState = text(state)
			anyOK = true
		}
	} else {
		recordErr(err)
	}

	if raw, err := h.ReadFile(dev + "/speed"); err == nil {
		if mbps, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil {
			anyOK = true
			if mbps > 0 {
				ns.SpeedMbps = new(mbps)
			}
		} else {
			anyNonNotExistErr = true
		}
	} else {
		recordErr(err)
	}

	if raw, err := h.ReadFile(dev + "/duplex"); err == nil {
		if d := normalizeDuplex(raw); d != "" {
			ns.Duplex = text(d)
			anyOK = true
		}
	} else {
		recordErr(err)
	}

	if raw, err := h.ReadFile(dev + "/carrier_changes"); err == nil {
		if v, err := parseNonNegInt64(raw); err == nil {
			ns.CarrierChanges = new(v)
			anyOK = true
		} else {
			anyNonNotExistErr = true
		}
	} else {
		recordErr(err)
	}

	if raw, err := h.ReadFile(dev + "/mtu"); err == nil {
		if v, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && v > 0 {
			ns.MTU = new(v)
			anyOK = true
		} else {
			anyNonNotExistErr = true
		}
	} else {
		recordErr(err)
	}

	switch {
	case anyOK:
		ns.LinkStatus = ReadOK
	case anyNonNotExistErr:
		ns.LinkStatus = ReadError
	default:
		ns.LinkStatus = ReadUnavailable
	}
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
