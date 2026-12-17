package main

import "time"

// Bracket the test with five seconds of baseline and recovery probes.
// Only wait for outstanding replies after both NDT streams have drained.
func runLoadedTest(client tester, h host, stamp RoundStamp, network NetworkState, wait func(time.Duration)) (Scan, error) {
	const interval, before, after = time.Second, 5 * time.Second, 5 * time.Second
	scan := Scan{StartedAt: stamp.At, Version: stamp.Version, Link: scanLink(network)}
	scan.ClockSynchronized, scan.BootID, scan.UptimeUS = stamp.ClockSynchronized, stamp.BootID, stamp.UptimeUS
	scan.Network = &network
	stop := startProbes(h, stamp.At, probeTargets(network), interval, probeTimeout)
	wait(before)
	testErr := scan.runNDT(client, h.Now)
	wait(after)
	scan.LatencyIntervalUS, scan.LatencyTimeoutUS = new(interval.Microseconds()), new(probeTimeout.Microseconds())
	scan.LatencyBeforeUS, scan.LatencyAfterUS = new(before.Microseconds()), new(after.Microseconds())
	scan.Latency = loadedLatency(stop(), scan.Phases)
	scan.CompletedAt = h.Now()
	scan.DurationUS = scan.CompletedAt.Sub(scan.StartedAt).Microseconds()
	return scan, testErr
}

// Assign the phase by the send offset, not by when a reply (or timeout)
// arrived. Discovery and setup stay in before/between. A failed start has
// no stream and hence no loaded interval.
func loadedLatency(probes []Probe, phases []ScanPhase) []LatencyProbe {
	probes = probes[:min(len(probes), maxLatencyProbesPerScan)]
	out := make([]LatencyProbe, 0, len(probes))
	for _, p := range probes {
		phase := LatencyBefore
		for _, half := range phases {
			// A failed setup ends the half only when Start returns. A skipped
			// half has neither setup nor a stream; use its decision timestamp.
			boundary := half.StartOffsetUS
			if half.SetupEndOffsetUS != nil {
				boundary = *half.SetupEndOffsetUS
			}
			if p.OffsetUS < boundary {
				break
			}
			if half.EndOffsetUS != nil && p.OffsetUS < *half.EndOffsetUS {
				if half.Direction == DirectionDownload {
					phase = LatencyDownload
				} else {
					phase = LatencyUpload
				}
				break
			}
			if half.Direction == DirectionDownload {
				phase = LatencyBetween
			} else {
				phase = LatencyAfter
			}
		}
		out = append(out, LatencyProbe{Phase: phase, Probe: p})
	}
	return out
}
