package main

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
)

const (
	clientName  = "big-apple-connect-box" // reported to M-Lab, with version
	testTimeout = 55 * time.Second        // M-Lab's ndt7-client default

	// minDuration is M-Lab's own rule for a complete test: its published
	// data counts only tests that ran at least 9 seconds. A full download or
	// upload runs for about 10.
	minDuration = 9 * time.Second
)

// A tester runs the two halves of a test and holds what they measured. It is
// the part of M-Lab's client that a scan uses, so the tests can stand in for
// it.
type tester interface {
	StartDownload(context.Context) (<-chan spec.Measurement, error)
	StartUpload(context.Context) (<-chan spec.Measurement, error)
	Results() map[spec.TestKind]*ndt7.LatestMeasurements
	ServerFQDN() string
}

// mlab is M-Lab's client as a tester. The client keeps the server's name in
// a field, so mlab adds the one method it lacks.
type mlab struct{ *ndt7.Client }

func (m mlab) ServerFQDN() string { return m.FQDN }

// runTest drains each measurement stream without waiting for latency probes.
func runTest(client tester, started time.Time, now func() time.Time) (Scan, error) {
	ctx, cancel := context.WithTimeout(context.Background(), testTimeout)
	defer cancel()
	scan := Scan{StartedAt: started, Version: version}
	offset := func() int64 { return now().Sub(started).Microseconds() }
	var errs []error
	for _, kind := range []spec.TestKind{spec.TestDownload, spec.TestUpload} {
		phase, err := runPhase(ctx, client, kind, offset, &scan.Samples)
		if err != nil {
			phase.Detail = scanDetail(err.Error())
			errs = append(errs, fmt.Errorf("%s: %w", kind, err))
		}
		scan.Phases = append(scan.Phases, phase)
	}
	scan.CompletedAt = now()
	scan.DurationUS = scan.CompletedAt.Sub(started).Microseconds()
	scan.Summary = makeSummary(client.ServerFQDN(), client.Results())
	err := errors.Join(errs...)
	scan.Passed = err == nil
	if err != nil {
		scan.Error = scanDetail(err.Error())
	}
	return scan, err
}

func runPhase(ctx context.Context, client tester, kind spec.TestKind, offset func() int64, samples *[]ScanSample) (ScanPhase, error) {
	phase := ScanPhase{Direction: Direction(kind), StartOffsetUS: offset()}
	if err := ctx.Err(); err != nil {
		phase.Outcome = PhaseNotStarted
		return phase, err
	}
	start := client.StartDownload
	if kind == spec.TestUpload {
		start = client.StartUpload
	}
	stream, err := start(ctx)
	phase.SetupEndOffsetUS = new(offset())
	if err != nil {
		phase.Outcome = PhaseStartError
		return phase, err
	}
	// Discovery, retries and connection setup precede the stream.
	phase.StreamStartOffsetUS = phase.SetupEndOffsetUS
	for m := range stream {
		captureSample(samples, &phase, m, offset())
	}
	phase.EndOffsetUS = new(offset())
	result := client.Results()[kind]
	phase.ElapsedUS, phase.Bytes = receiverCounters(kind, result)
	if d := duration(kind, result); d < minDuration {
		phase.Outcome = PhaseShort
		return phase, fmt.Errorf("stopped after %s; a complete test runs at least %s", d.Round(100*time.Millisecond), minDuration)
	}
	phase.Outcome = PhaseComplete
	return phase, nil
}

func scanDetail(s string) string { return s[:min(len(s), maxDetailBytes)] }

// Use exactly the receiver counters that M-Lab divides for throughput.
func receiverCounters(kind spec.TestKind, r *ndt7.LatestMeasurements) (elapsed, bytes *int64) {
	if r != nil {
		if a := r.Client.AppInfo; kind == spec.TestDownload && a != nil {
			return new(a.ElapsedTime), new(a.NumBytes)
		}
		if t := r.Server.TCPInfo; kind == spec.TestUpload && t != nil {
			return new(t.ElapsedTime), new(t.BytesReceived)
		}
	}
	return nil, nil
}

func duration(kind spec.TestKind, r *ndt7.LatestMeasurements) time.Duration {
	elapsed, _ := receiverCounters(kind, r)
	if elapsed == nil {
		return 0
	}
	return time.Duration(*elapsed) * time.Microsecond
}

// AppInfo and TCPInfo have independent elapsed counters. When both are
// present, prefer AppInfo except on server upload reports, whose TCPInfo
// counter is the denominator used for the upload summary.
func captureSample(samples *[]ScanSample, p *ScanPhase, m spec.Measurement, offset int64) {
	// Skip metadata-only events. Never infer the reporter from the direction.
	if (m.AppInfo == nil && m.TCPInfo == nil) || (m.Origin != spec.OriginClient && m.Origin != spec.OriginServer) {
		return
	}
	p.SampleCount++
	if len(*samples) >= maxSamplesPerScan {
		p.Truncated = true
		return
	}
	s := ScanSample{Direction: p.Direction, Source: SampleSource(m.Origin), Sequence: p.SampleCount, OffsetUS: offset}
	if a := m.AppInfo; a != nil {
		s.ElapsedUS, s.NumBytes = new(a.ElapsedTime), new(a.NumBytes)
	}
	if t := m.TCPInfo; t != nil {
		if s.ElapsedUS == nil || (s.Direction == DirectionUpload && s.Source == SourceServer) {
			s.ElapsedUS = new(t.ElapsedTime)
		}
		s.RTTUS, s.MinRTTUS, s.RTTVarUS = new(int64(t.RTT)), new(int64(t.MinRTT)), new(int64(t.RTTVar))
		s.BytesSent, s.BytesReceived = new(t.BytesSent), new(t.BytesReceived)
		s.BytesAcked, s.BytesRetrans = new(t.BytesAcked), new(t.BytesRetrans)
	}
	*samples = append(*samples, s)
}
