package main

import (
	"encoding/json"
	"testing"
)

func TestWireSetupEnd(t *testing.T) {
	for _, tc := range []struct {
		phase ScanPhase
		want  string
	}{
		{fullScan().Phases[0], "5100000"},
		{failedScan().Phases[0], "5000019"},
		{failedScan().Phases[1], "null"},
	} {
		p, ok := wirePhaseOf(tc.phase)
		if !ok {
			t.Fatalf("rejected phase: %+v", tc.phase)
		}
		data, err := json.Marshal(p)
		must(t, err)
		var fields map[string]json.RawMessage
		must(t, json.Unmarshal(data, &fields))
		if got := string(fields["setup_end_offset_us"]); got != tc.want {
			t.Errorf("%s: setup end %q, want %q", data, got, tc.want)
		}
		if _, ok := fields["stream_start_offset_us"]; ok {
			t.Error("local stream start leaked")
		}
	}
}

func TestWireNetworkSpeed(t *testing.T) {
	for _, speed := range []*int{nil, new(-1), new(0), new(1000), new(maxLinkSpeedMbps), new(maxLinkSpeedMbps + 1)} {
		n := wireNetworkOf(&NetworkState{SpeedMbps: speed})
		if n.SpeedMbps != wireLinkSpeed(speed) {
			t.Errorf("speed mismatch for %v", speed)
		}
	}
}
