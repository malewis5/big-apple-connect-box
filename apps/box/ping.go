package main

import (
	"sync"
	"time"
)

type ProbeTarget struct {
	Role    TargetRole
	Address string
}

var internetTargets = []string{string(TargetCloudflare), string(TargetGoogle)}

func probeTargets(n NetworkState) []ProbeTarget {
	var targets []ProbeTarget
	if n.RouteStatus == ReadOK && n.Gateway != nil && *n.Gateway != "" {
		targets = append(targets, ProbeTarget{TargetRouter, *n.Gateway})
	}
	for _, address := range internetTargets {
		targets = append(targets, ProbeTarget{TargetRole(address), address})
	}
	return targets
}

func probeBurst(h host, start time.Time, targets []ProbeTarget, count int, interval, timeout time.Duration) []Probe {
	return scheduleProbes(h, start, targets, count, interval, timeout, nil)
}

// startProbes schedules scan probes independently of NDT stream consumption.
// Stopping prevents new sends but preserves the results of in-flight attempts.
func startProbes(h host, start time.Time, targets []ProbeTarget, interval, timeout time.Duration) (stop func() []Probe) {
	done := make(chan struct{})
	result := make(chan []Probe, 1)
	go func() {
		count := maxLatencyProbesPerScan / max(1, len(targets))
		result <- scheduleProbes(h, start, targets, count, interval, timeout, done)
	}()
	return func() []Probe { close(done); return <-result }
}

// Each attempt has its own slot, so completion order never renumbers packets.
// Deadlines are relative to the first burst, not the preceding reply.
func scheduleProbes(h host, start time.Time, targets []ProbeTarget, count int, interval, timeout time.Duration, done <-chan struct{}) []Probe {
	if len(targets) == 0 || count <= 0 {
		return nil
	}
	probes := make([]Probe, count*len(targets))
	var pending sync.WaitGroup
	first := time.Now()
	n := 0
burst:
	for i := range count {
		if i > 0 {
			select {
			case <-done:
				break burst
			case <-time.After(time.Until(first.Add(time.Duration(i) * interval))):
			}
		}
		for _, target := range targets {
			slot := &probes[n]
			n++
			pending.Go(func() { *slot = h.Ping(start, target, i+1, timeout) })
		}
	}
	pending.Wait()
	return probes[:n]
}
