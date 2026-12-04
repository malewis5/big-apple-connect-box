package fleetprotocol

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var (
	boardRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	clockHHMMRe = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)
)

type EnrollRequest struct {
	PublicKey string  `json:"public_key"`
	Board     string  `json:"board"`
	Build     int     `json:"build"`
	Version   *string `json:"version,omitempty"`
}

type EnrollResponse struct {
	DeviceID    string       `json:"device_id"`
	Fingerprint string       `json:"fingerprint"`
	Status      EnrollStatus `json:"status"`
	RetryAfterS *int         `json:"retry_after_s,omitempty"`
}

type HealthSnapshot struct {
	UptimeS           int64   `json:"uptime_s"`
	DataFreeBytes     int64   `json:"data_free_bytes"`
	DataTotalBytes    *int64  `json:"data_total_bytes,omitempty"`
	MemAvailableBytes int64   `json:"mem_available_bytes"`
	MemTotalBytes     *int64  `json:"mem_total_bytes,omitempty"`
	CPUTempMilliC     *int    `json:"cpu_temp_millic"`
	ThrottledFlags    *uint32 `json:"throttled_flags"`
}

type UnitStatus struct {
	Name          string  `json:"name"`
	ActiveState   string  `json:"active_state"`
	SubState      *string `json:"sub_state,omitempty"`
	LastRanAtMs   *int64  `json:"last_ran_at_ms"`
	ProgramFailed bool    `json:"program_failed"`
	ExitStatus    *int    `json:"exit_status,omitempty"`
}

type UpdateEvent struct {
	ID          string          `json:"id"`
	AttemptID   string          `json:"attempt_id"`
	State       AgentEventState `json:"state"`
	TimestampMs int64           `json:"timestamp_ms"`
	Build       int             `json:"build"`
	Reason      *string         `json:"reason,omitempty"`
}

type CheckinRequest struct {
	Board          string         `json:"board"`
	Build          int            `json:"build"`
	Version        string         `json:"version"`
	ActiveSlot     Slot           `json:"active_slot"`
	SlotCommitted  bool           `json:"slot_committed"`
	CommittedFloor int            `json:"committed_floor"`
	UpdateState    UpdateState    `json:"update_state"`
	AttemptID      *string        `json:"attempt_id,omitempty"`
	SpareBuild     *int           `json:"spare_build,omitempty"`
	Health         HealthSnapshot `json:"health"`
	Units          []UnitStatus   `json:"units"`
	Events         []UpdateEvent  `json:"events"`
}

type RebootWindowUTC struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

type ReleaseOffer struct {
	Build     int    `json:"build"`
	Version   string `json:"version"`
	URL       string `json:"url"`
	SizeBytes int64  `json:"size_bytes"`
}

type Directive struct {
	Action          DirectiveAction  `json:"action"`
	AttemptID       string           `json:"attempt_id,omitempty"`
	Release         *ReleaseOffer    `json:"release,omitempty"`
	RebootWindowUTC *RebootWindowUTC `json:"reboot_window_utc,omitempty"`
	PreferSpareSlot *bool            `json:"prefer_spare_slot,omitempty"`
}

type CheckinResponse struct {
	CheckinIntervalS int       `json:"checkin_interval_s"`
	Directive        Directive `json:"directive"`
}

type VerifiedEnrollRequest struct {
	VerifiedSignedRequest
	Payload EnrollRequest
}

type VerifiedCheckinRequest struct {
	VerifiedSignedRequest
	Payload CheckinRequest
}

// Strict JSON parsing helpers guaranteeing exact key names, no unknown keys,
// no missing required fields, and strict integer/boolean/string types matching Zod.

func decodeStrictObject(raw []byte) (map[string]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, newProtocolError(ErrCodeInvalidSchema, "expected JSON object")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()

	var obj map[string]json.RawMessage
	if err := dec.Decode(&obj); err != nil {
		return nil, newProtocolError(ErrCodeInvalidJSON, "failed to parse JSON object: %v", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, newProtocolError(ErrCodeInvalidJSON, "unexpected trailing tokens in JSON")
	}
	if obj == nil {
		return nil, newProtocolError(ErrCodeInvalidSchema, "expected non-null JSON object")
	}
	return obj, nil
}

func checkAllowedKeys(obj map[string]json.RawMessage, allowed map[string]bool) error {
	for k := range obj {
		if !allowed[k] {
			return newProtocolError(ErrCodeInvalidSchema, "unknown key %q", k)
		}
	}
	return nil
}

func isJSONNull(raw json.RawMessage) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

func parseJSONString(raw json.RawMessage, field string) (string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '"' {
		return "", newProtocolError(ErrCodeInvalidSchema, "%s must be a string", field)
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return "", newProtocolError(ErrCodeInvalidSchema, "%s must be a string", field)
	}
	return s, nil
}

func parseJSONBool(raw json.RawMessage, field string) (bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if !bytes.Equal(trimmed, []byte("true")) && !bytes.Equal(trimmed, []byte("false")) {
		return false, newProtocolError(ErrCodeInvalidSchema, "%s must be a boolean", field)
	}
	var b bool
	if err := json.Unmarshal(trimmed, &b); err != nil {
		return false, newProtocolError(ErrCodeInvalidSchema, "%s must be a boolean", field)
	}
	return b, nil
}

func parseJSONInt64(raw json.RawMessage, field string, minVal, maxVal int64) (int64, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] == '"' || bytes.Equal(trimmed, []byte("null")) ||
		bytes.Equal(trimmed, []byte("true")) || bytes.Equal(trimmed, []byte("false")) {
		return 0, newProtocolError(ErrCodeInvalidSchema, "%s must be an integer", field)
	}
	s := string(trimmed)
	// Reject floats and scientific notation if they are non-integers or have fractional parts.
	if strings.ContainsAny(s, ".eE") {
		return 0, newProtocolError(ErrCodeInvalidSchema, "%s must be an integer", field)
	}
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return 0, newProtocolError(ErrCodeInvalidSchema, "%s must be an integer", field)
	}
	if v < minVal || v > maxVal {
		return 0, newProtocolError(ErrCodeInvalidSchema, "%s must be between %d and %d", field, minVal, maxVal)
	}
	return v, nil
}

func parseJSONArray(raw json.RawMessage, field string) ([]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil, newProtocolError(ErrCodeInvalidSchema, "%s must be an array", field)
	}
	var arr []json.RawMessage
	if err := json.Unmarshal(trimmed, &arr); err != nil {
		return nil, newProtocolError(ErrCodeInvalidSchema, "%s must be an array", field)
	}
	return arr, nil
}

func validateNonEmptyText(s, field string, maxLen int) error {
	if len(s) == 0 || len(s) > maxLen || strings.TrimSpace(s) == "" || strings.ContainsAny(s, "\r\n\x00") {
		return newProtocolError(ErrCodeInvalidSchema, "%s must be non-empty single-line text (max %d chars)", field, maxLen)
	}
	return nil
}

func validateBoard(board string) error {
	if !boardRe.MatchString(board) {
		return newProtocolError(ErrCodeInvalidSchema, "board must match ^[a-z0-9][a-z0-9._-]{0,63}$")
	}
	return nil
}

func validateHTTPSURL(raw string) error {
	if len(raw) == 0 || len(raw) > 2048 {
		return newProtocolError(ErrCodeInvalidSchema, "url must be 1..2048 chars")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return newProtocolError(ErrCodeInvalidSchema, "url must be a valid https:// URL")
	}
	return nil
}

func parseRawJSONRoot(body []byte, maxBodyBytes int) (map[string]json.RawMessage, error) {
	if err := ValidateBodySize(body, maxBodyBytes); err != nil {
		return nil, err
	}
	// First check general JSON validity so syntax errors return INVALID_JSON.
	if !json.Valid(body) {
		return nil, newProtocolError(ErrCodeInvalidJSON, "invalid JSON syntax")
	}
	return decodeStrictObject(body)
}

func ParseEnrollRequestJSON(body []byte) (*EnrollRequest, error) {
	return parseEnrollRequestJSONWithLimit(body, MaxBodyBytes)
}

func parseEnrollRequestJSONWithLimit(body []byte, maxBodyBytes int) (*EnrollRequest, error) {
	obj, err := parseRawJSONRoot(body, maxBodyBytes)
	if err != nil {
		return nil, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"public_key": true,
		"board":      true,
		"build":      true,
		"version":    true,
	}); err != nil {
		return nil, err
	}

	pkRaw, ok := obj["public_key"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "public_key is required")
	}
	pk, err := parseJSONString(pkRaw, "public_key")
	if err != nil {
		return nil, err
	}
	if _, err := DecodePublicKey(pk); err != nil {
		return nil, newProtocolError(ErrCodeInvalidSchema, "public_key must be canonical standard base64 of a 32-byte Ed25519 public key")
	}

	boardRaw, ok := obj["board"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "board is required")
	}
	board, err := parseJSONString(boardRaw, "board")
	if err != nil {
		return nil, err
	}
	if err := validateBoard(board); err != nil {
		return nil, err
	}

	buildRaw, ok := obj["build"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "build is required")
	}
	build64, err := parseJSONInt64(buildRaw, "build", 1, MaxBuildNumber)
	if err != nil {
		return nil, err
	}

	var version *string
	if verRaw, exists := obj["version"]; exists {
		v, err := parseJSONString(verRaw, "version")
		if err != nil {
			return nil, err
		}
		if err := validateNonEmptyText(v, "version", 128); err != nil {
			return nil, err
		}
		version = &v
	}

	return &EnrollRequest{
		PublicKey: pk,
		Board:     board,
		Build:     int(build64),
		Version:   version,
	}, nil
}

func ParseEnrollResponseJSON(body []byte) (*EnrollResponse, error) {
	obj, err := parseRawJSONRoot(body, MaxBodyBytes)
	if err != nil {
		return nil, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"device_id":     true,
		"fingerprint":   true,
		"status":        true,
		"retry_after_s": true,
	}); err != nil {
		return nil, err
	}

	devRaw, ok := obj["device_id"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "device_id is required")
	}
	deviceID, err := parseJSONString(devRaw, "device_id")
	if err != nil {
		return nil, err
	}
	if !IsValidDeviceID(deviceID) {
		return nil, newProtocolError(ErrCodeInvalidSchema, "device_id must be 64 lowercase hex chars")
	}

	fpRaw, ok := obj["fingerprint"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "fingerprint is required")
	}
	fp, err := parseJSONString(fpRaw, "fingerprint")
	if err != nil {
		return nil, err
	}
	expectedFP, err := FormatDeviceFingerprint(deviceID)
	if err != nil || !IsValidFingerprint(fp) || fp != expectedFP {
		return nil, newProtocolError(ErrCodeInvalidSchema, "fingerprint does not match device_id")
	}

	statusRaw, ok := obj["status"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "status is required")
	}
	statusStr, err := parseJSONString(statusRaw, "status")
	if err != nil {
		return nil, err
	}
	status := EnrollStatus(statusStr)
	if status != EnrollStatusPending && status != EnrollStatusActive {
		return nil, newProtocolError(ErrCodeInvalidSchema, "invalid enroll status %q", statusStr)
	}

	var retryAfter *int
	if retryRaw, exists := obj["retry_after_s"]; exists {
		v, err := parseJSONInt64(retryRaw, "retry_after_s", 1, MaxCheckinIntervalS)
		if err != nil {
			return nil, err
		}
		iv := int(v)
		retryAfter = &iv
	}

	return &EnrollResponse{
		DeviceID:    deviceID,
		Fingerprint: fp,
		Status:      status,
		RetryAfterS: retryAfter,
	}, nil
}

func parseHealthSnapshot(raw json.RawMessage) (HealthSnapshot, error) {
	obj, err := decodeStrictObject(raw)
	if err != nil {
		return HealthSnapshot{}, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"uptime_s":            true,
		"data_free_bytes":     true,
		"data_total_bytes":    true,
		"mem_available_bytes": true,
		"mem_total_bytes":     true,
		"cpu_temp_millic":     true,
		"throttled_flags":     true,
	}); err != nil {
		return HealthSnapshot{}, err
	}

	uptimeRaw, ok := obj["uptime_s"]
	if !ok {
		return HealthSnapshot{}, newProtocolError(ErrCodeInvalidSchema, "health.uptime_s is required")
	}
	uptimeS, err := parseJSONInt64(uptimeRaw, "health.uptime_s", 0, MaxSafeInt)
	if err != nil {
		return HealthSnapshot{}, err
	}

	dataFreeRaw, ok := obj["data_free_bytes"]
	if !ok {
		return HealthSnapshot{}, newProtocolError(ErrCodeInvalidSchema, "health.data_free_bytes is required")
	}
	dataFree, err := parseJSONInt64(dataFreeRaw, "health.data_free_bytes", 0, MaxSafeInt)
	if err != nil {
		return HealthSnapshot{}, err
	}

	var dataTotal *int64
	if rawVal, exists := obj["data_total_bytes"]; exists && !isJSONNull(rawVal) {
		v, err := parseJSONInt64(rawVal, "health.data_total_bytes", 0, MaxSafeInt)
		if err != nil {
			return HealthSnapshot{}, err
		}
		dataTotal = &v
	}

	memAvailRaw, ok := obj["mem_available_bytes"]
	if !ok {
		return HealthSnapshot{}, newProtocolError(ErrCodeInvalidSchema, "health.mem_available_bytes is required")
	}
	memAvail, err := parseJSONInt64(memAvailRaw, "health.mem_available_bytes", 0, MaxSafeInt)
	if err != nil {
		return HealthSnapshot{}, err
	}

	var memTotal *int64
	if rawVal, exists := obj["mem_total_bytes"]; exists && !isJSONNull(rawVal) {
		v, err := parseJSONInt64(rawVal, "health.mem_total_bytes", 0, MaxSafeInt)
		if err != nil {
			return HealthSnapshot{}, err
		}
		memTotal = &v
	}

	cpuRaw, ok := obj["cpu_temp_millic"]
	if !ok {
		return HealthSnapshot{}, newProtocolError(ErrCodeInvalidSchema, "health.cpu_temp_millic is required")
	}
	var cpuTemp *int
	if !isJSONNull(cpuRaw) {
		v, err := parseJSONInt64(cpuRaw, "health.cpu_temp_millic", MinCPUTempMilliC, MaxCPUTempMilliC)
		if err != nil {
			return HealthSnapshot{}, err
		}
		iv := int(v)
		cpuTemp = &iv
	}

	throtRaw, ok := obj["throttled_flags"]
	if !ok {
		return HealthSnapshot{}, newProtocolError(ErrCodeInvalidSchema, "health.throttled_flags is required")
	}
	var throttled *uint32
	if !isJSONNull(throtRaw) {
		v, err := parseJSONInt64(throtRaw, "health.throttled_flags", 0, MaxUint32)
		if err != nil {
			return HealthSnapshot{}, err
		}
		uv := uint32(v)
		throttled = &uv
	}

	return HealthSnapshot{
		UptimeS:           uptimeS,
		DataFreeBytes:     dataFree,
		DataTotalBytes:    dataTotal,
		MemAvailableBytes: memAvail,
		MemTotalBytes:     memTotal,
		CPUTempMilliC:     cpuTemp,
		ThrottledFlags:    throttled,
	}, nil
}

func parseUnitStatus(raw json.RawMessage) (UnitStatus, error) {
	obj, err := decodeStrictObject(raw)
	if err != nil {
		return UnitStatus{}, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"name":           true,
		"active_state":   true,
		"sub_state":      true,
		"last_ran_at_ms": true,
		"program_failed": true,
		"exit_status":    true,
	}); err != nil {
		return UnitStatus{}, err
	}

	nameRaw, ok := obj["name"]
	if !ok {
		return UnitStatus{}, newProtocolError(ErrCodeInvalidSchema, "unit.name is required")
	}
	name, err := parseJSONString(nameRaw, "unit.name")
	if err != nil {
		return UnitStatus{}, err
	}
	if err := validateNonEmptyText(name, "unit.name", 128); err != nil {
		return UnitStatus{}, err
	}

	activeRaw, ok := obj["active_state"]
	if !ok {
		return UnitStatus{}, newProtocolError(ErrCodeInvalidSchema, "unit.active_state is required")
	}
	activeState, err := parseJSONString(activeRaw, "unit.active_state")
	if err != nil {
		return UnitStatus{}, err
	}
	if err := validateNonEmptyText(activeState, "unit.active_state", 64); err != nil {
		return UnitStatus{}, err
	}

	var subState *string
	if subRaw, exists := obj["sub_state"]; exists && !isJSONNull(subRaw) {
		s, err := parseJSONString(subRaw, "unit.sub_state")
		if err != nil {
			return UnitStatus{}, err
		}
		if err := validateNonEmptyText(s, "unit.sub_state", 64); err != nil {
			return UnitStatus{}, err
		}
		subState = &s
	}

	lastRanRaw, ok := obj["last_ran_at_ms"]
	if !ok {
		return UnitStatus{}, newProtocolError(ErrCodeInvalidSchema, "unit.last_ran_at_ms is required")
	}
	var lastRan *int64
	if !isJSONNull(lastRanRaw) {
		v, err := parseJSONInt64(lastRanRaw, "unit.last_ran_at_ms", 0, MaxSafeInt)
		if err != nil {
			return UnitStatus{}, err
		}
		lastRan = &v
	}

	failedRaw, ok := obj["program_failed"]
	if !ok {
		return UnitStatus{}, newProtocolError(ErrCodeInvalidSchema, "unit.program_failed is required")
	}
	programFailed, err := parseJSONBool(failedRaw, "unit.program_failed")
	if err != nil {
		return UnitStatus{}, err
	}

	var exitStatus *int
	if exitRaw, exists := obj["exit_status"]; exists && !isJSONNull(exitRaw) {
		v, err := parseJSONInt64(exitRaw, "unit.exit_status", 0, 255)
		if err != nil {
			return UnitStatus{}, err
		}
		iv := int(v)
		exitStatus = &iv
	}

	return UnitStatus{
		Name:          name,
		ActiveState:   activeState,
		SubState:      subState,
		LastRanAtMs:   lastRan,
		ProgramFailed: programFailed,
		ExitStatus:    exitStatus,
	}, nil
}

func isValidAgentEventState(s AgentEventState) bool {
	switch s {
	case AgentEventDownloading,
		AgentEventStaged,
		AgentEventTrial,
		AgentEventCommitted,
		AgentEventRolledBack,
		AgentEventInconclusive,
		AgentEventFailed:
		return true
	default:
		return false
	}
}

func isValidUpdateState(s UpdateState) bool {
	switch s {
	case UpdateStateIdle,
		UpdateStateOffered,
		UpdateStateDownloading,
		UpdateStateStaged,
		UpdateStateTrial,
		UpdateStateCommitted,
		UpdateStateRolledBack,
		UpdateStateInconclusive,
		UpdateStateFailed:
		return true
	default:
		return false
	}
}

func parseUpdateEvent(raw json.RawMessage) (UpdateEvent, error) {
	obj, err := decodeStrictObject(raw)
	if err != nil {
		return UpdateEvent{}, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"id":           true,
		"attempt_id":   true,
		"state":        true,
		"timestamp_ms": true,
		"build":        true,
		"reason":       true,
	}); err != nil {
		return UpdateEvent{}, err
	}

	idRaw, ok := obj["id"]
	if !ok {
		return UpdateEvent{}, newProtocolError(ErrCodeInvalidSchema, "event.id is required")
	}
	id, err := parseJSONString(idRaw, "event.id")
	if err != nil {
		return UpdateEvent{}, err
	}
	if err := validateNonEmptyText(id, "event.id", 128); err != nil {
		return UpdateEvent{}, err
	}

	attemptRaw, ok := obj["attempt_id"]
	if !ok {
		return UpdateEvent{}, newProtocolError(ErrCodeInvalidSchema, "event.attempt_id is required")
	}
	attemptID, err := parseJSONString(attemptRaw, "event.attempt_id")
	if err != nil {
		return UpdateEvent{}, err
	}
	if err := validateNonEmptyText(attemptID, "event.attempt_id", 128); err != nil {
		return UpdateEvent{}, err
	}

	stateRaw, ok := obj["state"]
	if !ok {
		return UpdateEvent{}, newProtocolError(ErrCodeInvalidSchema, "event.state is required")
	}
	stateStr, err := parseJSONString(stateRaw, "event.state")
	if err != nil {
		return UpdateEvent{}, err
	}
	state := AgentEventState(stateStr)
	if !isValidAgentEventState(state) {
		return UpdateEvent{}, newProtocolError(ErrCodeInvalidSchema, "invalid event.state %q", stateStr)
	}

	tsRaw, ok := obj["timestamp_ms"]
	if !ok {
		return UpdateEvent{}, newProtocolError(ErrCodeInvalidSchema, "event.timestamp_ms is required")
	}
	ts, err := parseJSONInt64(tsRaw, "event.timestamp_ms", 0, MaxSafeInt)
	if err != nil {
		return UpdateEvent{}, err
	}

	buildRaw, ok := obj["build"]
	if !ok {
		return UpdateEvent{}, newProtocolError(ErrCodeInvalidSchema, "event.build is required")
	}
	build64, err := parseJSONInt64(buildRaw, "event.build", 1, MaxBuildNumber)
	if err != nil {
		return UpdateEvent{}, err
	}

	var reason *string
	if reasonRaw, exists := obj["reason"]; exists && !isJSONNull(reasonRaw) {
		r, err := parseJSONString(reasonRaw, "event.reason")
		if err != nil {
			return UpdateEvent{}, err
		}
		if err := validateNonEmptyText(r, "event.reason", 256); err != nil {
			return UpdateEvent{}, err
		}
		reason = &r
	}

	return UpdateEvent{
		ID:          id,
		AttemptID:   attemptID,
		State:       state,
		TimestampMs: ts,
		Build:       int(build64),
		Reason:      reason,
	}, nil
}

func ParseCheckinRequestJSON(body []byte) (*CheckinRequest, error) {
	return parseCheckinRequestJSONWithLimit(body, MaxBodyBytes)
}

func parseCheckinRequestJSONWithLimit(body []byte, maxBodyBytes int) (*CheckinRequest, error) {
	obj, err := parseRawJSONRoot(body, maxBodyBytes)
	if err != nil {
		return nil, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"board":           true,
		"build":           true,
		"version":         true,
		"active_slot":     true,
		"slot_committed":  true,
		"committed_floor": true,
		"update_state":    true,
		"attempt_id":      true,
		"spare_build":     true,
		"health":          true,
		"units":           true,
		"events":          true,
	}); err != nil {
		return nil, err
	}

	boardRaw, ok := obj["board"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "board is required")
	}
	board, err := parseJSONString(boardRaw, "board")
	if err != nil {
		return nil, err
	}
	if err := validateBoard(board); err != nil {
		return nil, err
	}

	buildRaw, ok := obj["build"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "build is required")
	}
	build64, err := parseJSONInt64(buildRaw, "build", 1, MaxBuildNumber)
	if err != nil {
		return nil, err
	}

	verRaw, ok := obj["version"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "version is required")
	}
	version, err := parseJSONString(verRaw, "version")
	if err != nil {
		return nil, err
	}
	if err := validateNonEmptyText(version, "version", 128); err != nil {
		return nil, err
	}

	slotRaw, ok := obj["active_slot"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "active_slot is required")
	}
	slotStr, err := parseJSONString(slotRaw, "active_slot")
	if err != nil {
		return nil, err
	}
	slot := Slot(slotStr)
	if slot != SlotA && slot != SlotB {
		return nil, newProtocolError(ErrCodeInvalidSchema, "active_slot must be A or B")
	}

	committedRaw, ok := obj["slot_committed"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "slot_committed is required")
	}
	slotCommitted, err := parseJSONBool(committedRaw, "slot_committed")
	if err != nil {
		return nil, err
	}

	floorRaw, ok := obj["committed_floor"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "committed_floor is required")
	}
	floor64, err := parseJSONInt64(floorRaw, "committed_floor", 1, MaxBuildNumber)
	if err != nil {
		return nil, err
	}

	stateRaw, ok := obj["update_state"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "update_state is required")
	}
	stateStr, err := parseJSONString(stateRaw, "update_state")
	if err != nil {
		return nil, err
	}
	updateState := UpdateState(stateStr)
	if !isValidUpdateState(updateState) {
		return nil, newProtocolError(ErrCodeInvalidSchema, "invalid update_state %q", stateStr)
	}

	var attemptID *string
	if attemptRaw, exists := obj["attempt_id"]; exists && !isJSONNull(attemptRaw) {
		s, err := parseJSONString(attemptRaw, "attempt_id")
		if err != nil {
			return nil, err
		}
		if err := validateNonEmptyText(s, "attempt_id", 128); err != nil {
			return nil, err
		}
		attemptID = &s
	}

	var spareBuild *int
	if spareRaw, exists := obj["spare_build"]; exists && !isJSONNull(spareRaw) {
		v, err := parseJSONInt64(spareRaw, "spare_build", 1, MaxBuildNumber)
		if err != nil {
			return nil, err
		}
		iv := int(v)
		spareBuild = &iv
	}

	healthRaw, ok := obj["health"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "health is required")
	}
	health, err := parseHealthSnapshot(healthRaw)
	if err != nil {
		return nil, err
	}

	unitsRaw, ok := obj["units"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "units is required")
	}
	unitsArr, err := parseJSONArray(unitsRaw, "units")
	if err != nil {
		return nil, err
	}
	if len(unitsArr) > MaxUnitsPerCheckin {
		return nil, newProtocolError(ErrCodeInvalidSchema, "units exceeds max length %d", MaxUnitsPerCheckin)
	}
	units := make([]UnitStatus, 0, len(unitsArr))
	for _, uRaw := range unitsArr {
		u, err := parseUnitStatus(uRaw)
		if err != nil {
			return nil, err
		}
		units = append(units, u)
	}

	eventsRaw, ok := obj["events"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "events is required")
	}
	eventsArr, err := parseJSONArray(eventsRaw, "events")
	if err != nil {
		return nil, err
	}
	if len(eventsArr) > MaxEventsPerCheckin {
		return nil, newProtocolError(ErrCodeInvalidSchema, "events exceeds max length %d", MaxEventsPerCheckin)
	}
	events := make([]UpdateEvent, 0, len(eventsArr))
	for _, eRaw := range eventsArr {
		ev, err := parseUpdateEvent(eRaw)
		if err != nil {
			return nil, err
		}
		events = append(events, ev)
	}

	return &CheckinRequest{
		Board:          board,
		Build:          int(build64),
		Version:        version,
		ActiveSlot:     slot,
		SlotCommitted:  slotCommitted,
		CommittedFloor: int(floor64),
		UpdateState:    updateState,
		AttemptID:      attemptID,
		SpareBuild:     spareBuild,
		Health:         health,
		Units:          units,
		Events:         events,
	}, nil
}

func parseRebootWindowUTC(raw json.RawMessage) (*RebootWindowUTC, error) {
	obj, err := decodeStrictObject(raw)
	if err != nil {
		return nil, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"start": true,
		"end":   true,
	}); err != nil {
		return nil, err
	}
	startRaw, ok := obj["start"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "reboot_window_utc.start is required")
	}
	start, err := parseJSONString(startRaw, "reboot_window_utc.start")
	if err != nil {
		return nil, err
	}
	if !clockHHMMRe.MatchString(start) {
		return nil, newProtocolError(ErrCodeInvalidSchema, "reboot_window_utc.start must be HH:MM (00:00-23:59)")
	}

	endRaw, ok := obj["end"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "reboot_window_utc.end is required")
	}
	end, err := parseJSONString(endRaw, "reboot_window_utc.end")
	if err != nil {
		return nil, err
	}
	if !clockHHMMRe.MatchString(end) {
		return nil, newProtocolError(ErrCodeInvalidSchema, "reboot_window_utc.end must be HH:MM (00:00-23:59)")
	}
	return &RebootWindowUTC{Start: start, End: end}, nil
}

func parseReleaseOffer(raw json.RawMessage) (*ReleaseOffer, error) {
	obj, err := decodeStrictObject(raw)
	if err != nil {
		return nil, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"build":      true,
		"version":    true,
		"url":        true,
		"size_bytes": true,
	}); err != nil {
		return nil, err
	}

	buildRaw, ok := obj["build"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "release.build is required")
	}
	build64, err := parseJSONInt64(buildRaw, "release.build", 1, MaxBuildNumber)
	if err != nil {
		return nil, err
	}

	verRaw, ok := obj["version"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "release.version is required")
	}
	version, err := parseJSONString(verRaw, "release.version")
	if err != nil {
		return nil, err
	}
	if err := validateNonEmptyText(version, "release.version", 128); err != nil {
		return nil, err
	}

	urlRaw, ok := obj["url"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "release.url is required")
	}
	urlStr, err := parseJSONString(urlRaw, "release.url")
	if err != nil {
		return nil, err
	}
	if err := validateHTTPSURL(urlStr); err != nil {
		return nil, err
	}

	sizeRaw, ok := obj["size_bytes"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "release.size_bytes is required")
	}
	sizeBytes, err := parseJSONInt64(sizeRaw, "release.size_bytes", 1, MaxSafeInt)
	if err != nil {
		return nil, err
	}

	return &ReleaseOffer{
		Build:     int(build64),
		Version:   version,
		URL:       urlStr,
		SizeBytes: sizeBytes,
	}, nil
}

func parseDirective(raw json.RawMessage) (Directive, error) {
	obj, err := decodeStrictObject(raw)
	if err != nil {
		return Directive{}, err
	}
	actionRaw, ok := obj["action"]
	if !ok {
		return Directive{}, newProtocolError(ErrCodeInvalidSchema, "directive.action is required")
	}
	actionStr, err := parseJSONString(actionRaw, "directive.action")
	if err != nil {
		return Directive{}, err
	}
	action := DirectiveAction(actionStr)

	switch action {
	case DirectiveActionNone:
		if err := checkAllowedKeys(obj, map[string]bool{"action": true}); err != nil {
			return Directive{}, err
		}
		return Directive{Action: DirectiveActionNone}, nil

	case DirectiveActionUpdate:
		if err := checkAllowedKeys(obj, map[string]bool{
			"action":            true,
			"attempt_id":        true,
			"release":           true,
			"reboot_window_utc": true,
		}); err != nil {
			return Directive{}, err
		}
		return parseReleaseDirective(action, obj)

	case DirectiveActionRollback:
		if err := checkAllowedKeys(obj, map[string]bool{
			"action":            true,
			"attempt_id":        true,
			"release":           true,
			"reboot_window_utc": true,
			"prefer_spare_slot": true,
		}); err != nil {
			return Directive{}, err
		}
		d, err := parseReleaseDirective(action, obj)
		if err != nil {
			return Directive{}, err
		}
		if prefRaw, exists := obj["prefer_spare_slot"]; exists {
			b, err := parseJSONBool(prefRaw, "directive.prefer_spare_slot")
			if err != nil {
				return Directive{}, err
			}
			d.PreferSpareSlot = &b
		}
		return d, nil

	default:
		return Directive{}, newProtocolError(ErrCodeInvalidSchema, "invalid directive.action %q", actionStr)
	}
}

func parseReleaseDirective(action DirectiveAction, obj map[string]json.RawMessage) (Directive, error) {
	attemptRaw, ok := obj["attempt_id"]
	if !ok {
		return Directive{}, newProtocolError(ErrCodeInvalidSchema, "directive.attempt_id is required")
	}
	attemptID, err := parseJSONString(attemptRaw, "directive.attempt_id")
	if err != nil {
		return Directive{}, err
	}
	if err := validateNonEmptyText(attemptID, "directive.attempt_id", 128); err != nil {
		return Directive{}, err
	}

	releaseRaw, ok := obj["release"]
	if !ok {
		return Directive{}, newProtocolError(ErrCodeInvalidSchema, "directive.release is required")
	}
	release, err := parseReleaseOffer(releaseRaw)
	if err != nil {
		return Directive{}, err
	}

	var window *RebootWindowUTC
	if winRaw, exists := obj["reboot_window_utc"]; exists && !isJSONNull(winRaw) {
		w, err := parseRebootWindowUTC(winRaw)
		if err != nil {
			return Directive{}, err
		}
		window = w
	}

	return Directive{
		Action:          action,
		AttemptID:       attemptID,
		Release:         release,
		RebootWindowUTC: window,
	}, nil
}

func ParseCheckinResponseJSON(body []byte) (*CheckinResponse, error) {
	obj, err := parseRawJSONRoot(body, MaxBodyBytes)
	if err != nil {
		return nil, err
	}
	if err := checkAllowedKeys(obj, map[string]bool{
		"checkin_interval_s": true,
		"directive":          true,
	}); err != nil {
		return nil, err
	}

	intervalRaw, ok := obj["checkin_interval_s"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "checkin_interval_s is required")
	}
	interval64, err := parseJSONInt64(intervalRaw, "checkin_interval_s", MinCheckinIntervalS, MaxCheckinIntervalS)
	if err != nil {
		return nil, err
	}

	dirRaw, ok := obj["directive"]
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSchema, "directive is required")
	}
	directive, err := parseDirective(dirRaw)
	if err != nil {
		return nil, err
	}

	return &CheckinResponse{
		CheckinIntervalS: int(interval64),
		Directive:        directive,
	}, nil
}

type VerifyEnrollRequestParams struct {
	Method         string
	Path           string
	Headers        http.Header
	Body           []byte
	NowMs          int64
	MaxClockSkewMs int64
	MaxBodyBytes   int
}

func VerifyEnrollRequest(params VerifyEnrollRequestParams) (*VerifiedEnrollRequest, error) {
	maxBody := params.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = MaxBodyBytes
	}
	if err := ValidateBodySize(params.Body, maxBody); err != nil {
		return nil, err
	}
	payload, err := parseEnrollRequestJSONWithLimit(params.Body, maxBody)
	if err != nil {
		return nil, err
	}
	method := params.Method
	if method == "" {
		method = http.MethodPost
	}
	path := params.Path
	if path == "" {
		path = PathEnroll
	}
	verified, err := VerifySignedRequest(VerifySignedRequestParams{
		Method:          method,
		Path:            path,
		Headers:         params.Headers,
		Body:            params.Body,
		PublicKeyBase64: payload.PublicKey,
		NowMs:           params.NowMs,
		MaxClockSkewMs:  params.MaxClockSkewMs,
		MaxBodyBytes:    maxBody,
	})
	if err != nil {
		return nil, err
	}
	return &VerifiedEnrollRequest{
		VerifiedSignedRequest: *verified,
		Payload:               *payload,
	}, nil
}

type VerifyCheckinRequestParams struct {
	Method                  string
	Path                    string
	Headers                 http.Header
	Body                    []byte
	PublicKeyBase64         string
	NowMs                   int64
	LastAcceptedTimestampMs *int64
	MaxClockSkewMs          int64
	MaxBodyBytes            int
}

func VerifyCheckinRequest(params VerifyCheckinRequestParams) (*VerifiedCheckinRequest, error) {
	maxBody := params.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = MaxBodyBytes
	}
	method := params.Method
	if method == "" {
		method = http.MethodPost
	}
	path := params.Path
	if path == "" {
		path = PathCheckin
	}
	verified, err := VerifySignedRequest(VerifySignedRequestParams{
		Method:                  method,
		Path:                    path,
		Headers:                 params.Headers,
		Body:                    params.Body,
		PublicKeyBase64:         params.PublicKeyBase64,
		NowMs:                   params.NowMs,
		LastAcceptedTimestampMs: params.LastAcceptedTimestampMs,
		MaxClockSkewMs:          params.MaxClockSkewMs,
		MaxBodyBytes:            maxBody,
	})
	if err != nil {
		return nil, err
	}
	payload, err := parseCheckinRequestJSONWithLimit(verified.BodyBytes, maxBody)
	if err != nil {
		return nil, err
	}
	return &VerifiedCheckinRequest{
		VerifiedSignedRequest: *verified,
		Payload:               *payload,
	}, nil
}
