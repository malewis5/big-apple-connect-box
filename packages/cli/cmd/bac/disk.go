package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/ulikunitz/xz"
	"howett.net/plist"
)

const (
	diskutilBin = "/usr/sbin/diskutil"
	sudoBin     = "/usr/bin/sudo"
	ddBin       = "/bin/dd"
	syncBin     = "/bin/sync"

	// DefaultMaxDiskBytes caps target drives at 64 GiB so external SSDs and
	// Time Machine drives can't be picked by mistake.
	DefaultMaxDiskBytes int64 = 64 << 30
)

var validDiskID = regexp.MustCompile(`^disk[1-9][0-9]*$`)

// Disk is a validated external physical drive that is safe to flash.
type Disk struct {
	ID          string
	DeviceNode  string
	RawNode     string
	Size        int64
	MediaName   string
	BusProtocol string
	Volumes     []string
}

// SkippedDisk records an external disk that was filtered out by the safety gate.
type SkippedDisk struct {
	ID     string
	Size   int64
	Reason string
}

type diskListPlist struct {
	WholeDisks            []string         `plist:"WholeDisks"`
	AllDisksAndPartitions []diskEntryPlist `plist:"AllDisksAndPartitions"`
}

type diskEntryPlist struct {
	DeviceIdentifier string               `plist:"DeviceIdentifier"`
	Content          string               `plist:"Content"`
	MountPoint       string               `plist:"MountPoint"`
	VolumeName       string               `plist:"VolumeName"`
	Partitions       []partitionInfoPlist `plist:"Partitions"`
}

type partitionInfoPlist struct {
	DeviceIdentifier string `plist:"DeviceIdentifier"`
	Content          string `plist:"Content"`
	MountPoint       string `plist:"MountPoint"`
	VolumeName       string `plist:"VolumeName"`
}

type diskInfoPlist struct {
	DeviceIdentifier               string `plist:"DeviceIdentifier"`
	DeviceNode                     string `plist:"DeviceNode"`
	MediaName                      string `plist:"MediaName"`
	BusProtocol                    string `plist:"BusProtocol"`
	MountPoint                     string `plist:"MountPoint"`
	VolumeName                     string `plist:"VolumeName"`
	VirtualOrPhysical              string `plist:"VirtualOrPhysical"`
	TotalSize                      int64  `plist:"TotalSize"`
	Internal                       *bool  `plist:"Internal"`
	WholeDisk                      bool   `plist:"WholeDisk"`
	Writable                       bool   `plist:"Writable"`
	WritableMedia                  bool   `plist:"WritableMedia"`
	RemovableMediaOrExternalDevice bool   `plist:"RemovableMediaOrExternalDevice"`
	SystemImage                    bool   `plist:"SystemImage"`
}

func requireMacOS() error {
	if runtime.GOOS != "darwin" {
		return fmt.Errorf("bac currently supports macOS (darwin); detected %s", runtime.GOOS)
	}
	return nil
}

func listExternalDisks(maxBytes int64) ([]Disk, []SkippedDisk, error) {
	if err := requireMacOS(); err != nil {
		return nil, nil, err
	}
	listRaw, err := runCmd(diskutilBin, "list", "-plist", "external", "physical")
	if err != nil {
		return nil, nil, fmt.Errorf("list external disks: %w", err)
	}
	list, err := parseDiskList(listRaw)
	if err != nil {
		return nil, nil, err
	}

	entriesByID := make(map[string]diskEntryPlist, len(list.AllDisksAndPartitions))
	for _, entry := range list.AllDisksAndPartitions {
		entriesByID[entry.DeviceIdentifier] = entry
	}

	var safe []Disk
	var skipped []SkippedDisk
	for _, id := range list.WholeDisks {
		infoRaw, err := runCmd(diskutilBin, "info", "-plist", id)
		if err != nil {
			skipped = append(skipped, SkippedDisk{ID: id, Reason: fmt.Sprintf("could not inspect: %v", err)})
			continue
		}
		info, err := parseDiskInfo(infoRaw)
		if err != nil {
			skipped = append(skipped, SkippedDisk{ID: id, Reason: fmt.Sprintf("could not parse info: %v", err)})
			continue
		}
		if info.DeviceIdentifier != id {
			skipped = append(skipped, SkippedDisk{ID: id, Reason: fmt.Sprintf("mismatched identifier %q", info.DeviceIdentifier)})
			continue
		}
		disk, err := validateDisk(info, entriesByID[id], maxBytes)
		if err != nil {
			skipped = append(skipped, SkippedDisk{ID: id, Size: info.TotalSize, Reason: err.Error()})
			continue
		}
		safe = append(safe, disk)
	}
	return safe, skipped, nil
}

func parseDiskList(data []byte) (diskListPlist, error) {
	var parsed diskListPlist
	if _, err := plist.Unmarshal(data, &parsed); err != nil {
		return diskListPlist{}, fmt.Errorf("parse diskutil list plist: %w", err)
	}
	return parsed, nil
}

func parseDiskInfo(data []byte) (diskInfoPlist, error) {
	var parsed diskInfoPlist
	if _, err := plist.Unmarshal(data, &parsed); err != nil {
		return diskInfoPlist{}, fmt.Errorf("parse diskutil info plist: %w", err)
	}
	return parsed, nil
}

// validateDisk enforces all safety invariants before a disk can be listed or flashed.
func validateDisk(info diskInfoPlist, entry diskEntryPlist, maxBytes int64) (Disk, error) {
	if !validDiskID.MatchString(info.DeviceIdentifier) {
		return Disk{}, fmt.Errorf("disallowed device identifier %q", info.DeviceIdentifier)
	}
	if info.Internal == nil {
		return Disk{}, errors.New("missing Internal flag")
	}
	if *info.Internal {
		return Disk{}, errors.New("internal drive")
	}
	if info.VirtualOrPhysical != "Physical" && info.VirtualOrPhysical != "Unknown" {
		return Disk{}, fmt.Errorf("non-physical disk (%q)", info.VirtualOrPhysical)
	}
	if info.SystemImage {
		return Disk{}, errors.New("system image")
	}
	if !info.WholeDisk {
		return Disk{}, errors.New("not a whole disk")
	}
	if !info.RemovableMediaOrExternalDevice {
		return Disk{}, errors.New("not removable or external")
	}
	if !info.Writable || !info.WritableMedia {
		return Disk{}, errors.New("read-only media")
	}
	if info.TotalSize <= 0 {
		return Disk{}, errors.New("empty or unreadable media (0 bytes)")
	}
	if maxBytes > 0 && info.TotalSize > maxBytes {
		return Disk{}, fmt.Errorf("larger than %s safety cap (%s)", formatBytes(maxBytes), formatBytes(info.TotalSize))
	}

	for _, content := range collectPartitionContents(entry) {
		if isProtectedMacPartition(content) {
			return Disk{}, fmt.Errorf("contains macOS partition (%s)", content)
		}
	}

	for _, mp := range collectMountPoints(info, entry) {
		if isSystemMountPoint(mp) {
			return Disk{}, fmt.Errorf("contains system mount point %q", mp)
		}
	}

	node := info.DeviceNode
	if node == "" {
		node = "/dev/" + info.DeviceIdentifier
	}
	if node != "/dev/"+info.DeviceIdentifier {
		return Disk{}, fmt.Errorf("unexpected device node %q for %s", node, info.DeviceIdentifier)
	}

	return Disk{
		ID:          info.DeviceIdentifier,
		DeviceNode:  node,
		RawNode:     "/dev/r" + info.DeviceIdentifier,
		Size:        info.TotalSize,
		MediaName:   strings.TrimSpace(info.MediaName),
		BusProtocol: strings.TrimSpace(info.BusProtocol),
		Volumes:     collectVolumes(info, entry),
	}, nil
}

func collectPartitionContents(entry diskEntryPlist) []string {
	var out []string
	if entry.Content != "" {
		out = append(out, entry.Content)
	}
	for _, p := range entry.Partitions {
		if p.Content != "" {
			out = append(out, p.Content)
		}
	}
	return out
}

func isProtectedMacPartition(content string) bool {
	switch content {
	case "Apple_APFS", "Apple_APFS_Container", "Apple_HFS", "Apple_CoreStorage":
		return true
	default:
		return false
	}
}

func collectMountPoints(info diskInfoPlist, entry diskEntryPlist) []string {
	var out []string
	if info.MountPoint != "" {
		out = append(out, info.MountPoint)
	}
	if entry.MountPoint != "" {
		out = append(out, entry.MountPoint)
	}
	for _, p := range entry.Partitions {
		if p.MountPoint != "" {
			out = append(out, p.MountPoint)
		}
	}
	return out
}

func collectVolumes(info diskInfoPlist, entry diskEntryPlist) []string {
	var out []string
	add := func(name string) {
		name = strings.TrimSpace(name)
		if name != "" && !slices.Contains(out, name) {
			out = append(out, name)
		}
	}
	add(info.VolumeName)
	add(entry.VolumeName)
	for _, p := range entry.Partitions {
		add(p.VolumeName)
	}
	return out
}

func isSystemMountPoint(mp string) bool {
	cleaned := filepath.Clean(mp)
	switch {
	case cleaned == "/":
		return true
	case cleaned == "/System" || strings.HasPrefix(cleaned, "/System/"):
		return true
	case cleaned == "/Users" || strings.HasPrefix(cleaned, "/Users/"):
		return true
	case cleaned == "/Applications" || strings.HasPrefix(cleaned, "/Applications/"):
		return true
	case cleaned == "/Library" || strings.HasPrefix(cleaned, "/Library/"):
		return true
	case cleaned == "/private" || strings.HasPrefix(cleaned, "/private/"):
		return true
	default:
		return false
	}
}

// reverifyDisk checks immediately before writing that the selected disk is still
// present, still passes every safety invariant, and still matches the confirmed drive.
func reverifyDisk(expected Disk, maxBytes int64) error {
	safe, _, err := listExternalDisks(maxBytes)
	if err != nil {
		return err
	}
	for _, d := range safe {
		if d.ID == expected.ID {
			if d.Size != expected.Size || d.MediaName != expected.MediaName {
				return fmt.Errorf("disk %s changed since selection (was %s %s, now %s %s)",
					expected.ID, formatBytes(expected.Size), expected.MediaName, formatBytes(d.Size), d.MediaName)
			}
			return nil
		}
	}
	return fmt.Errorf("disk %s is no longer available as a safe external physical disk", expected.ID)
}

func flashImage(imagePath string, disk Disk, maxBytes int64, eject bool, out io.Writer) error {
	// Authenticate sudo first so password/Touch ID wait happens before unmount
	// and before the final pre-write disk re-verification.
	fmt.Fprintln(out, "Requesting sudo to write raw device...")
	sudoAuth := exec.Command(sudoBin, "-v")
	sudoAuth.Stdin = os.Stdin
	sudoAuth.Stdout = os.Stdout
	sudoAuth.Stderr = os.Stderr
	if err := sudoAuth.Run(); err != nil {
		return fmt.Errorf("sudo authentication failed: %w", err)
	}

	fmt.Fprintf(out, "Unmounting %s...\n", disk.DeviceNode)
	if outBytes, err := runCmd(diskutilBin, "unmountDisk", disk.DeviceNode); err != nil {
		return fmt.Errorf("unmount %s: %w (%s)", disk.DeviceNode, err, strings.TrimSpace(string(outBytes)))
	}

	if err := reverifyDisk(disk, maxBytes); err != nil {
		return err
	}

	f, err := os.Open(imagePath)
	if err != nil {
		return fmt.Errorf("open image: %w", err)
	}
	defer f.Close()

	var reader io.Reader = f
	if strings.HasSuffix(strings.ToLower(imagePath), ".xz") {
		xzReader, err := xz.NewReader(f)
		if err != nil {
			return fmt.Errorf("open xz stream: %w", err)
		}
		reader = xzReader
	}

	pr := &progressReader{r: reader, out: out, start: time.Now()}

	fmt.Fprintf(out, "Flashing %s -> %s...\n", filepath.Base(imagePath), disk.RawNode)
	dd := exec.Command(sudoBin, "-n", ddBin, "of="+disk.RawNode, "bs=4m", "iflag=fullblock")
	dd.Stdin = pr
	var ddErr bytes.Buffer
	dd.Stderr = &ddErr
	if err := dd.Run(); err != nil {
		fmt.Fprintln(out)
		msg := strings.TrimSpace(ddErr.String())
		if msg != "" {
			return fmt.Errorf("dd failed: %w\n%s", err, msg)
		}
		return fmt.Errorf("dd failed: %w", err)
	}
	pr.finish()

	_ = exec.Command(syncBin).Run()

	if eject {
		fmt.Fprintf(out, "Ejecting %s...\n", disk.DeviceNode)
		if outBytes, err := runCmd(diskutilBin, "eject", disk.DeviceNode); err != nil {
			fmt.Fprintf(out, "warning: could not eject %s: %v (%s)\n", disk.DeviceNode, err, strings.TrimSpace(string(outBytes)))
		}
	}
	return nil
}

func runCmd(name string, args ...string) ([]byte, error) {
	return exec.Command(name, args...).CombinedOutput()
}

type progressReader struct {
	r       io.Reader
	out     io.Writer
	start   time.Time
	last    time.Time
	written int64
}

func (p *progressReader) Read(buf []byte) (int, error) {
	n, err := p.r.Read(buf)
	if n > 0 {
		p.written += int64(n)
		now := time.Now()
		if p.last.IsZero() || now.Sub(p.last) >= 250*time.Millisecond {
			p.print(now)
			p.last = now
		}
	}
	return n, err
}

func (p *progressReader) print(now time.Time) {
	elapsed := now.Sub(p.start).Seconds()
	rate := 0.0
	if elapsed > 0 {
		rate = float64(p.written) / elapsed
	}
	fmt.Fprintf(p.out, "\r  %s written (%s/s)   ", formatBytes(p.written), formatBytes(int64(rate)))
}

func (p *progressReader) finish() {
	p.print(time.Now())
	fmt.Fprintln(p.out)
}

func formatBytes(b int64) string {
	const (
		kb = 1000
		mb = 1000 * kb
		gb = 1000 * mb
	)
	switch {
	case b >= gb:
		return fmt.Sprintf("%.1f GB", float64(b)/float64(gb))
	case b >= mb:
		return fmt.Sprintf("%.1f MB", float64(b)/float64(mb))
	case b >= kb:
		return fmt.Sprintf("%.1f KB", float64(b)/float64(kb))
	default:
		return fmt.Sprintf("%d B", b)
	}
}
