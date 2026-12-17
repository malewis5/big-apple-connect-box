package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
)

// Unlike the summary-only fake, this client emits a stream before closing.
type streamClient struct {
	fakeClient
	download []spec.Measurement
}

func (c *streamClient) StartDownload(context.Context) (<-chan spec.Measurement, error) {
	if _, err := c.start(spec.TestDownload); err != nil {
		return nil, err
	}
	ch := make(chan spec.Measurement)
	go func() {
		defer close(ch)
		for _, m := range c.download {
			ch <- m
		}
	}()
	return ch, nil
}

func TestScanStream(t *testing.T) {
	tcp := &spec.TCPInfo{ElapsedTime: 500}
	tcp.RTT, tcp.MinRTT, tcp.RTTVar = 50, 30, 6
	tcp.BytesSent, tcp.BytesAcked, tcp.BytesRetrans = 300, 200, 100
	client := &streamClient{fakeClient: fakeClient{measured: map[spec.TestKind]*ndt7.LatestMeasurements{
		spec.TestDownload: downloaded(time.Second), spec.TestUpload: uploaded(10 * time.Second),
	}}, download: []spec.Measurement{
		{Origin: spec.OriginClient, AppInfo: &spec.AppInfo{ElapsedTime: 400, NumBytes: 0}},
		{Origin: spec.OriginServer, TCPInfo: tcp},
	}}
	start := time.Now()
	now := start
	scan, err := runTest(client, start, func() time.Time { now = now.Add(time.Microsecond); return now })
	if err == nil || len(scan.Phases) != 2 || len(scan.Samples) != 2 {
		t.Fatalf("scan %+v err %v", scan, err)
	}
	down, up := scan.Phases[0], scan.Phases[1]
	if down.Outcome != PhaseShort || down.StartOffsetUS != 1 || *down.StreamStartOffsetUS != 2 || *down.EndOffsetUS != 5 || down.SampleCount != 2 || *down.ElapsedUS != 1000000 || *down.Bytes != 12500000 {
		t.Fatalf("download: %+v", down)
	}
	if up.Outcome != PhaseComplete || *up.ElapsedUS != 10000000 || *up.Bytes != 25000000 || up.StartOffsetUS != 6 || *up.StreamStartOffsetUS != 7 || *up.EndOffsetUS != 8 || scan.DurationUS != 9 {
		t.Fatalf("upload: %+v", up)
	}
	a, b := scan.Samples[0], scan.Samples[1]
	if a.Source != SourceClient || a.Sequence != 1 || a.OffsetUS != 3 || *a.ElapsedUS != 400 || *a.NumBytes != 0 || a.RTTUS != nil {
		t.Fatalf("client sample: %+v", a)
	}
	tcp.BytesSent = 0
	if b.Source != SourceServer || b.Sequence != 2 || b.OffsetUS != 4 || *b.ElapsedUS != 500 || b.NumBytes != nil || *b.RTTUS != 50 || *b.MinRTTUS != 30 || *b.RTTVarUS != 6 || *b.BytesSent != 300 || *b.BytesAcked != 200 || *b.BytesRetrans != 100 || *b.BytesReceived != 0 {
		t.Fatalf("server sample: %+v", b)
	}
}

func TestScanBounds(t *testing.T) {
	c := &streamClient{download: make([]spec.Measurement, maxSamplesPerScan+3)}
	for i := range c.download {
		c.download[i] = spec.Measurement{Origin: spec.OriginClient, AppInfo: &spec.AppInfo{NumBytes: int64(i)}}
	}
	c.startErr = map[spec.TestKind]error{spec.TestUpload: errors.New(strings.Repeat("x", maxDetailBytes+10))}
	scan, err := runTest(c, time.Now(), time.Now)
	if err == nil || len(scan.Samples) != maxSamplesPerScan || !scan.Phases[0].Truncated || scan.Phases[0].SampleCount != len(c.download) {
		t.Fatal("did not bound and drain the stream")
	}
	up := scan.Phases[1]
	if up.Outcome != PhaseStartError || up.SetupEndOffsetUS == nil || up.StreamStartOffsetUS != nil || up.EndOffsetUS != nil || up.Bytes != nil || up.ElapsedUS != nil || len(up.Detail) != maxDetailBytes || len(scan.Error) != maxDetailBytes {
		t.Fatalf("failed upload: %+v", up)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	phase, err := runPhase(ctx, c, spec.TestUpload, func() int64 { return 1 }, &scan.Samples)
	if !errors.Is(err, context.Canceled) || phase.Outcome != PhaseNotStarted || phase.SetupEndOffsetUS != nil || phase.StreamStartOffsetUS != nil || len(c.started) != 2 {
		t.Fatalf("unexpected start: %+v", phase)
	}
}

func TestLoadedLatency(t *testing.T) {
	phases := []ScanPhase{
		{Direction: DirectionDownload, StartOffsetUS: 5, SetupEndOffsetUS: new(int64(10)), StreamStartOffsetUS: new(int64(10)), EndOffsetUS: new(int64(20))},
		{Direction: DirectionUpload, StartOffsetUS: 25, SetupEndOffsetUS: new(int64(30)), StreamStartOffsetUS: new(int64(30)), EndOffsetUS: new(int64(40))},
	}
	probes := make([]Probe, maxLatencyProbesPerScan+1)
	for i := range probes {
		probes[i] = Probe{OffsetUS: int64(i * 10), Sequence: i + 1, Outcome: ProbeSendError, Error: ProbeErrNetworkUnreachable}
	}
	got := loadedLatency(probes, phases)
	if len(got) != maxLatencyProbesPerScan {
		t.Fatal(len(got))
	}
	for i, want := range []LatencyPhase{LatencyBefore, LatencyDownload, LatencyBetween, LatencyUpload, LatencyAfter} {
		if got[i].Phase != want || got[i].Probe != probes[i] {
			t.Errorf("probe %d: %+v, want phase %s", i, got[i], want)
		}
	}
	phases[0].StreamStartOffsetUS, phases[0].EndOffsetUS = nil, nil
	if loadedLatency(probes, phases)[1].Phase != LatencyBetween {
		t.Fatal("failed start labeled as load")
	}
}
