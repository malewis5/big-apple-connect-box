package main

import (
	"strconv"
	"strings"
)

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
	_, iface := defaultRoute(h.Run("ip", "route", "show", "default"))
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

// defaultRoute reads the first default route's gateway and interface from
// `ip route show default`:
//
//	default via 192.168.0.1 dev eth0 proto dhcp src 192.168.0.105 metric 100
//
// Either value is "" when the route omits it or there is no default route.
func defaultRoute(output string) (router, iface string) {
	for _, line := range strings.Split(output, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 || f[0] != "default" {
			continue
		}
		for i := 1; i+1 < len(f); i++ {
			switch f[i] {
			case "via":
				if router == "" {
					router = f[i+1]
				}
			case "dev":
				if iface == "" {
					iface = f[i+1]
				}
			}
		}
		if router != "" || iface != "" {
			return router, iface
		}
	}
	return "", ""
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
