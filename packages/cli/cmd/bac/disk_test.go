package main

import (
	"bufio"
	"bytes"
	"strings"
	"testing"
)

func boolPtr(v bool) *bool { return &v }

func validSDCardInfo() diskInfoPlist {
	return diskInfoPlist{
		DeviceIdentifier:               "disk4",
		DeviceNode:                     "/dev/disk4",
		MediaName:                      "Apple SDXC Reader",
		BusProtocol:                    "Secure Digital",
		VirtualOrPhysical:              "Physical",
		TotalSize:                      31_914_983_424, // 32 GB SD card
		Internal:                       boolPtr(false),
		WholeDisk:                      true,
		Writable:                       true,
		WritableMedia:                  true,
		RemovableMediaOrExternalDevice: true,
		SystemImage:                    false,
	}
}

func TestValidateDisk_AcceptsSafeSDCard(t *testing.T) {
	info := validSDCardInfo()
	entry := diskEntryPlist{
		DeviceIdentifier: "disk4",
		Content:          "FDisk_partition_scheme",
		Partitions: []partitionInfoPlist{
			{DeviceIdentifier: "disk4s1", Content: "Windows_FAT_32", MountPoint: "/Volumes/bootfs", VolumeName: "bootfs"},
		},
	}

	got, err := validateDisk(info, entry, DefaultMaxDiskBytes)
	if err != nil {
		t.Fatalf("expected valid SD card to pass, got error: %v", err)
	}
	if got.ID != "disk4" || got.DeviceNode != "/dev/disk4" || got.RawNode != "/dev/rdisk4" {
		t.Fatalf("unexpected disk identifiers: %+v", got)
	}
	if len(got.Volumes) != 1 || got.Volumes[0] != "bootfs" {
		t.Fatalf("unexpected volumes: %+v", got.Volumes)
	}
}

func TestValidateDisk_AcceptsUnknownVirtualOrPhysicalOnRealHardware(t *testing.T) {
	info := validSDCardInfo()
	info.VirtualOrPhysical = "Unknown"
	if _, err := validateDisk(info, diskEntryPlist{DeviceIdentifier: "disk4"}, DefaultMaxDiskBytes); err != nil {
		t.Fatalf("expected Physical/Unknown hardware disk to pass, got: %v", err)
	}
}

func TestValidateDisk_RejectsUnsafeDisks(t *testing.T) {
	tests := []struct {
		name  string
		mut   func(*diskInfoPlist, *diskEntryPlist)
		match string
	}{
		{
			name: "internal MacBook SSD (disk0)",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.DeviceIdentifier = "disk0"
				i.DeviceNode = "/dev/disk0"
				i.Internal = boolPtr(true)
				i.RemovableMediaOrExternalDevice = false
				i.TotalSize = 1_000_555_581_440
			},
			match: "disallowed device identifier",
		},
		{
			name: "missing Internal key fails closed",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.Internal = nil
			},
			match: "missing Internal flag",
		},
		{
			name: "internal flag set on non-disk0",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.Internal = boolPtr(true)
			},
			match: "internal drive",
		},
		{
			name: "synthesized APFS virtual container",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.VirtualOrPhysical = "Virtual"
			},
			match: "non-physical disk",
		},
		{
			name: "empty VirtualOrPhysical fails closed",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.VirtualOrPhysical = ""
			},
			match: "non-physical disk",
		},
		{
			name: "system image",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.SystemImage = true
			},
			match: "system image",
		},
		{
			name: "partition slice instead of whole disk",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.DeviceIdentifier = "disk4s1"
				i.DeviceNode = "/dev/disk4s1"
				i.WholeDisk = false
			},
			match: "disallowed device identifier",
		},
		{
			name: "whole disk false",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.WholeDisk = false
			},
			match: "not a whole disk",
		},
		{
			name: "not removable or external",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.RemovableMediaOrExternalDevice = false
			},
			match: "not removable or external",
		},
		{
			name: "read-only SD card lock switch",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.WritableMedia = false
			},
			match: "read-only",
		},
		{
			name: "external APFS drive under size cap",
			mut: func(_ *diskInfoPlist, e *diskEntryPlist) {
				e.Partitions = []partitionInfoPlist{
					{DeviceIdentifier: "disk4s1", Content: "EFI"},
					{DeviceIdentifier: "disk4s2", Content: "Apple_APFS"},
				}
			},
			match: "macOS partition (Apple_APFS)",
		},
		{
			name: "external HFS+ Time Machine drive under size cap",
			mut: func(_ *diskInfoPlist, e *diskEntryPlist) {
				e.Partitions = []partitionInfoPlist{
					{DeviceIdentifier: "disk4s2", Content: "Apple_HFS"},
				}
			},
			match: "macOS partition (Apple_HFS)",
		},
		{
			name: "external CoreStorage drive",
			mut: func(_ *diskInfoPlist, e *diskEntryPlist) {
				e.Partitions = []partitionInfoPlist{
					{DeviceIdentifier: "disk4s2", Content: "Apple_CoreStorage"},
				}
			},
			match: "macOS partition (Apple_CoreStorage)",
		},
		{
			name: "128 GB external SSD exceeds 64 GiB default cap",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.TotalSize = 128_000_000_000
				i.MediaName = "Samsung T7"
			},
			match: "safety cap",
		},
		{
			name: "disk with root mount point",
			mut: func(_ *diskInfoPlist, e *diskEntryPlist) {
				e.Partitions = []partitionInfoPlist{
					{DeviceIdentifier: "disk4s1", MountPoint: "/", VolumeName: "Macintosh HD"},
				}
			},
			match: "system mount point",
		},
		{
			name: "disk with /System/Volumes/Data mount point",
			mut: func(_ *diskInfoPlist, e *diskEntryPlist) {
				e.Partitions = []partitionInfoPlist{
					{DeviceIdentifier: "disk4s2", MountPoint: "/System/Volumes/Data"},
				}
			},
			match: "system mount point",
		},
		{
			name: "zero-byte empty card reader",
			mut: func(i *diskInfoPlist, _ *diskEntryPlist) {
				i.TotalSize = 0
			},
			match: "0 bytes",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			info := validSDCardInfo()
			entry := diskEntryPlist{DeviceIdentifier: info.DeviceIdentifier}
			tc.mut(&info, &entry)
			if _, err := validateDisk(info, entry, DefaultMaxDiskBytes); err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.match)
			} else if !strings.Contains(err.Error(), tc.match) {
				t.Fatalf("expected error containing %q, got %q", tc.match, err.Error())
			}
		})
	}
}

func TestParseDiskListAndInfoPlist(t *testing.T) {
	listXML := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>WholeDisks</key>
	<array>
		<string>disk4</string>
	</array>
	<key>AllDisksAndPartitions</key>
	<array>
		<dict>
			<key>DeviceIdentifier</key>
			<string>disk4</string>
			<key>Content</key>
			<string>GUID_partition_scheme</string>
			<key>Partitions</key>
			<array>
				<dict>
					<key>DeviceIdentifier</key>
					<string>disk4s1</string>
					<key>Content</key>
					<string>Apple_APFS</string>
				</dict>
			</array>
		</dict>
	</array>
</dict>
</plist>`

	parsed, err := parseDiskList([]byte(listXML))
	if err != nil {
		t.Fatalf("parseDiskList failed: %v", err)
	}
	if len(parsed.WholeDisks) != 1 || parsed.WholeDisks[0] != "disk4" {
		t.Fatalf("unexpected WholeDisks: %+v", parsed.WholeDisks)
	}
	if got := parsed.AllDisksAndPartitions[0].Partitions[0].Content; got != "Apple_APFS" {
		t.Fatalf("got partition content %q, want Apple_APFS", got)
	}
}

func TestPromptSelectDisk(t *testing.T) {
	disks := []Disk{
		{ID: "disk4", DeviceNode: "/dev/disk4", Size: 32_000_000_000},
		{ID: "disk5", DeviceNode: "/dev/disk5", Size: 64_000_000_000},
	}

	var out bytes.Buffer
	got, err := promptSelectDisk(bufio.NewReader(strings.NewReader("2\n")), &out, disks)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got.ID != "disk5" {
		t.Fatalf("got %s, want disk5", got.ID)
	}

	if _, err := promptSelectDisk(bufio.NewReader(strings.NewReader("q\n")), &out, disks); err == nil {
		t.Fatal("expected cancel error for q")
	}
	if _, err := promptSelectDisk(bufio.NewReader(strings.NewReader("9\n")), &out, disks); err == nil {
		t.Fatal("expected invalid selection error for out-of-range index")
	}
}
