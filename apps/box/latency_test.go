package main

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
)

// Fake time lets each probe remain outstanding through the next send.
type slowProbeHost struct{ host }

func (slowProbeHost) Now() time.Time { return time.Now() }
func (slowProbeHost) Ping(start time.Time, target ProbeTarget, seq int, timeout time.Duration) Probe {
	offset := time.Since(start).Microseconds()
	time.Sleep(timeout)
	return Probe{Role: target.Role, Target: target.Address, Sequence: seq, OffsetUS: offset, Outcome: ProbeTimeout}
}

type timedScanClient struct{ fakeClient }

// Setup blocks the Start call. Only after it returns does the open
// measurement channel represent load, even before the first sample.
func (c *timedScanClient) stream(kind spec.TestKind) (<-chan spec.Measurement, error) {
	time.Sleep(2 * time.Second)
	if _, err := c.start(kind); err != nil {
		return nil, err
	}
	ch := make(chan spec.Measurement)
	go func() {
		time.Sleep(9250 * time.Millisecond)
		close(ch)
	}()
	return ch, nil
}

func (c *timedScanClient) StartDownload(context.Context) (<-chan spec.Measurement, error) {
	return c.stream(spec.TestDownload)
}
func (c *timedScanClient) StartUpload(context.Context) (<-chan spec.Measurement, error) {
	return c.stream(spec.TestUpload)
}

func TestScanConcurrentLatency(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stamp := RoundStamp{At: time.Now(), ClockSynchronized: true, BootID: "boot", UptimeUS: 123000, Version: "dev"}
		network := NetworkState{Gateway: new("192.0.2.1"), RouteStatus: ReadOK}
		client := &timedScanClient{fakeClient{measured: map[spec.TestKind]*ndt7.LatestMeasurements{spec.TestDownload: downloaded(9 * time.Second), spec.TestUpload: uploaded(9 * time.Second)}}}
		scan, err := runLoadedTest(client, slowProbeHost{}, stamp, network, time.Sleep)
		if err != nil {
			t.Fatal(err)
		}
		if !scan.StartedAt.Equal(stamp.At) || !scan.CompletedAt.Equal(time.Now()) || scan.Version != stamp.Version {
			t.Fatalf("scan did not span the full probe schedule: %+v", scan)
		}
		if scan.BootID != stamp.BootID || scan.UptimeUS != stamp.UptimeUS || !scan.ClockSynchronized || scan.DurationUS != 34_000_000 {
			t.Fatalf("wrong boot time or duration: %+v", scan.ScanEvidence)
		}
		if *scan.LatencyIntervalUS != 1_000_000 || *scan.LatencyTimeoutUS != 2_000_000 || *scan.LatencyBeforeUS != 5_000_000 || *scan.LatencyAfterUS != 5_000_000 {
			t.Fatal("recorded schedule does not match the probes")
		}
		down, up := scan.Phases[0], scan.Phases[1]
		if down.StartOffsetUS != 5_000_000 || *down.SetupEndOffsetUS != 7_000_000 || *down.EndOffsetUS != 16_250_000 ||
			up.StartOffsetUS != 16_250_000 || *up.SetupEndOffsetUS != 18_250_000 || *up.EndOffsetUS != 27_500_000 {
			t.Fatalf("wrong scan timeline: %+v", scan.Phases)
		}
		if len(scan.Latency) != 33*3 {
			t.Fatalf("got %d probes, want 33 per target", len(scan.Latency))
		}
		// Probes at 5s and 6s see download setup. Those at 17s and 18s
		// see upload setup. None are sent under load.
		phases := []LatencyPhase{LatencyBefore, LatencyDownload, LatencyBetween, LatencyUpload, LatencyAfter}

		for _, p := range scan.Latency {
			if p.OffsetUS != int64(p.Sequence-1)*1000000 || p.Outcome != ProbeTimeout {
				t.Fatalf("late or missing attempt: %+v", p)
			}
			second := p.Sequence - 1
			i := 0
			for _, boundary := range []int{7, 17, 19, 28} {
				if second >= boundary {
					i++
				}
			}
			if p.Phase != phases[i] {
				t.Errorf("second %d: got %s, want %s", second, p.Phase, phases[i])
			}
		}
	})
}

func TestScanFailedSetupLatency(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client := &timedScanClient{fakeClient{startErr: map[spec.TestKind]error{spec.TestDownload: errors.New("discovery failed"), spec.TestUpload: errors.New("connection failed")}}}
		scan, err := runLoadedTest(client, slowProbeHost{}, RoundStamp{At: time.Now()}, NetworkState{}, time.Sleep)
		if err == nil || len(scan.Phases) != 2 || len(scan.Latency) == 0 {
			t.Fatalf("missing failed scan: %+v", scan)
		}
		for i, phase := range scan.Phases {
			if phase.Outcome != PhaseStartError || phase.SetupEndOffsetUS == nil || *phase.SetupEndOffsetUS != int64(7+2*i)*1_000_000 || phase.streamStartUS() != nil || phase.EndOffsetUS != nil {
				t.Fatalf("failed setup: %+v", phase)
			}
		}
		for _, p := range scan.Latency {
			want := LatencyBefore
			if p.OffsetUS >= 9_000_000 {
				want = LatencyAfter
			} else if p.OffsetUS >= 7_000_000 {
				want = LatencyBetween
			}
			if p.Phase != want {
				t.Errorf("at %d: got %s want %s", p.OffsetUS, p.Phase, want)
			}
		}
	})
}
