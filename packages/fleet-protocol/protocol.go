package fleetprotocol

import (
	"embed"
	"fmt"
	"regexp"
	"strings"
)

// VectorsFS embeds the canonical cross-language test vectors (vectors/*.json)
// so downstream Go packages (such as apps/fleet-agent) can load them directly.
//
//go:embed vectors/*.json
var VectorsFS embed.FS

const (
	ProtocolVersion = "bac-fleet-v1"

	PathEnroll  = "/v1/enroll"
	PathCheckin = "/v1/checkin"

	HeaderDevice    = "X-BAC-Device"
	HeaderTimestamp = "X-BAC-Timestamp"
	HeaderSignature = "X-BAC-Signature"
	HeaderUserAgent = "User-Agent"

	UserAgentPrefix = "bac-fleet-agent/"

	MaxBodyBytes            = 16 * 1024 // 16 KiB
	MaxClockSkewMs          = 5 * 60 * 1000
	DefaultCheckinIntervalS = 900
	MinCheckinIntervalS     = 60
	MaxCheckinIntervalS     = 86400

	Ed25519SeedBytes      = 32
	Ed25519PublicKeyBytes = 32
	Ed25519SignatureBytes = 64

	DeviceIDHexLength   = 64
	MaxUnitsPerCheckin  = 16
	MaxEventsPerCheckin = 32
	MaxBuildNumber      = 2147483647
	MaxUint32           = 4294967295
	MaxSafeInt          = 9007199254740991
	MinCPUTempMilliC    = -50000
	MaxCPUTempMilliC    = 150000
)

type Slot string

const (
	SlotA Slot = "A"
	SlotB Slot = "B"
)

type EnrollStatus string

const (
	EnrollStatusPending EnrollStatus = "pending"
	EnrollStatusActive  EnrollStatus = "active"
)

type UpdateState string

const (
	UpdateStateIdle         UpdateState = "idle"
	UpdateStateOffered      UpdateState = "offered"
	UpdateStateDownloading  UpdateState = "downloading"
	UpdateStateStaged       UpdateState = "staged"
	UpdateStateTrial        UpdateState = "trial"
	UpdateStateCommitted    UpdateState = "committed"
	UpdateStateRolledBack   UpdateState = "rolled_back"
	UpdateStateInconclusive UpdateState = "inconclusive"
	UpdateStateFailed       UpdateState = "failed"
)

type AgentEventState string

const (
	AgentEventDownloading  AgentEventState = "downloading"
	AgentEventStaged       AgentEventState = "staged"
	AgentEventTrial        AgentEventState = "trial"
	AgentEventCommitted    AgentEventState = "committed"
	AgentEventRolledBack   AgentEventState = "rolled_back"
	AgentEventInconclusive AgentEventState = "inconclusive"
	AgentEventFailed       AgentEventState = "failed"
)

type AttemptState string

const (
	AttemptStateOffered      AttemptState = "offered"
	AttemptStateDownloading  AttemptState = "downloading"
	AttemptStateStaged       AttemptState = "staged"
	AttemptStateTrial        AttemptState = "trial"
	AttemptStateCommitted    AttemptState = "committed"
	AttemptStateRolledBack   AttemptState = "rolled_back"
	AttemptStateInconclusive AttemptState = "inconclusive"
	AttemptStateFailed       AttemptState = "failed"
	AttemptStateExpired      AttemptState = "expired"
)

type DirectiveAction string

const (
	DirectiveActionNone     DirectiveAction = "none"
	DirectiveActionUpdate   DirectiveAction = "update"
	DirectiveActionRollback DirectiveAction = "rollback"
)

type ErrorCode string

const (
	ErrCodeBodyTooLarge             ErrorCode = "BODY_TOO_LARGE"
	ErrCodeInvalidMethod            ErrorCode = "INVALID_METHOD"
	ErrCodeInvalidPath              ErrorCode = "INVALID_PATH"
	ErrCodeInvalidDeviceID          ErrorCode = "INVALID_DEVICE_ID"
	ErrCodeInvalidTimestamp         ErrorCode = "INVALID_TIMESTAMP"
	ErrCodeTimestampOutOfWindow     ErrorCode = "TIMESTAMP_OUT_OF_WINDOW"
	ErrCodeTimestampNotMonotonic    ErrorCode = "TIMESTAMP_NOT_MONOTONIC"
	ErrCodeInvalidPublicKey         ErrorCode = "INVALID_PUBLIC_KEY"
	ErrCodeDeviceIDMismatch         ErrorCode = "DEVICE_ID_MISMATCH"
	ErrCodeInvalidSignatureEncoding ErrorCode = "INVALID_SIGNATURE_ENCODING"
	ErrCodeInvalidSignature         ErrorCode = "INVALID_SIGNATURE"
	ErrCodeInvalidJSON              ErrorCode = "INVALID_JSON"
	ErrCodeInvalidSchema            ErrorCode = "INVALID_SCHEMA"
)

// ProtocolError is a structured protocol error with a cross-language ErrorCode.
type ProtocolError struct {
	Code    ErrorCode
	Message string
}

func (e *ProtocolError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

func newProtocolError(code ErrorCode, format string, args ...any) *ProtocolError {
	return &ProtocolError{
		Code:    code,
		Message: fmt.Sprintf(format, args...),
	}
}

// Raspberry Pi firmware get_throttled bitmask (mailbox tag 0x00030046).
const (
	ThrottledUnderVoltageNow       uint32 = 0x00001
	ThrottledARMFreqCappedNow      uint32 = 0x00002
	ThrottledCurrentlyThrottled    uint32 = 0x00004
	ThrottledSoftTempLimitNow      uint32 = 0x00008
	ThrottledUnderVoltageOccurred  uint32 = 0x10000
	ThrottledARMFreqCappedOccurred uint32 = 0x20000
	ThrottledThrottlingOccurred    uint32 = 0x40000
	ThrottledSoftTempLimitOccurred uint32 = 0x80000
)

type DecodedThrottledFlags struct {
	UnderVoltageNow       bool
	ARMFreqCappedNow      bool
	CurrentlyThrottled    bool
	SoftTempLimitNow      bool
	UnderVoltageOccurred  bool
	ARMFreqCappedOccurred bool
	ThrottlingOccurred    bool
	SoftTempLimitOccurred bool
}

func DecodeThrottledFlags(flags uint32) DecodedThrottledFlags {
	return DecodedThrottledFlags{
		UnderVoltageNow:       flags&ThrottledUnderVoltageNow != 0,
		ARMFreqCappedNow:      flags&ThrottledARMFreqCappedNow != 0,
		CurrentlyThrottled:    flags&ThrottledCurrentlyThrottled != 0,
		SoftTempLimitNow:      flags&ThrottledSoftTempLimitNow != 0,
		UnderVoltageOccurred:  flags&ThrottledUnderVoltageOccurred != 0,
		ARMFreqCappedOccurred: flags&ThrottledARMFreqCappedOccurred != 0,
		ThrottlingOccurred:    flags&ThrottledThrottlingOccurred != 0,
		SoftTempLimitOccurred: flags&ThrottledSoftTempLimitOccurred != 0,
	}
}

var userAgentVersionRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$`)

func FormatUserAgent(version string) (string, error) {
	if !userAgentVersionRe.MatchString(version) {
		return "", fmt.Errorf("invalid fleet-agent version for User-Agent: %q", version)
	}
	return UserAgentPrefix + version, nil
}

func IsValidUserAgent(value string) bool {
	if !strings.HasPrefix(value, UserAgentPrefix) {
		return false
	}
	return userAgentVersionRe.MatchString(strings.TrimPrefix(value, UserAgentPrefix))
}
