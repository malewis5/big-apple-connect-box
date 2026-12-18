//go:build unix

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// installStubEnv creates a fake root filesystem and stub systemd/systemctl/sync
// commands in PATH so deploy/install.sh and Mender rollback scripts can be
// exercised end-to-end without root or a live systemd host.
type installStubEnv struct {
	root    string
	binDir  string
	logFile string
}

func newInstallStubEnv(t *testing.T, failListTimers bool) installStubEnv {
	t.Helper()
	tmp := t.TempDir()
	root := filepath.Join(tmp, "root")
	binDir := filepath.Join(tmp, "bin")
	logFile := filepath.Join(tmp, "calls.log")
	must(t, os.MkdirAll(root, 0o755))
	must(t, os.MkdirAll(binDir, 0o755))

	writeStub := func(name, body string) {
		p := filepath.Join(binDir, name)
		must(t, os.WriteFile(p, []byte("#!/bin/sh\n"+body), 0o755))
	}

	writeStub("sync", "exit 0\n")
	writeStub("systemd-sysusers", `echo "systemd-sysusers $*" >> "$STUB_LOG"`+"\n")
	writeStub("systemd-tmpfiles", `echo "systemd-tmpfiles $*" >> "$STUB_LOG"`+"\n")
	writeStub("systemd-sysctl", `echo "systemd-sysctl $*" >> "$STUB_LOG"`+"\n")

	listTimersExit := "0"
	if failListTimers {
		listTimersExit = "1"
	}
	writeStub("systemctl", `echo "systemctl $*" >> "$STUB_LOG"
if [ "${1:-}" = "list-timers" ]; then
	exit `+listTimersExit+`
fi
`)

	return installStubEnv{root: root, binDir: binDir, logFile: logFile}
}

func (e installStubEnv) runCommand(t *testing.T, shellSnippet string) (string, error) {
	t.Helper()
	cmd := exec.Command("sh", "-c", shellSnippet)
	cmd.Env = append(os.Environ(),
		"_BAC_TEST_ROOT="+e.root,
		"STUB_LOG="+e.logFile,
		"_BAC_TEST_SYSTEMD_SYSCTL="+filepath.Join(e.binDir, "systemd-sysctl"),
		"PATH="+e.binDir+":"+os.Getenv("PATH"),
	)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func (e installStubEnv) runScript(t *testing.T, script string) string {
	t.Helper()
	out, err := e.runCommand(t, `sh "`+script+`"`)
	if err != nil {
		t.Fatalf("sh %s failed: %v\noutput:\n%s", script, err, out)
	}
	return out
}

func (e installStubEnv) calls(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(e.logFile)
	must(t, err)
	return string(b)
}

func (e installStubEnv) resetCalls(t *testing.T) {
	t.Helper()
	must(t, os.RemoveAll(e.logFile))
}

func stageReleaseDir(t *testing.T, dir string, binaryContent string) {
	t.Helper()
	must(t, os.MkdirAll(dir, 0o755))
	must(t, os.WriteFile(filepath.Join(dir, "big-apple-connect-box"), []byte(binaryContent), 0o755))

	entries, err := os.ReadDir("deploy")
	must(t, err)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join("deploy", entry.Name()))
		must(t, err)
		mode := os.FileMode(0o644)
		if entry.Name() == "install.sh" {
			mode = 0o755
		}
		must(t, os.WriteFile(filepath.Join(dir, entry.Name()), data, mode))
	}
}

func assertSymlink(t *testing.T, linkPath, wantTarget string) {
	t.Helper()
	got, err := os.Readlink(linkPath)
	if err != nil {
		t.Fatalf("readlink %s: %v", linkPath, err)
	}
	if got != wantTarget {
		t.Errorf("symlink %s -> %q, want %q", linkPath, got, wantTarget)
	}
}

func assertMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Errorf("mode(%s) = %04o, want %04o", path, got, want)
	}
}

func assertNoStagingLeftovers(t *testing.T, libDir string) {
	t.Helper()
	entries, err := os.ReadDir(libDir)
	must(t, err)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".big-apple-connect-box.") {
			t.Errorf("leftover staging entry in %s: %s", libDir, entry.Name())
		}
	}
}

func TestTmpfilesConfFormat(t *testing.T) {
	data, err := os.ReadFile("deploy/tmpfiles.conf")
	must(t, err)
	var hasD, hasZ bool
	for line := range strings.SplitSeq(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 6 {
			t.Fatalf("tmpfiles.conf line %q has %d fields, want 6", line, len(fields))
		}
		if fields[1] != "/data/big-apple-connect-box" || fields[3] != "big-apple-connect-box" || fields[4] != "big-apple-connect-box" || fields[5] != "-" {
			t.Errorf("unexpected tmpfiles.conf line: %q", line)
		}
		switch {
		case fields[0] == "d" && fields[2] == "0700":
			hasD = true
		case fields[0] == "Z" && fields[2] == "-":
			hasZ = true
		default:
			t.Errorf("unexpected tmpfiles.conf rule: %q", line)
		}
	}
	if !hasD || !hasZ {
		t.Fatalf("tmpfiles.conf must include both d (0700) and Z (-) rules; got hasD=%v hasZ=%v", hasD, hasZ)
	}
}

func TestInstallMenderDirectFixes0700DirAndOrdersSystemd(t *testing.T) {
	env := newInstallStubEnv(t, true)
	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	stageReleaseDir(t, dest, "fake-arm64-binary-v1")
	// Simulate an older artifact tarball extracted with 0700 directory mode.
	must(t, os.Chmod(dest, 0o700))

	env.runScript(t, filepath.Join(dest, "install.sh"))

	assertMode(t, dest, 0o755)
	assertMode(t, filepath.Join(dest, "big-apple-connect-box"), 0o755)
	assertMode(t, filepath.Join(dest, "install.sh"), 0o755)
	assertMode(t, filepath.Join(dest, "tmpfiles.conf"), 0o644)
	assertNoStagingLeftovers(t, filepath.Join(env.root, "usr/lib"))

	assertSymlink(t, filepath.Join(env.root, "usr/bin/big-apple-connect-box"), "/usr/lib/big-apple-connect-box/big-apple-connect-box")
	assertSymlink(t, filepath.Join(env.root, "usr/lib/sysusers.d/big-apple-connect-box.conf"), "/usr/lib/big-apple-connect-box/sysusers.conf")
	assertSymlink(t, filepath.Join(env.root, "usr/lib/tmpfiles.d/big-apple-connect-box.conf"), "/usr/lib/big-apple-connect-box/tmpfiles.conf")
	assertSymlink(t, filepath.Join(env.root, "usr/lib/sysctl.d/big-apple-connect-box.conf"), "/usr/lib/big-apple-connect-box/sysctl.conf")

	for _, unit := range []string{
		"big-apple-connect-box.service",
		"big-apple-connect-box.timer",
		"big-apple-connect-box-ping.service",
		"big-apple-connect-box-ping.timer",
		"big-apple-connect-box-upload.service",
	} {
		assertSymlink(t, filepath.Join(env.root, "etc/systemd/system", unit), "/usr/lib/big-apple-connect-box/"+unit)
	}
	for _, timer := range []string{"big-apple-connect-box.timer", "big-apple-connect-box-ping.timer"} {
		assertSymlink(t, filepath.Join(env.root, "etc/systemd/system/timers.target.wants", timer), "/usr/lib/big-apple-connect-box/"+timer)
	}
	assertSymlink(t, filepath.Join(env.root, "etc/systemd/system/multi-user.target.wants/big-apple-connect-box-upload.service"),
		"/usr/lib/big-apple-connect-box/big-apple-connect-box-upload.service")
	assertSymlink(t,
		filepath.Join(env.root, "etc/systemd/system/sysinit.target.wants/systemd-time-wait-sync.service"),
		"/usr/lib/systemd/system/systemd-time-wait-sync.service",
	)

	calls := env.calls(t)
	for _, want := range []string{
		"systemd-sysusers ",
		"systemd-tmpfiles --create ",
		"systemd-sysctl ",
		"systemctl daemon-reload",
	} {
		if !strings.Contains(calls, want) {
			t.Errorf("expected call %q in log:\n%s", want, calls)
		}
	}
	reloadIdx := strings.Index(calls, "systemctl daemon-reload")
	restartIdx := strings.Index(calls, "systemctl restart ")
	if reloadIdx < 0 || restartIdx < 0 || reloadIdx > restartIdx {
		t.Errorf("expected daemon-reload before restart in:\n%s", calls)
	}
	var restarted string
	for line := range strings.SplitSeq(calls, "\n") {
		if strings.HasPrefix(line, "systemctl restart ") {
			restarted = line
		}
	}
	for _, timer := range []string{"big-apple-connect-box.timer", "big-apple-connect-box-ping.timer"} {
		if !strings.Contains(restarted, timer) {
			t.Errorf("expected %q in restart call %q (all calls:\n%s)", timer, restarted, calls)
		}
	}
}

func TestCoordinatorUpgradeAndRollback(t *testing.T) {
	env := newInstallStubEnv(t, false)
	const name = "big-apple-connect-box-upload"
	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	units := filepath.Join(env.root, "etc/systemd/system")
	stageReleaseDir(t, dest, "new-version")
	// The previous release shipped a five-minute upload timer. Its dangling
	// links must not keep triggering the coordinator after the upgrade.
	for _, dir := range []string{units, filepath.Join(units, "timers.target.wants")} {
		must(t, os.MkdirAll(dir, 0755))
		must(t, os.Symlink("/usr/lib/big-apple-connect-box/"+name+".timer", filepath.Join(dir, name+".timer")))
	}
	standalone := filepath.Join(units, "timers.target.wants/big-apple-connect-box.timer")
	must(t, os.Symlink("/usr/lib/big-apple-connect-box/big-apple-connect-box.timer", standalone))
	env.runScript(t, "scripts/mender/ArtifactInstall_Leave_00_install")
	calls := env.calls(t)
	if _, err := os.Lstat(standalone); !os.IsNotExist(err) || !strings.Contains(calls, "systemctl stop big-apple-connect-box.timer") {
		t.Fatal("standalone tests armed on managed install before configuration")
	}
	stop := strings.Index(calls, "systemctl stop "+name+".timer")
	start := strings.Index(calls, "systemctl restart "+name+".service")
	if stop < 0 || start < stop {
		t.Fatalf("old timer must stop before the new service starts: %s", calls)
	}
	for _, dir := range []string{units, filepath.Join(units, "timers.target.wants")} {
		if _, err := os.Lstat(filepath.Join(dir, name+".timer")); !os.IsNotExist(err) {
			t.Fatal("old upload timer link survived upgrade")
		}
	}
	// A rollback can restore a oneshot under the same service name.
	env.resetCalls(t)
	must(t, os.WriteFile(filepath.Join(dest, "install.sh"), []byte("exit 0\n"), 0755))
	env.runScript(t, "scripts/mender/ArtifactRollback_Leave_00_restore")
	if !strings.Contains(env.calls(t), "systemctl stop "+name+".service") {
		t.Fatal("coordinator left running after rollback")
	}
	if _, err := os.Lstat(filepath.Join(units, "multi-user.target.wants", name+".service")); !os.IsNotExist(err) {
		t.Fatal("coordinator still enabled after rollback")
	}
}

func TestInstallReplacesLegacyRegularFilesWithSymlinks(t *testing.T) {
	env := newInstallStubEnv(t, false)
	legacyBin := filepath.Join(env.root, "usr/bin/big-apple-connect-box")
	legacyUnit := filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.service")
	must(t, os.MkdirAll(filepath.Dir(legacyBin), 0o755))
	must(t, os.MkdirAll(filepath.Dir(legacyUnit), 0o755))
	must(t, os.WriteFile(legacyBin, []byte("old-v0.2.1-copy"), 0o755))
	must(t, os.WriteFile(legacyUnit, []byte("[Unit]\nDescription=old\n"), 0o644))

	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	stageReleaseDir(t, dest, "new-v0.2.2-binary")
	env.runScript(t, filepath.Join(dest, "install.sh"))

	assertSymlink(t, legacyBin, "/usr/lib/big-apple-connect-box/big-apple-connect-box")
	assertSymlink(t, legacyUnit, "/usr/lib/big-apple-connect-box/big-apple-connect-box.service")
}

func TestInstallManualTarballStagesUpgradesAndCleansOnError(t *testing.T) {
	env := newInstallStubEnv(t, false)
	unpackedV1 := filepath.Join(t.TempDir(), "unpacked-v1")
	stageReleaseDir(t, unpackedV1, "manual-tarball-v1")

	// Run under strict umask 077 to confirm dest still gets 0755.
	out, err := env.runCommand(t, `umask 077 && sh "`+filepath.Join(unpackedV1, "install.sh")+`"`)
	if err != nil {
		t.Fatalf("v1 manual install failed: %v\n%s", err, out)
	}
	must(t, os.RemoveAll(unpackedV1))

	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	assertMode(t, dest, 0o755)
	assertNoStagingLeftovers(t, filepath.Join(env.root, "usr/lib"))

	// Now upgrade manually over the existing dest.
	unpackedV2 := filepath.Join(t.TempDir(), "unpacked-v2")
	stageReleaseDir(t, unpackedV2, "manual-tarball-v2")
	env.runScript(t, filepath.Join(unpackedV2, "install.sh"))
	must(t, os.RemoveAll(unpackedV2))

	data, err := os.ReadFile(filepath.Join(dest, "big-apple-connect-box"))
	must(t, err)
	if string(data) != "manual-tarball-v2" {
		t.Fatalf("staged binary content = %q, want %q", data, "manual-tarball-v2")
	}
	assertMode(t, dest, 0o755)
	assertNoStagingLeftovers(t, filepath.Join(env.root, "usr/lib"))

	// Now simulate a failed staging run (missing binary) and confirm trap cleans up.
	broken := filepath.Join(t.TempDir(), "broken-tarball")
	stageReleaseDir(t, broken, "unused")
	must(t, os.Remove(filepath.Join(broken, "big-apple-connect-box")))
	if _, err := env.runCommand(t, `sh "`+filepath.Join(broken, "install.sh")+`"`); err == nil {
		t.Fatal("expected broken manual install to fail")
	}
	assertNoStagingLeftovers(t, filepath.Join(env.root, "usr/lib"))
}

func TestMenderRollbackPrunesRemovedUnitsAndStopsTimerBeforeService(t *testing.T) {
	env := newInstallStubEnv(t, false)
	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	stageReleaseDir(t, dest, "v2-with-extra-unit")
	must(t, os.WriteFile(filepath.Join(dest, "big-apple-connect-box-extra.service"), []byte("[Unit]\n"), 0o644))
	must(t, os.WriteFile(filepath.Join(dest, "big-apple-connect-box-extra.timer"), []byte("[Timer]\n"), 0o644))

	env.runScript(t, filepath.Join(dest, "install.sh"))
	extraServiceLink := filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box-extra.service")
	extraTimerLink := filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box-extra.timer")
	extraWantsLink := filepath.Join(env.root, "etc/systemd/system/timers.target.wants/big-apple-connect-box-extra.timer")
	assertSymlink(t, extraServiceLink, "/usr/lib/big-apple-connect-box/big-apple-connect-box-extra.service")
	assertSymlink(t, extraTimerLink, "/usr/lib/big-apple-connect-box/big-apple-connect-box-extra.timer")
	assertSymlink(t, extraWantsLink, "/usr/lib/big-apple-connect-box/big-apple-connect-box-extra.timer")

	// Simulate Mender rolling back /usr/lib/big-apple-connect-box to v1 (without extra unit).
	env.resetCalls(t)
	must(t, os.Remove(filepath.Join(dest, "big-apple-connect-box-extra.service")))
	must(t, os.Remove(filepath.Join(dest, "big-apple-connect-box-extra.timer")))
	env.runScript(t, "scripts/mender/ArtifactRollback_Leave_00_restore")

	for _, removed := range []string{extraServiceLink, extraTimerLink, extraWantsLink} {
		if _, err := os.Lstat(removed); !os.IsNotExist(err) {
			t.Errorf("expected removed unit symlink %s to be pruned, stat err = %v", removed, err)
		}
	}
	calls := env.calls(t)
	stopTimerIdx := strings.Index(calls, "systemctl stop big-apple-connect-box-extra.timer")
	stopServiceIdx := strings.Index(calls, "systemctl stop big-apple-connect-box-extra.service")
	if stopTimerIdx < 0 || stopServiceIdx < 0 || stopTimerIdx > stopServiceIdx {
		t.Errorf("expected timer stopped before service in:\n%s", calls)
	}
	if count := strings.Count(calls, "systemctl stop big-apple-connect-box-extra.timer"); count != 1 {
		t.Errorf("expected extra.timer stopped once, got %d in:\n%s", count, calls)
	}
	assertSymlink(t, filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.timer"), "/usr/lib/big-apple-connect-box/big-apple-connect-box.timer")

	// Now simulate a failed first deploy rollback where Mender leaves dest empty.
	dataDB := filepath.Join(env.root, "data/big-apple-connect-box/scans-2026-12.db")
	must(t, os.MkdirAll(filepath.Dir(dataDB), 0o700))
	must(t, os.WriteFile(dataDB, []byte("keep-me"), 0o600))
	must(t, os.RemoveAll(dest))
	must(t, os.MkdirAll(dest, 0o755))

	env.runScript(t, "scripts/mender/ArtifactRollback_Leave_00_restore")

	for _, cleaned := range []string{
		filepath.Join(env.root, "usr/bin/big-apple-connect-box"),
		filepath.Join(env.root, "usr/lib/sysusers.d/big-apple-connect-box.conf"),
		filepath.Join(env.root, "usr/lib/tmpfiles.d/big-apple-connect-box.conf"),
		filepath.Join(env.root, "usr/lib/sysctl.d/big-apple-connect-box.conf"),
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.service"),
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.timer"),
		filepath.Join(env.root, "etc/systemd/system/timers.target.wants/big-apple-connect-box.timer"),
	} {
		if _, err := os.Lstat(cleaned); !os.IsNotExist(err) {
			t.Errorf("expected %s to be cleaned on first-deploy rollback, stat err = %v", cleaned, err)
		}
	}
	if got, err := os.ReadFile(dataDB); err != nil || string(got) != "keep-me" {
		t.Errorf("expected persistent DB %s to be preserved, got %q err %v", dataDB, got, err)
	}
}

func TestFirstDeployRollbackPreservesUnmanagedLegacyInstall(t *testing.T) {
	env := newInstallStubEnv(t, false)
	// Pre-existing manual v0.2.1 install (regular files, not symlinks into /usr/lib/big-apple-connect-box).
	legacyBin := filepath.Join(env.root, "usr/bin/big-apple-connect-box")
	legacyService := filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.service")
	legacyTimer := filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.timer")
	legacyWants := filepath.Join(env.root, "etc/systemd/system/timers.target.wants/big-apple-connect-box.timer")
	must(t, os.MkdirAll(filepath.Dir(legacyBin), 0o755))
	must(t, os.MkdirAll(filepath.Dir(legacyWants), 0o755))
	must(t, os.WriteFile(legacyBin, []byte("manual-v0.2.1-binary"), 0o755))
	must(t, os.WriteFile(legacyService, []byte("[Unit]\n"), 0o644))
	must(t, os.WriteFile(legacyTimer, []byte("[Timer]\n"), 0o644))
	must(t, os.Symlink("/etc/systemd/system/big-apple-connect-box.timer", legacyWants))
	// Empty dest dir left by Mender after extraction fails before install.sh runs.
	must(t, os.MkdirAll(filepath.Join(env.root, "usr/lib/big-apple-connect-box"), 0o755))

	env.runScript(t, "scripts/mender/ArtifactRollback_Leave_00_restore")

	for _, kept := range []string{legacyBin, legacyService, legacyTimer, legacyWants} {
		if _, err := os.Lstat(kept); err != nil {
			t.Errorf("expected pre-existing manual file %s to be preserved, err = %v", kept, err)
		}
	}
}

func TestMenderRollbackToLegacyCopyInstaller(t *testing.T) {
	env := newInstallStubEnv(t, false)
	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	stageReleaseDir(t, dest, "v0.2.2-symlink-binary")
	must(t, os.WriteFile(filepath.Join(dest, "big-apple-connect-box-extra.service"), []byte("[Unit]\n"), 0o644))
	must(t, os.WriteFile(filepath.Join(dest, "big-apple-connect-box-extra.timer"), []byte("[Timer]\n"), 0o644))

	env.runScript(t, filepath.Join(dest, "install.sh"))

	// Simulate Mender restoring a legacy copy-based release (v0.2.1) into dest.
	// Unlike macOS BSD install, GNU coreutils install aborts with "are the same
	// file" if a destination is a symlink pointing back to the source file; the
	// simulated legacy script enforces that check on every target so this test
	// catches regressions on both macOS and Linux.
	env.resetCalls(t)
	must(t, os.RemoveAll(dest))
	stageReleaseDir(t, dest, "v0.2.1-copy-binary")
	legacyInstall := `#!/bin/sh
set -eu
name=big-apple-connect-box
root=${_BAC_TEST_ROOT:-}
units="$root/etc/systemd/system"
cd "$(dirname "$0")"

for target in \
	"$root/usr/bin/$name" \
	"$root/usr/lib/sysusers.d/$name.conf" \
	"$root/usr/lib/tmpfiles.d/$name.conf" \
	"$root/usr/lib/sysctl.d/$name.conf" \
	"$units/$name.service" \
	"$units/$name.timer" \
	"$units/$name-ping.service" \
	"$units/$name-ping.timer"; do
	if [ -L "$target" ]; then
		echo "install: destination $target is still a symlink to source" >&2
		exit 1
	fi
done

install -d "$root/usr/bin" "$root/usr/lib/sysusers.d" "$root/usr/lib/tmpfiles.d" "$root/usr/lib/sysctl.d"
install -m 755 "$name" "$root/usr/bin/$name"
install -m 644 sysusers.conf "$root/usr/lib/sysusers.d/$name.conf"
install -m 644 tmpfiles.conf "$root/usr/lib/tmpfiles.d/$name.conf"
install -m 644 sysctl.conf "$root/usr/lib/sysctl.d/$name.conf"

install -d "$units/timers.target.wants" "$units/sysinit.target.wants"
install -m 644 "$name.service" "$name.timer" "$name-ping.service" "$name-ping.timer" "$units/"

for timer in "$name" "$name-ping"; do
	ln -sf "/etc/systemd/system/$timer.timer" "$units/timers.target.wants/"
done
ln -sf /usr/lib/systemd/system/systemd-time-wait-sync.service "$units/sysinit.target.wants/"

systemd-sysusers "$root/usr/lib/sysusers.d/$name.conf"
systemd-tmpfiles --create "$root/usr/lib/tmpfiles.d/$name.conf"
"${_BAC_TEST_SYSTEMD_SYSCTL:-/usr/lib/systemd/systemd-sysctl}" "$root/usr/lib/sysctl.d/$name.conf"
systemctl daemon-reload
systemctl restart "$name.timer" "$name-ping.timer"
sync
systemctl list-timers "$name.timer" "$name-ping.timer" --no-pager
`
	must(t, os.WriteFile(filepath.Join(dest, "install.sh"), []byte(legacyInstall), 0o755))

	env.runScript(t, "scripts/mender/ArtifactRollback_Leave_00_restore")

	for _, copied := range []string{
		filepath.Join(env.root, "usr/bin/big-apple-connect-box"),
		filepath.Join(env.root, "usr/lib/sysusers.d/big-apple-connect-box.conf"),
		filepath.Join(env.root, "usr/lib/tmpfiles.d/big-apple-connect-box.conf"),
		filepath.Join(env.root, "usr/lib/sysctl.d/big-apple-connect-box.conf"),
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.service"),
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.timer"),
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box-ping.service"),
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box-ping.timer"),
	} {
		info, err := os.Lstat(copied)
		if err != nil {
			t.Fatalf("lstat %s: %v", copied, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			t.Errorf("expected %s to be a regular file after rollback to legacy installer, got symlink", copied)
		}
	}

	gotBin, err := os.ReadFile(filepath.Join(env.root, "usr/bin/big-apple-connect-box"))
	must(t, err)
	if string(gotBin) != "v0.2.1-copy-binary" {
		t.Errorf("restored binary = %q, want %q", gotBin, "v0.2.1-copy-binary")
	}

	for _, timer := range []string{"big-apple-connect-box.timer", "big-apple-connect-box-ping.timer"} {
		assertSymlink(t, filepath.Join(env.root, "etc/systemd/system/timers.target.wants", timer), "/etc/systemd/system/"+timer)
	}

	for _, removed := range []string{
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box-extra.service"),
		filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box-extra.timer"),
		filepath.Join(env.root, "etc/systemd/system/timers.target.wants/big-apple-connect-box-extra.timer"),
	} {
		if _, err := os.Lstat(removed); !os.IsNotExist(err) {
			t.Errorf("expected removed unit symlink %s to be pruned, stat err = %v", removed, err)
		}
	}

	calls := env.calls(t)
	stopTimerIdx := strings.Index(calls, "systemctl stop big-apple-connect-box-extra.timer")
	stopServiceIdx := strings.Index(calls, "systemctl stop big-apple-connect-box-extra.service")
	if stopTimerIdx < 0 || stopServiceIdx < 0 || stopTimerIdx > stopServiceIdx {
		t.Errorf("expected extra timer stopped before extra service in:\n%s", calls)
	}
	if !strings.Contains(calls, "systemctl restart big-apple-connect-box.timer big-apple-connect-box-ping.timer") {
		t.Errorf("expected legacy timers restarted in:\n%s", calls)
	}
}
