package main

import "testing"

// The golden upload exercises every child. Also check the fallback paths
// for words that a normal collector would never write.
func TestWireClosedSets(t *testing.T) {
	p := wireProbe{Target: TargetRouter, Outcome: "private", Error: new(ProbeErrPermission), RTTUS: new(int64(1))}
	if !p.sanitize() || p.Outcome != ProbeUnknown || p.Error != nil || p.RTTUS != nil {
		t.Fatalf("bad probe fallback: %+v", p)
	}
	p.Outcome, p.Error = ProbeSendError, new(ProbeError("private"))
	if !p.sanitize() || p.Error == nil || *p.Error != ProbeErrOther {
		t.Fatal("unrecognized error not mapped to other")
	}
	l := wireLookup{Name: "google.com", Outcome: "private"}
	phase := wirePhase{Direction: DirectionDownload, Outcome: "private"}
	if !l.sanitize() || l.Outcome != LookupUnknown || !phase.sanitize() || phase.Outcome != PhaseUnknown {
		t.Fatal("unrecognized outcome not mapped to unknown")
	}
	latency := wireLatencyProbe{Phase: "private", wireProbe: p}
	p.Target, l.Name, phase.Direction = "private", "private", "private"
	if p.sanitize() || l.sanitize() || phase.sanitize() || latency.sanitize() {
		t.Fatal("allowed a child outside the wire contract")
	}
	n := wireNetwork{RouteStatus: "private", OperState: new("private"), Duplex: new("private")}
	n.sanitize()
	if n.RouteStatus != ReadUnavailable || *n.OperState != "unknown" || *n.Duplex != "unknown" {
		t.Fatalf("bad network fallback: %+v", n)
	}
}

func TestWireHTTPSClosedSets(t *testing.T) {
	for _, c := range []HTTPSCheck{
		{Target: "router.local"},
		{Target: "cloudflare", FailureStage: new("private error message")},
	} {
		if c.uploadable() {
			t.Errorf("allowed a private value: %+v", c)
		}
	}
}

func TestWireNetworkSpeed(t *testing.T) {
	for _, speed := range []*int{nil, new(-1), new(0), new(1000), new(maxLinkSpeedMbps), new(maxLinkSpeedMbps + 1)} {
		n := wireNetwork{SpeedMbps: speed}
		n.sanitize()
		if speed != nil && *speed >= 0 && *speed <= maxLinkSpeedMbps {
			if n.SpeedMbps == nil || *n.SpeedMbps != *speed {
				t.Errorf("lost speed %d", *speed)
			}
		} else if n.SpeedMbps != nil {
			t.Errorf("unexpected speed %d", *n.SpeedMbps)
		}
	}
}
