package main

import (
	"encoding/binary"
	"net/netip"
	"strconv"
	"strings"
)

// The kernel's table of IPv4 routes, one to a line.
const routePath = "/proc/net/route"

// Link describes how the box is connected to the router on its default route:
// the interface name, whether it is wired Ethernet or Wi-Fi, and the link's
// negotiated speed in Mbit/s when the kernel reports one.
//
// Any field the kernel does not report is nil, so an unknown value is never
// stored as empty or zero.
type Link struct {
	Interface *string
	Type      *string
	SpeedMbps *int
}

// readLink inspects the box's default route and its /sys/class/net files to
// find how the box reaches the router.
func readLink(h host) Link {
	_, iface := defaultRoute(h)
	if iface == "" {
		return Link{}
	}
	link := Link{Interface: text(iface)}
	device := "/sys/class/net/" + iface

	if uevent, err := h.ReadFile(device + "/uevent"); err == nil {
		if devtype := parseDevtype(uevent); devtype != "" {
			if devtype == "wlan" {
				link.Type = text("wifi")
			} else {
				link.Type = text(devtype)
			}
		}
	}

	// On Linux, a wired Ethernet interface has no DEVTYPE in uevent and
	// exposes its negotiated rate in Mbit/s in /sys/class/net/<iface>/speed
	// (or -1 when the link speed is unknown/down).
	if rawSpeed, err := h.ReadFile(device + "/speed"); err == nil {
		if link.Type == nil {
			link.Type = text("ethernet")
		}
		if mbps, err := strconv.Atoi(strings.TrimSpace(rawSpeed)); err == nil && mbps > 0 {
			link.SpeedMbps = &mbps
		}
	}
	return link
}

// defaultRoute reads the box's default route from the kernel's routing
// table, whose addresses are hex in the box's own byte order:
//
//	Iface  Destination  Gateway   Flags  RefCnt  Use  Metric  Mask      ...
//	eth0   00000000     0100A8C0  0003   0       0    100     00000000  ...
//
// The default route is the one to every address: Destination and Mask are
// both zero. With several, the kernel uses the lowest Metric. A route that
// only turns packets away has "*" for its interface, and is passed over.
// router is "" when the route has no gateway, which the kernel prints as
// zero. Both are "" when there is no default route or the table can't be
// read.
func defaultRoute(h host) (router, iface string) {
	table, _ := h.ReadFile(routePath)
	var lowest int // the metric of the route chosen so far
	for _, line := range strings.Split(table, "\n") {
		f := strings.Fields(line)
		if len(f) < 8 || f[0] == "*" || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		gateway, err1 := strconv.ParseUint(f[2], 16, 32)
		metric, err2 := strconv.Atoi(f[6])
		if err1 != nil || err2 != nil || iface != "" && metric >= lowest {
			continue
		}
		lowest, iface, router = metric, f[0], ""
		if gateway != 0 {
			var address [4]byte
			binary.NativeEndian.PutUint32(address[:], uint32(gateway))
			router = netip.AddrFrom4(address).String()
		}
	}
	return router, iface
}

// parseDevtype reads DEVTYPE=... from a Linux /sys/class/net/<iface>/uevent file.
func parseDevtype(uevent string) string {
	for _, line := range strings.Split(uevent, "\n") {
		if devtype, ok := strings.CutPrefix(strings.TrimSpace(line), "DEVTYPE="); ok {
			return devtype
		}
	}
	return ""
}
