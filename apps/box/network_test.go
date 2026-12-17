package main

import (
	"context"
	"errors"
	"io/fs"
	"net/netip"
	"reflect"
	"testing"
	"time"
)

// obsHost is a self-contained host double for network and device observation
// tests, supporting per-path errors, directories, and interface IPv4 prefixes.
type obsHost struct {
	now      time.Time
	files    map[string]string
	fileErrs map[string]error
	dirs     map[string][]string
	dirErrs  map[string]error
	addrs    map[string][]netip.Prefix
	addrErrs map[string]error
}

func (h *obsHost) Now() time.Time { return h.now }

func (h *obsHost) ReadFile(path string) (string, error) {
	if err, ok := h.fileErrs[path]; ok {
		return "", err
	}
	if content, ok := h.files[path]; ok {
		return content, nil
	}
	return "", fs.ErrNotExist
}

func (h *obsHost) ReadDir(path string) ([]string, error) {
	if err, ok := h.dirErrs[path]; ok {
		return nil, err
	}
	if entries, ok := h.dirs[path]; ok {
		return entries, nil
	}
	return nil, fs.ErrNotExist
}

func (h *obsHost) InterfaceIPv4(iface string) ([]netip.Prefix, error) {
	if err, ok := h.addrErrs[iface]; ok {
		return nil, err
	}
	if prefixes, ok := h.addrs[iface]; ok {
		return prefixes, nil
	}
	return nil, fs.ErrNotExist
}

func (h *obsHost) Ping(_ time.Time, target ProbeTarget, seq int, _ time.Duration) Probe {
	return Probe{Role: target.Role, Target: target.Address, Sequence: seq, Outcome: ProbeUnknown}
}

func (h *obsHost) Lookup(_ context.Context, _ string) ([]string, time.Duration, error) {
	return nil, 0, errors.New("unused")
}

func (*obsHost) HTTPS(context.Context, httpsTarget) HTTPSCheck { panic("unused") }

func pi5WiredHost(start time.Time) *obsHost {
	return &obsHost{
		now: start.Add(1500 * time.Microsecond),
		dirs: map[string][]string{
			"/sys/class/net": {"lo", "eth0", "wlan0", "docker0"},
		},
		files: map[string]string{
			"/sys/class/net/lo/type":                       "772\n",
			"/sys/class/net/docker0/type":                  "1\n",
			"/sys/class/net/docker0/uevent":                "DEVTYPE=bridge\nINTERFACE=docker0\n",
			"/sys/class/net/wlan0/type":                    "1\n",
			"/sys/class/net/wlan0/device/uevent":           "DRIVER=brcmfmac\n",
			"/sys/class/net/wlan0/uevent":                  "DEVTYPE=wlan\nINTERFACE=wlan0\n",
			"/sys/class/net/eth0/type":                     "1\n",
			"/sys/class/net/eth0/device/uevent":            "DRIVER=macb\nOF_NAME=ethernet\n",
			"/sys/class/net/eth0/uevent":                   "INTERFACE=eth0\nIFINDEX=2\n",
			"/sys/class/net/eth0/carrier":                  "1\n",
			"/sys/class/net/eth0/operstate":                "up\n",
			"/sys/class/net/eth0/speed":                    "1000\n",
			"/sys/class/net/eth0/duplex":                   "full\n",
			"/sys/class/net/eth0/carrier_changes":          "4\n",
			"/sys/class/net/eth0/mtu":                      "1500\n",
			"/sys/class/net/eth0/statistics/rx_errors":     "0\n",
			"/sys/class/net/eth0/statistics/tx_errors":     "0\n",
			"/sys/class/net/eth0/statistics/rx_dropped":    "3\n",
			"/sys/class/net/eth0/statistics/tx_dropped":    "0\n",
			"/sys/class/net/eth0/statistics/rx_crc_errors": "1\n",
			"/sys/class/net/eth0/statistics/rx_bytes":      "123456789\n",
			"/sys/class/net/eth0/statistics/tx_bytes":      "98765432\n",
			"/sys/class/net/eth0/statistics/rx_packets":    "100000\n",
			"/sys/class/net/eth0/statistics/tx_packets":    "90000\n",
			"/proc/net/route":                              routeTable,
		},
		addrs: map[string][]netip.Prefix{
			"eth0": {netip.MustParsePrefix("192.168.0.42/24")},
		},
	}
}

func TestReadNetworkStateHealthyPi5(t *testing.T) {
	start := time.Now()
	h := pi5WiredHost(start)
	got := readNetworkState(h, start)

	want := NetworkState{
		OffsetUS:        1500,
		InterfaceStatus: ReadOK,
		Interface:       text("eth0"),
		LinkStatus:      ReadOK,
		Carrier:         new(true),
		OperState:       text("up"),
		SpeedMbps:       new(1000),
		Duplex:          text("full"),
		CarrierChanges:  new(int64(4)),
		MTU:             new(1500),
		CountersStatus:  ReadOK,
		RxErrors:        new(int64(0)),
		TxErrors:        new(int64(0)),
		RxDropped:       new(int64(3)),
		TxDropped:       new(int64(0)),
		RxCRCErrors:     new(int64(1)),
		RxBytes:         new(int64(123456789)),
		TxBytes:         new(int64(98765432)),
		RxPackets:       new(int64(100000)),
		TxPackets:       new(int64(90000)),
		AddressStatus:   ReadOK,
		IPv4:            text("192.168.0.42"),
		PrefixLen:       new(24),
		RouteStatus:     ReadOK,
		RouteInterface:  text("eth0"),
		RouteOnWired:    new(true),
		HasGateway:      new(true),
		Gateway:         text("192.168.0.1"),
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("readNetworkState:\n got  %+v\n want %+v", got, want)
	}
}

// Default routes as lines of /proc/net/route, whose fields are Iface,
// Destination, Gateway, Flags, RefCnt, Use, Metric, Mask, MTU, Window, IRTT.
const (
	routeWifi        = "wlan0\t00000000\t0100A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0\n" // via 192.168.0.1
	routeNoGateway   = "wwan0\t00000000\t00000000\t0001\t0\t0\t700\t00000000\t0\t0\t0\n"
	routeUnreachable = "*\t00000000\t00000000\t0201\t0\t0\t50\t00000000\t0\t0\t0\n"
)

func TestDefaultRoute(t *testing.T) {
	for _, c := range []struct {
		name, table, wantRouter, wantIface string
	}{
		{"wired dhcp", routeTable, "192.168.0.1", "eth0"},
		{"two routes prefers the lowest metric", routeWifi + routeTable, "192.168.0.1", "eth0"},
		{"same metric prefers the first", routeWifi + "eth0\t00000000\t0100000A\t0003\t0\t0\t600\t00000000\t0\t0\t0\n", "192.168.0.1", "wlan0"},
		{"no gateway", routeNoGateway, "", "wwan0"},
		{"an unreachable route is passed over", routeUnreachable + routeWifi, "192.168.0.1", "wlan0"},
		{"only the local network", "eth0\t0000A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n", "", ""},
		{"not a routing table", "eth0 00000000 router 0003 0 0 100 00000000\n", "", ""},
		{"no table", "", "", ""},
	} {
		_, iface, router, _ := readDefaultRoute(&fakeHost{files: map[string]string{"/proc/net/route": c.table}})
		if router != c.wantRouter || iface != c.wantIface {
			t.Errorf("%s: (%q, %q), want (%q, %q)", c.name, router, iface, c.wantRouter, c.wantIface)
		}
	}
}

func TestReadDefaultRouteStatuses(t *testing.T) {
	t.Run("missing table", func(t *testing.T) {
		status, iface, gw, hasGW := readDefaultRoute(&fakeHost{files: map[string]string{}})
		if status != ReadUnavailable || iface != "" || gw != "" || hasGW {
			t.Errorf("got (%s, %q, %q, %v), want unavailable", status, iface, gw, hasGW)
		}
	})
	t.Run("no default route", func(t *testing.T) {
		status, iface, gw, hasGW := readDefaultRoute(&fakeHost{files: map[string]string{
			"/proc/net/route": "eth0\t0000A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n",
		}})
		if status != ReadAbsent || iface != "" || gw != "" || hasGW {
			t.Errorf("got (%s, %q, %q, %v), want absent", status, iface, gw, hasGW)
		}
	})
	t.Run("malformed route", func(t *testing.T) {
		status, _, _, _ := readDefaultRoute(&fakeHost{files: map[string]string{
			"/proc/net/route": "eth0 00000000 router 0003 0 0 100 00000000\n",
		}})
		if status != ReadError {
			t.Errorf("got %s, want read_error", status)
		}
	})
	t.Run("route without gateway", func(t *testing.T) {
		status, iface, gw, hasGW := readDefaultRoute(&fakeHost{files: map[string]string{
			"/proc/net/route": routeNoGateway,
		}})
		if status != ReadOK || iface != "wwan0" || gw != "" || hasGW {
			t.Errorf("got (%s, %q, %q, %v), want (ok, wwan0, \"\", false)", status, iface, gw, hasGW)
		}
	})
}

func TestReadNetworkStateRouteConditions(t *testing.T) {
	start := time.Now()

	t.Run("route without gateway", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.files["/proc/net/route"] = routeNoGateway
		got := readNetworkState(h, start)
		if got.RouteStatus != ReadOK {
			t.Fatalf("RouteStatus = %s, want ok", got.RouteStatus)
		}
		if got.HasGateway == nil || *got.HasGateway != false {
			t.Errorf("HasGateway = %v, want false", got.HasGateway)
		}
		if got.Gateway != nil {
			t.Errorf("Gateway = %v, want nil", got.Gateway)
		}
		if got.RouteInterface == nil || *got.RouteInterface != "wwan0" {
			t.Errorf("RouteInterface = %v, want wwan0", got.RouteInterface)
		}
		if got.RouteOnWired == nil || *got.RouteOnWired != false {
			t.Errorf("RouteOnWired = %v, want false", got.RouteOnWired)
		}
	})

	t.Run("unreadable route table", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.fileErrs = map[string]error{"/proc/net/route": fs.ErrPermission}
		got := readNetworkState(h, start)
		if got.RouteStatus != ReadError {
			t.Errorf("RouteStatus = %s, want read_error", got.RouteStatus)
		}
		if got.RouteInterface != nil || got.RouteOnWired != nil || got.HasGateway != nil || got.Gateway != nil {
			t.Errorf("expected nil route fields on read_error, got %+v", got)
		}
	})

	t.Run("missing route table", func(t *testing.T) {
		h := pi5WiredHost(start)
		delete(h.files, "/proc/net/route")
		got := readNetworkState(h, start)
		if got.RouteStatus != ReadUnavailable {
			t.Errorf("RouteStatus = %s, want unavailable", got.RouteStatus)
		}
	})
}

func TestReadNetworkStateAddressSelection(t *testing.T) {
	start := time.Now()

	t.Run("prefers routed IPv4 over link-local", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.addrs["eth0"] = []netip.Prefix{
			netip.MustParsePrefix("169.254.10.20/16"),
			netip.MustParsePrefix("192.168.1.50/24"),
		}
		got := readNetworkState(h, start)
		if got.AddressStatus != ReadOK || got.IPv4 == nil || *got.IPv4 != "192.168.1.50" || *got.PrefixLen != 24 {
			t.Errorf("got status=%s ipv4=%v prefix=%v", got.AddressStatus, got.IPv4, got.PrefixLen)
		}
	})

	t.Run("multiple routed IPv4s are ambiguous", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.addrs["eth0"] = []netip.Prefix{
			netip.MustParsePrefix("192.168.1.50/24"),
			netip.MustParsePrefix("10.0.0.5/24"),
		}
		got := readNetworkState(h, start)
		if got.AddressStatus != ReadAmbiguous || got.IPv4 != nil || got.PrefixLen != nil {
			t.Errorf("expected ambiguous, got status=%s ipv4=%v prefix=%v", got.AddressStatus, got.IPv4, got.PrefixLen)
		}
	})

	t.Run("address read error preserved", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.addrErrs = map[string]error{"eth0": fs.ErrPermission}
		got := readNetworkState(h, start)
		if got.AddressStatus != ReadError || got.IPv4 != nil {
			t.Errorf("expected read_error, got status=%s ipv4=%v", got.AddressStatus, got.IPv4)
		}
	})
}

func TestWiredAddressUnavailable(t *testing.T) {
	var ns NetworkState
	readWiredAddress(&fakeHost{}, "eth0", &ns)
	if ns.AddressStatus != ReadUnavailable || ns.IPv4 != nil || ns.PrefixLen != nil {
		t.Fatalf("unavailable IPv4 address source: %+v", ns)
	}
}
