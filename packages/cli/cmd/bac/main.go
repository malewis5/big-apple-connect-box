package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
)

var version = "dev"

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string, in io.Reader, out io.Writer) error {
	if len(args) == 0 {
		printUsage(out)
		return nil
	}
	switch args[0] {
	case "flash":
		return runFlash(args[1:], in, out)
	case "devices":
		return runDevices(out)
	case "version", "-v", "--version":
		fmt.Fprintln(out, version)
		return nil
	case "help", "-h", "--help":
		printUsage(out)
		return nil
	default:
		printUsage(out)
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func printUsage(out io.Writer) {
	fmt.Fprint(out, `bac - Big Apple Connect box setup CLI

Usage:
  bac flash [flags] [vX.Y.Z]   Download latest (or tagged) golden image, pick SD card, and flash
  bac devices                  List safe external physical disks
  bac version                  Print CLI version

Flash flags:
  --image <path>               Flash a local .img or .img.xz file instead of downloading
  --no-eject                   Leave disk un-ejected after flashing
  --max-gb <N>                 Maximum allowed disk size in GiB (default 64)
`)
}

func runDevices(out io.Writer) error {
	safe, skipped, err := listExternalDisks(DefaultMaxDiskBytes)
	if err != nil {
		return err
	}
	printDiskList(out, safe, skipped)
	return nil
}

func runFlash(args []string, in io.Reader, out io.Writer) error {
	fs := flag.NewFlagSet("flash", flag.ContinueOnError)
	fs.SetOutput(out)
	imageFlag := fs.String("image", "", "local .img or .img.xz file to flash")
	noEject := fs.Bool("no-eject", false, "do not eject disk after flashing")
	maxGB := fs.Int64("max-gb", 64, "maximum allowed disk size in GiB")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if *maxGB <= 0 {
		return errors.New("--max-gb must be positive")
	}
	maxBytes := *maxGB << 30

	var tag string
	if fs.NArg() > 1 {
		return errors.New("usage: bac flash [flags] [vX.Y.Z]")
	}
	if fs.NArg() == 1 {
		tag = fs.Arg(0)
	}
	if *imageFlag != "" && tag != "" {
		return errors.New("cannot specify both a release tag and --image")
	}

	// Quick pre-check so we don't download an image if no SD card is inserted.
	safe, skipped, err := listExternalDisks(maxBytes)
	if err != nil {
		return err
	}
	if len(safe) == 0 {
		printDiskList(out, safe, skipped)
		return errors.New("insert an SD card and try again")
	}

	// Resolve or validate the image before asking to erase a disk.
	imagePath := *imageFlag
	if imagePath == "" {
		var err error
		tag, imagePath, err = fetchReleaseImage(tag, out)
		if err != nil {
			return err
		}
		fmt.Fprintf(out, "Ready to flash release %s.\n\n", tag)
	} else {
		lower := strings.ToLower(imagePath)
		if !strings.HasSuffix(lower, ".img") && !strings.HasSuffix(lower, ".img.xz") {
			return fmt.Errorf("image %q must end in .img or .img.xz", imagePath)
		}
		info, err := os.Stat(imagePath)
		if err != nil {
			return fmt.Errorf("image %q: %w", imagePath, err)
		}
		if info.IsDir() {
			return fmt.Errorf("image %q is a directory", imagePath)
		}
	}

	// Re-list disks right before prompting so the menu reflects current hardware.
	safe, skipped, err = listExternalDisks(maxBytes)
	if err != nil {
		return err
	}
	if len(safe) == 0 {
		printDiskList(out, safe, skipped)
		return errors.New("no eligible external disks remaining; insert an SD card and try again")
	}

	// Always ask the user to select a device explicitly.
	printDiskList(out, safe, skipped)
	reader := bufio.NewReader(in)
	selected, err := promptSelectDisk(reader, out, safe)
	if err != nil {
		return err
	}

	fmt.Fprintln(out)
	fmt.Fprintf(out, "Selected: %s (%s)\n", selected.DeviceNode, formatDiskSummary(selected))
	fmt.Fprintf(out, "WARNING: ALL DATA ON %s WILL BE ERASED.\n", selected.DeviceNode)
	fmt.Fprintf(out, "Type %s to confirm: ", selected.ID)

	confirm, err := reader.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if strings.TrimSpace(confirm) != selected.ID {
		return errors.New("aborted: disk identifier did not match")
	}

	if err := flashImage(imagePath, selected, maxBytes, !*noEject, out); err != nil {
		return err
	}
	fmt.Fprintf(out, "\nDone. %s is ready to insert into the Raspberry Pi.\n", selected.DeviceNode)
	return nil
}

func printDiskList(out io.Writer, safe []Disk, skipped []SkippedDisk) {
	if len(safe) == 0 {
		fmt.Fprintln(out, "No eligible external physical disks found.")
	} else {
		fmt.Fprintln(out, "External physical disks:")
		for i, d := range safe {
			fmt.Fprintf(out, "  %d) %-10s  %s\n", i+1, d.DeviceNode, formatDiskSummary(d))
		}
	}
	if len(skipped) > 0 {
		fmt.Fprintln(out, "\nSkipped external disks (protected):")
		for _, s := range skipped {
			if s.Size > 0 {
				fmt.Fprintf(out, "  - /dev/%-6s  %s — %s\n", s.ID, formatBytes(s.Size), s.Reason)
			} else {
				fmt.Fprintf(out, "  - /dev/%-6s  %s\n", s.ID, s.Reason)
			}
		}
	}
}

func formatDiskSummary(d Disk) string {
	parts := []string{formatBytes(d.Size)}
	if d.MediaName != "" {
		parts = append(parts, d.MediaName)
	}
	if d.BusProtocol != "" {
		parts = append(parts, d.BusProtocol)
	}
	if len(d.Volumes) > 0 {
		parts = append(parts, "volumes: "+strings.Join(d.Volumes, ", "))
	}
	return strings.Join(parts, " · ")
}

func promptSelectDisk(r *bufio.Reader, out io.Writer, disks []Disk) (Disk, error) {
	fmt.Fprintf(out, "\nSelect a disk [1-%d] (or q to cancel): ", len(disks))
	line, err := r.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return Disk{}, err
	}
	choice := strings.TrimSpace(line)
	if choice == "" || strings.EqualFold(choice, "q") {
		return Disk{}, errors.New("canceled")
	}
	idx, err := strconv.Atoi(choice)
	if err != nil || idx < 1 || idx > len(disks) {
		return Disk{}, fmt.Errorf("invalid selection %q (expected 1-%d)", choice, len(disks))
	}
	return disks[idx-1], nil
}
