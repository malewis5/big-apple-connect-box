package state

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

const (
	// KeyFilename stores the 32-byte raw Ed25519 seed (mode 0600).
	KeyFilename = "device.key"
	// StateFilename stores the atomically persisted JSON agent state (mode 0600).
	StateFilename = "state.json"

	dirPerm  os.FileMode = 0o700
	filePerm os.FileMode = 0o600
)

// State represents the persistent fleet-agent state stored in state.json.
type State struct {
	Enrolled           bool                        `json:"enrolled"`
	DeviceID           string                      `json:"device_id"`
	Fingerprint        string                      `json:"fingerprint"`
	VerifiedSpareBuild *int                        `json:"verified_spare_build,omitempty"`
	StagedAttemptID    string                      `json:"staged_attempt_id,omitempty"`
	StagedBuild        int                         `json:"staged_build,omitempty"`
	TrialAttemptID     string                      `json:"trial_attempt_id,omitempty"`
	TrialBuild         int                         `json:"trial_build,omitempty"`
	TrialPreBuild      int                         `json:"trial_pre_build,omitempty"`
	TrialFailureKind   string                      `json:"trial_failure_kind,omitempty"`
	PendingReport      *fleetprotocol.AttemptEvent `json:"pending_report,omitempty"`
	InconclusiveCounts map[int]int                 `json:"inconclusive_counts,omitempty"`
	CheckinIntervalS   int                         `json:"checkin_interval_s,omitempty"`
}

// Store manages the device Ed25519 keypair and atomic JSON state persistence.
type Store struct {
	mu          sync.Mutex
	dir         string
	priv        ed25519.PrivateKey
	pub         ed25519.PublicKey
	deviceID    string
	fingerprint string
	state       State
}

// Open initializes a Store rooted at dir, creating dir if needed, loading or
// generating <dir>/device.key (0600), and loading <dir>/state.json if present.
func Open(dir string) (*Store, error) {
	if dir == "" {
		return nil, errors.New("state directory must not be empty")
	}
	if err := os.MkdirAll(dir, dirPerm); err != nil {
		return nil, fmt.Errorf("create state dir: %w", err)
	}

	priv, err := loadOrGenerateKey(filepath.Join(dir, KeyFilename))
	if err != nil {
		return nil, err
	}
	pub := priv.Public().(ed25519.PublicKey)

	deviceID, err := fleetprotocol.DeviceID(pub)
	if err != nil {
		return nil, fmt.Errorf("derive device id: %w", err)
	}
	fingerprint := fleetprotocol.Fingerprint(deviceID)

	st, err := loadStateFile(filepath.Join(dir, StateFilename))
	if err != nil {
		return nil, err
	}
	st.DeviceID = deviceID
	st.Fingerprint = fingerprint
	if st.InconclusiveCounts == nil {
		st.InconclusiveCounts = make(map[int]int)
	}

	return &Store{
		dir:         dir,
		priv:        priv,
		pub:         pub,
		deviceID:    deviceID,
		fingerprint: fingerprint,
		state:       st,
	}, nil
}

// Dir returns the store's backing directory.
func (s *Store) Dir() string {
	return s.dir
}

// PrivateKey returns a copy of the device's Ed25519 private key.
func (s *Store) PrivateKey() ed25519.PrivateKey {
	out := make(ed25519.PrivateKey, len(s.priv))
	copy(out, s.priv)
	return out
}

// PublicKey returns a copy of the device's Ed25519 public key.
func (s *Store) PublicKey() ed25519.PublicKey {
	out := make(ed25519.PublicKey, len(s.pub))
	copy(out, s.pub)
	return out
}

// DeviceID returns the 64-char hex SHA-256 device ID derived from the public key.
func (s *Store) DeviceID() string {
	return s.deviceID
}

// Fingerprint returns the human-readable XXXX-XXXX-XXXX-XXXX fingerprint.
func (s *Store) Fingerprint() string {
	return s.fingerprint
}

// Snapshot returns a deep copy of the current in-memory state.
func (s *Store) Snapshot() State {
	s.mu.Lock()
	defer s.mu.Unlock()
	return cloneState(s.state)
}

// Update applies fn to a copy of the current state and atomically persists it
// to <dir>/state.json. If persistence fails, the in-memory state is unchanged.
func (s *Store) Update(fn func(*State)) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	next := cloneState(s.state)
	fn(&next)
	next.DeviceID = s.deviceID
	next.Fingerprint = s.fingerprint
	if next.InconclusiveCounts == nil {
		next.InconclusiveCounts = make(map[int]int)
	}

	if err := s.persistLocked(next); err != nil {
		return err
	}
	s.state = next
	return nil
}

// Save replaces the persisted state atomically with st.
func (s *Store) Save(st State) error {
	return s.Update(func(cur *State) {
		*cur = cloneState(st)
	})
}

// ClearSpareBuild atomically clears VerifiedSpareBuild and persists state.json.
func (s *Store) ClearSpareBuild() error {
	return s.Update(func(st *State) {
		st.VerifiedSpareBuild = nil
	})
}

func (s *Store) persistLocked(st State) error {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal state: %w", err)
	}
	data = append(data, '\n')
	if err := writeFileAtomic(filepath.Join(s.dir, StateFilename), data, filePerm); err != nil {
		return fmt.Errorf("persist state: %w", err)
	}
	return nil
}

func loadOrGenerateKey(path string) (ed25519.PrivateKey, error) {
	raw, err := os.ReadFile(path)
	if err == nil {
		if len(raw) != ed25519.SeedSize {
			return nil, fmt.Errorf("invalid key file %s: expected %d-byte seed, got %d bytes", path, ed25519.SeedSize, len(raw))
		}
		return ed25519.NewKeyFromSeed(raw), nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("read key file: %w", err)
	}

	seed := make([]byte, ed25519.SeedSize)
	if _, err := io.ReadFull(rand.Reader, seed); err != nil {
		return nil, fmt.Errorf("generate ed25519 seed: %w", err)
	}
	if err := writeFileAtomic(path, seed, filePerm); err != nil {
		return nil, fmt.Errorf("write key file: %w", err)
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

func loadStateFile(path string) (State, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return State{}, nil
		}
		return State{}, fmt.Errorf("read state file: %w", err)
	}
	var st State
	if err := json.Unmarshal(raw, &st); err != nil {
		return State{}, fmt.Errorf("unmarshal state file: %w", err)
	}
	return st, nil
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("fsync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("rename temp file: %w", err)
	}
	cleanup = false

	// Best-effort fsync of the parent directory to make the rename durable.
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

func cloneState(st State) State {
	out := st
	if st.VerifiedSpareBuild != nil {
		v := *st.VerifiedSpareBuild
		out.VerifiedSpareBuild = &v
	}
	if st.PendingReport != nil {
		ev := *st.PendingReport
		if ev.Reason != nil {
			r := *ev.Reason
			ev.Reason = &r
		}
		out.PendingReport = &ev
	}
	if st.InconclusiveCounts != nil {
		out.InconclusiveCounts = make(map[int]int, len(st.InconclusiveCounts))
		for k, v := range st.InconclusiveCounts {
			out.InconclusiveCounts[k] = v
		}
	}
	return out
}
