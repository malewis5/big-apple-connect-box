package state

import (
	"crypto/ed25519"
	"os"
	"path/filepath"
	"testing"

	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

func TestOpenGeneratesKeyAndReloads(t *testing.T) {
	dir := t.TempDir()

	store1, err := Open(dir)
	if err != nil {
		t.Fatalf("Open(first): %v", err)
	}

	keyPath := filepath.Join(dir, KeyFilename)
	info, err := os.Stat(keyPath)
	if err != nil {
		t.Fatalf("stat device.key: %v", err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("device.key mode = %o, want 0600", got)
	}
	if info.Size() != ed25519.SeedSize {
		t.Fatalf("device.key size = %d, want %d", info.Size(), ed25519.SeedSize)
	}

	wantID, err := fleetprotocol.DeviceID(store1.PublicKey())
	if err != nil {
		t.Fatalf("DeviceID: %v", err)
	}
	if store1.DeviceID() != wantID {
		t.Fatalf("DeviceID = %q, want %q", store1.DeviceID(), wantID)
	}
	wantFP := fleetprotocol.Fingerprint(wantID)
	if store1.Fingerprint() != wantFP {
		t.Fatalf("Fingerprint = %q, want %q", store1.Fingerprint(), wantFP)
	}

	// Reopening must load the exact same keypair and identity.
	store2, err := Open(dir)
	if err != nil {
		t.Fatalf("Open(second): %v", err)
	}
	if !store1.PrivateKey().Equal(store2.PrivateKey()) {
		t.Fatal("reopened private key does not match original")
	}
	if store2.DeviceID() != store1.DeviceID() || store2.Fingerprint() != store1.Fingerprint() {
		t.Fatalf("reopened identity mismatch: got (%q, %q), want (%q, %q)",
			store2.DeviceID(), store2.Fingerprint(), store1.DeviceID(), store1.Fingerprint())
	}
}

func TestOpenRejectsCorruptKey(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, KeyFilename)
	if err := os.WriteFile(keyPath, []byte("short"), 0o600); err != nil {
		t.Fatalf("write short key: %v", err)
	}
	if _, err := Open(dir); err == nil {
		t.Fatal("expected error for invalid key length, got nil")
	}
}

func TestAtomicPersistAndClearSpareBuild(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	spare := 42
	reason := "health_gate_timeout"
	err = store.Update(func(st *State) {
		st.Enrolled = true
		st.VerifiedSpareBuild = &spare
		st.StagedAttemptID = "att-staged"
		st.StagedBuild = 43
		st.TrialAttemptID = "att-trial"
		st.TrialBuild = 44
		st.TrialPreBuild = 42
		st.PendingReport = &fleetprotocol.AttemptEvent{
			AttemptId:   "att-trial",
			Build:       44,
			State:       fleetprotocol.AttemptEventStateInconclusive,
			TimestampMs: 1700000000000,
			Reason:      &reason,
		}
		st.InconclusiveCounts[44] = 2
		st.CheckinIntervalS = 180
	})
	if err != nil {
		t.Fatalf("Update: %v", err)
	}

	statePath := filepath.Join(dir, StateFilename)
	info, err := os.Stat(statePath)
	if err != nil {
		t.Fatalf("stat state.json: %v", err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("state.json mode = %o, want 0600", got)
	}

	// Ensure no leftover temp files remain in the directory.
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected exactly 2 files (device.key, state.json), got %d", len(entries))
	}

	// Reload from disk and verify every tracked field round-tripped.
	reloaded, err := Open(dir)
	if err != nil {
		t.Fatalf("Open(reload): %v", err)
	}
	got := reloaded.Snapshot()
	if !got.Enrolled {
		t.Fatal("Enrolled = false, want true")
	}
	if got.DeviceID != store.DeviceID() || got.Fingerprint != store.Fingerprint() {
		t.Fatalf("identity mismatch after reload: %+v", got)
	}
	if got.VerifiedSpareBuild == nil || *got.VerifiedSpareBuild != 42 {
		t.Fatalf("VerifiedSpareBuild = %v, want 42", got.VerifiedSpareBuild)
	}
	if got.StagedAttemptID != "att-staged" || got.StagedBuild != 43 {
		t.Fatalf("staged fields mismatch: %+v", got)
	}
	if got.TrialAttemptID != "att-trial" || got.TrialBuild != 44 || got.TrialPreBuild != 42 {
		t.Fatalf("trial fields mismatch: %+v", got)
	}
	if got.PendingReport == nil || got.PendingReport.AttemptId != "att-trial" || got.PendingReport.Build != 44 ||
		got.PendingReport.State != fleetprotocol.AttemptEventStateInconclusive ||
		got.PendingReport.TimestampMs != 1700000000000 ||
		got.PendingReport.Reason == nil || *got.PendingReport.Reason != reason {
		t.Fatalf("PendingReport mismatch: %+v", got.PendingReport)
	}
	if got.InconclusiveCounts[44] != 2 {
		t.Fatalf("InconclusiveCounts[44] = %d, want 2", got.InconclusiveCounts[44])
	}
	if got.CheckinIntervalS != 180 {
		t.Fatalf("CheckinIntervalS = %d, want 180", got.CheckinIntervalS)
	}

	// ClearSpareBuild atomically clears VerifiedSpareBuild and persists.
	if err := reloaded.ClearSpareBuild(); err != nil {
		t.Fatalf("ClearSpareBuild: %v", err)
	}
	if reloaded.Snapshot().VerifiedSpareBuild != nil {
		t.Fatalf("in-memory VerifiedSpareBuild = %v, want nil", reloaded.Snapshot().VerifiedSpareBuild)
	}
	reloaded2, err := Open(dir)
	if err != nil {
		t.Fatalf("Open(after ClearSpareBuild): %v", err)
	}
	if reloaded2.Snapshot().VerifiedSpareBuild != nil {
		t.Fatalf("persisted VerifiedSpareBuild = %v, want nil", reloaded2.Snapshot().VerifiedSpareBuild)
	}
	// Other fields must remain intact.
	if !reloaded2.Snapshot().Enrolled || reloaded2.Snapshot().TrialBuild != 44 {
		t.Fatalf("other fields altered by ClearSpareBuild: %+v", reloaded2.Snapshot())
	}
}

func TestSnapshotIsDeepCopy(t *testing.T) {
	dir := t.TempDir()
	store, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	spare := 10
	reason := "ok"
	if err := store.Update(func(st *State) {
		st.VerifiedSpareBuild = &spare
		st.PendingReport = &fleetprotocol.AttemptEvent{
			AttemptId:   "a1",
			Build:       10,
			State:       fleetprotocol.AttemptEventStateStaged,
			TimestampMs: 100,
			Reason:      &reason,
		}
		st.InconclusiveCounts[10] = 1
	}); err != nil {
		t.Fatalf("Update: %v", err)
	}

	snap := store.Snapshot()
	*snap.VerifiedSpareBuild = 999
	*snap.PendingReport.Reason = "mutated"
	snap.InconclusiveCounts[10] = 999

	again := store.Snapshot()
	if *again.VerifiedSpareBuild != 10 {
		t.Fatalf("VerifiedSpareBuild mutated via snapshot: %d", *again.VerifiedSpareBuild)
	}
	if *again.PendingReport.Reason != "ok" {
		t.Fatalf("PendingReport.Reason mutated via snapshot: %q", *again.PendingReport.Reason)
	}
	if again.InconclusiveCounts[10] != 1 {
		t.Fatalf("InconclusiveCounts mutated via snapshot: %d", again.InconclusiveCounts[10])
	}
}
