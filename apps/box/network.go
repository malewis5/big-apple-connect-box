package main

import (
	"encoding/binary"
	"errors"
	"io/fs"
	"net/netip"
	"strconv"
	"strings"
	"time"
)

// The kernel's table of IPv4 routes, one to a line.
const routePath = "/proc/net/route"

// ipv4AddrReader is an optional capability on host for injecting interface IPv4
// prefixes in tests without touching live network interfaces.
type ipv4AddrReader interface {
	InterfaceIPv4(iface string) ([]netip.Prefix, error)
}

func readInterfaceIPv4(h host, iface string) ([]netip.Prefix, error) {
	if ar, ok := h.(ipv4AddrReader); ok {
		return ar.InterfaceIPv4(iface)
	}
	return nil, fs.ErrNotExist
}

// readNetworkState takes one route-independent snapshot of the wired Ethernet
// interface, its link state and cumulative counters, its IPv4 address, and the
// kernel's default IPv4 route. Failure to read one group never stops the rest.
func readNetworkState(h host, start time.Time) NetworkState {
	ns := NetworkState{
		OffsetUS: h.Now().Sub(start).Microseconds(),
	}

	ifaceStatus, wiredIface := findWiredInterface(h)
	ns.InterfaceStatus = ifaceStatus
	if ifaceStatus == ReadOK {
		ns.Interface = text(wiredIface)
		readWiredLink(h, wiredIface, &ns)
		readWiredCounters(h, wiredIface, &ns)
		readWiredAddress(h, wiredIface, &ns)
	} else {
		// Mirror why no interface-scoped reading was made; a discovery error
		// leaves dependent groups unavailable rather than claiming absent.
		depStatus := ifaceStatus
		if depStatus == ReadError {
			depStatus = ReadUnavailable
		}
		ns.LinkStatus = depStatus
		ns.CountersStatus = depStatus
		ns.AddressStatus = depStatus
	}

	routeStatus, routeIface, gateway, hasGateway := readDefaultRoute(h)
	ns.RouteStatus = routeStatus
	if routeStatus == ReadOK {
		ns.RouteInterface = text(routeIface)
		ns.HasGateway = new(hasGateway)
		if hasGateway {
			ns.Gateway = text(gateway)
		}
		if ifaceStatus == ReadOK {
			ns.RouteOnWired = new(routeIface == wiredIface)
		}
	}

	return ns
}

func readWiredAddress(h host, iface string, ns *NetworkState) {
	prefixes, err := readInterfaceIPv4(h, iface)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			ns.AddressStatus = ReadUnavailable
		} else {
			ns.AddressStatus = ReadError
		}
		return
	}

	var routed, linkLocal []netip.Prefix
	for _, p := range prefixes {
		if !p.IsValid() || !p.Addr().Is4() {
			continue
		}
		if p.Addr().IsLinkLocalUnicast() {
			linkLocal = append(linkLocal, p)
		} else {
			routed = append(routed, p)
		}
	}

	choose := routed
	if len(choose) == 0 {
		choose = linkLocal
	}

	switch len(choose) {
	case 0:
		ns.AddressStatus = ReadAbsent
	case 1:
		ns.AddressStatus = ReadOK
		ns.IPv4 = text(choose[0].Addr().String())
		ns.PrefixLen = new(choose[0].Bits())
	default:
		ns.AddressStatus = ReadAmbiguous
	}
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
	status, iface, router, _ := readDefaultRoute(h)
	if status != ReadOK {
		return "", ""
	}
	return router, iface
}

// readDefaultRoute parses /proc/net/route and distinguishes a missing route
// table, an unreadable or malformed table, a table with no default route, and
// a default route with or without a gateway.
func readDefaultRoute(h host) (status ReadStatus, iface, gateway string, hasGateway bool) {
	table, err := h.ReadFile(routePath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return ReadUnavailable, "", "", false
		}
		return ReadError, "", "", false
	}
	var (
		found    bool
		parseErr bool
		lowest   int // the metric of the route chosen so far
	)
	for line := range strings.SplitSeq(table, "\n") {
		f := strings.Fields(line)
		if len(f) == 0 || f[0] == "Iface" {
			continue
		}
		if len(f) < 8 || f[0] == "*" || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		gw, err1 := strconv.ParseUint(f[2], 16, 32)
		metric, err2 := strconv.Atoi(f[6])
		if err1 != nil || err2 != nil {
			parseErr = true
			continue
		}
		if found && metric >= lowest {
			continue
		}
		found, lowest, iface, gateway, hasGateway = true, metric, f[0], "", false
		if gw != 0 {
			var address [4]byte
			binary.NativeEndian.PutUint32(address[:], uint32(gw))
			gateway = netip.AddrFrom4(address).String()
			hasGateway = true
		}
	}
	if found {
		return ReadOK, iface, gateway, hasGateway
	}
	if parseErr {
		return ReadError, "", "", false
	}
	return ReadAbsent, "", "", false
}
