package main

import (
	"testing"

	"github.com/m-lab/ndt7-client-go/spec"
)

func TestSampleElapsedCounter(t *testing.T) {
	for _, c := range []struct {
		direction Direction
		origin    spec.OriginKind
		want      int64
	}{
		{DirectionDownload, spec.OriginClient, 100},
		{DirectionDownload, spec.OriginServer, 100},
		{DirectionUpload, spec.OriginClient, 100},
		{DirectionUpload, spec.OriginServer, 200},
	} {
		var samples []ScanSample
		m := spec.Measurement{Origin: c.origin, AppInfo: &spec.AppInfo{ElapsedTime: 100}, TCPInfo: &spec.TCPInfo{ElapsedTime: 200}}
		captureSample(&samples, &ScanPhase{Direction: c.direction}, m, 300)
		if got := *samples[0].ElapsedUS; got != c.want {
			t.Errorf("%s/%s elapsed=%d want %d", c.direction, c.origin, got, c.want)
		}
	}
}
