package main

import (
	"reflect"
	"testing"
)

func TestDefaultRoute(t *testing.T) {
	for _, c := range []struct {
		name, output, wantRouter, wantIface string
	}{
		{"wired dhcp", defaultRouteLine, "192.168.0.1", "eth0"},
		{"two routes prefers first", "default via 192.168.0.1 dev eth0 proto dhcp metric 100 \ndefault via 10.0.0.1 dev wlan0 proto dhcp metric 600 \n", "192.168.0.1", "eth0"},
		{"dev without via", "default dev ppp0 scope link \n", "", "ppp0"},
		{"no route", "", "", ""},
		{"ip missing", `exec: "ip": executable file not found in $PATH`, "", ""},
	} {
		router, iface := defaultRoute(c.output)
		if router != c.wantRouter || iface != c.wantIface {
			t.Errorf("%s: (%q, %q), want (%q, %q)", c.name, router, iface, c.wantRouter, c.wantIface)
		}
	}
}

func TestReadLink(t *testing.T) {
	for _, c := range []struct {
		name  string
		route string
		files map[string]string
		want  Link
	}{
		{
			name:  "gigabit ethernet",
			route: defaultRouteLine,
			files: map[string]string{
				"/sys/class/net/eth0/uevent": "INTERFACE=eth0\nIFINDEX=2\n",
				"/sys/class/net/eth0/speed":  "1000\n",
			},
			want: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: intPtr(1000)},
		},
		{
			name:  "fast ethernet 100 Mbit/s cable",
			route: defaultRouteLine,
			files: map[string]string{
				"/sys/class/net/eth0/uevent": "INTERFACE=eth0\nIFINDEX=2\n",
				"/sys/class/net/eth0/speed":  "100\n",
			},
			want: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: intPtr(100)},
		},
		{
			name:  "ethernet with unknown speed (-1)",
			route: defaultRouteLine,
			files: map[string]string{
				"/sys/class/net/eth0/uevent": "INTERFACE=eth0\nIFINDEX=2\n",
				"/sys/class/net/eth0/speed":  "-1\n",
			},
			want: Link{Interface: text("eth0"), Type: text("ethernet")},
		},
		{
			name:  "wifi",
			route: "default via 192.168.0.1 dev wlan0 proto dhcp src 192.168.0.120 metric 600 \n",
			files: map[string]string{
				"/sys/class/net/wlan0/uevent": "DEVTYPE=wlan\nINTERFACE=wlan0\nIFINDEX=3\n",
			},
			want: Link{Interface: text("wlan0"), Type: text("wifi")},
		},
		{
			name:  "other linux DEVTYPE",
			route: "default dev wwan0 scope link \n",
			files: map[string]string{
				"/sys/class/net/wwan0/uevent": "DEVTYPE=wwan\nINTERFACE=wwan0\nIFINDEX=4\n",
			},
			want: Link{Interface: text("wwan0"), Type: text("wwan")},
		},
		{
			name:  "no default route",
			route: "",
			files: map[string]string{},
			want:  Link{},
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := &fakeHost{
				files:   c.files,
				outputs: map[string]string{showRoute: c.route},
			}
			if got := readLink(h); !reflect.DeepEqual(got, c.want) {
				t.Errorf("readLink:\n got  %+v\n want %+v", got, c.want)
			}
		})
	}
}
