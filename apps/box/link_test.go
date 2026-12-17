package main

import (
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func TestScanLink(t *testing.T) {
	for _, c := range []struct {
		name  string
		state NetworkState
		want  Link
	}{
		{"wired", NetworkState{RouteStatus: ReadOK, RouteInterface: text("eth0"), RouteOnWired: new(true), SpeedMbps: new(1000)}, Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: new(1000)}},
		{"unknown speed", NetworkState{RouteStatus: ReadOK, RouteInterface: text("eth0"), RouteOnWired: new(true)}, Link{Interface: text("eth0"), Type: text("ethernet")}},
		{"alternate route", NetworkState{RouteStatus: ReadOK, RouteInterface: text("wlan0"), RouteOnWired: new(false), SpeedMbps: new(1000)}, Link{Interface: text("wlan0")}},
		{"ambiguous wired interface", NetworkState{RouteStatus: ReadOK, RouteInterface: text("eth1")}, Link{Interface: text("eth1")}},
		{"no route", NetworkState{RouteStatus: ReadAbsent, Interface: text("eth0"), SpeedMbps: new(1000)}, Link{}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := scanLink(c.state); !reflect.DeepEqual(got, c.want) {
				t.Errorf("got %+v, want %+v", got, c.want)
			}
		})
	}
}

func TestReadNetworkStateCableUnpluggedNoRouteNoAddress(t *testing.T) {
	start := time.Now()
	h := pi5WiredHost(start)
	h.files["/sys/class/net/eth0/carrier"] = "0\n"
	h.files["/sys/class/net/eth0/operstate"] = "down\n"
	h.files["/sys/class/net/eth0/speed"] = "-1\n"
	h.fileErrs = map[string]error{
		"/sys/class/net/eth0/duplex": errors.New("invalid argument"),
	}
	h.files["/sys/class/net/eth0/carrier_changes"] = "5\n"
	h.files["/proc/net/route"] = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
	h.addrs["eth0"] = nil

	got := readNetworkState(h, start)

	if got.InterfaceStatus != ReadOK || got.Interface == nil || *got.Interface != "eth0" {
		t.Fatalf("expected wired interface eth0 even with cable unplugged, got status=%s iface=%v", got.InterfaceStatus, got.Interface)
	}
	if got.LinkStatus != ReadOK || got.Carrier == nil || *got.Carrier != false {
		t.Errorf("expected LinkStatus=ok Carrier=false, got status=%s carrier=%v", got.LinkStatus, got.Carrier)
	}
	if got.OperState == nil || *got.OperState != "down" {
		t.Errorf("expected OperState=down, got %v", got.OperState)
	}
	if got.SpeedMbps != nil {
		t.Errorf("expected SpeedMbps=nil for -1, got %d", *got.SpeedMbps)
	}
	if got.Duplex != nil {
		t.Errorf("expected Duplex=nil on EINVAL, got %q", *got.Duplex)
	}
	if got.CarrierChanges == nil || *got.CarrierChanges != 5 {
		t.Errorf("expected CarrierChanges=5, got %v", got.CarrierChanges)
	}
	if got.AddressStatus != ReadAbsent || got.IPv4 != nil || got.PrefixLen != nil {
		t.Errorf("expected AddressStatus=absent with nil addr, got status=%s ipv4=%v prefix=%v", got.AddressStatus, got.IPv4, got.PrefixLen)
	}
	if got.RouteStatus != ReadAbsent || got.RouteInterface != nil || got.HasGateway != nil || got.Gateway != nil {
		t.Errorf("expected RouteStatus=absent, got status=%s iface=%v hasGW=%v gw=%v", got.RouteStatus, got.RouteInterface, got.HasGateway, got.Gateway)
	}
}

func TestReadNetworkStateInterfaceSelectionUncertainty(t *testing.T) {
	start := time.Now()

	t.Run("two wired interfaces are ambiguous", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.dirs["/sys/class/net"] = []string{"lo", "eth0", "eth1"}
		h.files["/sys/class/net/eth1/type"] = "1\n"
		h.files["/sys/class/net/eth1/device/uevent"] = "DRIVER=r8152\n"
		h.files["/sys/class/net/eth1/uevent"] = "INTERFACE=eth1\n"
		got := readNetworkState(h, start)
		if got.InterfaceStatus != ReadAmbiguous || got.Interface != nil {
			t.Errorf("expected ambiguous with nil interface, got status=%s iface=%v", got.InterfaceStatus, got.Interface)
		}
		if got.LinkStatus != ReadAmbiguous || got.CountersStatus != ReadAmbiguous || got.AddressStatus != ReadAmbiguous {
			t.Errorf("expected dependent groups ambiguous, got link=%s counters=%s addr=%s", got.LinkStatus, got.CountersStatus, got.AddressStatus)
		}
		if got.RouteStatus != ReadOK || got.RouteOnWired != nil {
			t.Errorf("expected route still read with RouteOnWired=nil, got status=%s onWired=%v", got.RouteStatus, got.RouteOnWired)
		}
	})

	t.Run("only wifi and virtual interfaces means absent", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.dirs["/sys/class/net"] = []string{"lo", "wlan0", "docker0"}
		got := readNetworkState(h, start)
		if got.InterfaceStatus != ReadAbsent || got.Interface != nil {
			t.Errorf("expected absent, got status=%s iface=%v", got.InterfaceStatus, got.Interface)
		}
	})

	t.Run("wireless dir excludes interface even without DEVTYPE", func(t *testing.T) {
		h := pi5WiredHost(start)
		h.dirs["/sys/class/net/eth0/wireless"] = []string{}
		got := readNetworkState(h, start)
		if got.InterfaceStatus != ReadAbsent {
			t.Errorf("expected absent when wireless dir exists, got %s", got.InterfaceStatus)
		}
	})

	t.Run("sysfs unavailable", func(t *testing.T) {
		h := &obsHost{now: start}
		got := readNetworkState(h, start)
		if got.InterfaceStatus != ReadUnavailable || got.RouteStatus != ReadUnavailable {
			t.Errorf("expected unavailable, got iface=%s route=%s", got.InterfaceStatus, got.RouteStatus)
		}
	})
}

func TestReadNetworkStatePartialCountersAndWireContract(t *testing.T) {
	start := time.Now()
	h := pi5WiredHost(start)
	// Remove rx_crc_errors and corrupt tx_dropped: remaining counters still ok.
	delete(h.files, "/sys/class/net/eth0/statistics/rx_crc_errors")
	h.files["/sys/class/net/eth0/statistics/tx_dropped"] = "not-a-number\n"

	got := readNetworkState(h, start)
	if got.CountersStatus != ReadOK {
		t.Fatalf("CountersStatus = %s, want ok", got.CountersStatus)
	}
	if got.RxCRCErrors != nil || got.TxDropped != nil {
		t.Errorf("expected missing/invalid counters nil, got crc=%v tx_dropped=%v", got.RxCRCErrors, got.TxDropped)
	}
	if got.RxErrors == nil || *got.RxErrors != 0 {
		t.Errorf("expected observed zero RxErrors=0, got %v", got.RxErrors)
	}

	// Unknown and zero must remain distinct through SQLite and upload.
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	r := fullRound()
	r.Network = &got
	must(t, saveRound(db, r))
	rounds, err := loadRounds(db, 0, 1, 1, testUploadSince)
	must(t, err)
	wn := rounds[0].Network
	if wn == nil || wn.InterfaceStatus != "ok" || wn.LinkStatus != "ok" || wn.CountersStatus != "ok" || wn.RouteStatus != "ok" {
		t.Fatalf("unexpected wireNetwork: %+v", wn)
	}
	if wn.RxErrors == nil || *wn.RxErrors != 0 || wn.RxCRCErrors != nil {
		t.Errorf("unexpected wire counters: rx_errors=%v rx_crc=%v", wn.RxErrors, wn.RxCRCErrors)
	}
}
