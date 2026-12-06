package main

import (
	"reflect"
	"testing"
)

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
		router, iface := defaultRoute(&fakeHost{files: map[string]string{"/proc/net/route": c.table}})
		if router != c.wantRouter || iface != c.wantIface {
			t.Errorf("%s: (%q, %q), want (%q, %q)", c.name, router, iface, c.wantRouter, c.wantIface)
		}
	}
}

func TestReadLink(t *testing.T) {
	for _, c := range []struct {
		name  string
		files map[string]string
		want  Link
	}{
		{
			name: "gigabit ethernet",
			files: map[string]string{
				"/proc/net/route":            routeTable,
				"/sys/class/net/eth0/uevent": "INTERFACE=eth0\nIFINDEX=2\n",
				"/sys/class/net/eth0/speed":  "1000\n",
			},
			want: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: intPtr(1000)},
		},
		{
			name: "fast ethernet 100 Mbit/s cable",
			files: map[string]string{
				"/proc/net/route":            routeTable,
				"/sys/class/net/eth0/uevent": "INTERFACE=eth0\nIFINDEX=2\n",
				"/sys/class/net/eth0/speed":  "100\n",
			},
			want: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: intPtr(100)},
		},
		{
			name: "ethernet with unknown speed (-1)",
			files: map[string]string{
				"/proc/net/route":            routeTable,
				"/sys/class/net/eth0/uevent": "INTERFACE=eth0\nIFINDEX=2\n",
				"/sys/class/net/eth0/speed":  "-1\n",
			},
			want: Link{Interface: text("eth0"), Type: text("ethernet")},
		},
		{
			name: "wifi",
			files: map[string]string{
				"/proc/net/route":             routeWifi,
				"/sys/class/net/wlan0/uevent": "DEVTYPE=wlan\nINTERFACE=wlan0\nIFINDEX=3\n",
			},
			want: Link{Interface: text("wlan0"), Type: text("wifi")},
		},
		{
			name: "other linux DEVTYPE",
			files: map[string]string{
				"/proc/net/route":             routeNoGateway,
				"/sys/class/net/wwan0/uevent": "DEVTYPE=wwan\nINTERFACE=wwan0\nIFINDEX=4\n",
			},
			want: Link{Interface: text("wwan0"), Type: text("wwan")},
		},
		{
			name:  "no default route",
			files: map[string]string{},
			want:  Link{},
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := readLink(&fakeHost{files: c.files}); !reflect.DeepEqual(got, c.want) {
				t.Errorf("readLink:\n got  %+v\n want %+v", got, c.want)
			}
		})
	}
}
