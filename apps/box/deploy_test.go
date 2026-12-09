package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// installStubEnv creates a fake root filesystem and stub systemd/systemctl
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

func (e installStubEnv) runScript(t *testing.T, script string) string {
	t.Helper()
	cmd := exec.Command("sh", script)
	cmd.Env = append(os.Environ(),
		"ROOT="+e.root,
		"STUB_LOG="+e.logFile,
		"SYSTEMD_SYSCTL="+filepath.Join(e.binDir, "systemd-sysctl"),
		"PATH="+e.binDir+":"+os.Getenv("PATH"),
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("sh %s failed: %v\noutput:\n%s", script, err, out)
	}
	return string(out)
}

func (e installStubEnv) calls(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile(e.logFile)
	must(t, err)
	return string(b)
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

func TestInstallMenderDirectAndCosmeticListTimersFailure(t *testing.T) {
	env := newInstallStubEnv(t, true)
	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	stageReleaseDir(t, dest, "fake-arm64-binary-v1")

	env.runScript(t, filepath.Join(dest, "install.sh"))

	assertSymlink(t, filepath.Join(env.root, "usr/bin/big-apple-connect-box"), "/usr/lib/big-apple-connect-box/big-apple-connect-box")
	assertSymlink(t, filepath.Join(env.root, "usr/lib/sysusers.d/big-apple-connect-box.conf"), "/usr/lib/big-apple-connect-box/sysusers.conf")
	assertSymlink(t, filepath.Join(env.root, "usr/lib/tmpfiles.d/big-apple-connect-box.conf"), "/usr/lib/big-apple-connect-box/tmpfiles.conf")
	assertSymlink(t, filepath.Join(env.root, "usr/lib/sysctl.d/big-apple-connect-box.conf"), "/usr/lib/big-apple-connect-box/sysctl.conf")

	for _, unit := range []string{
		"big-apple-connect-box.service",
		"big-apple-connect-box.timer",
		"big-apple-connect-box-ping.service",
		"big-apple-connect-box-ping.timer",
	} {
		assertSymlink(t, filepath.Join(env.root, "etc/systemd/system", unit), "/usr/lib/big-apple-connect-box/"+unit)
	}
	for _, timer := range []string{"big-apple-connect-box.timer", "big-apple-connect-box-ping.timer"} {
		assertSymlink(t, filepath.Join(env.root, "etc/systemd/system/timers.target.wants", timer), "/usr/lib/big-apple-connect-box/"+timer)
	}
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

func TestInstallManualTarballStagesAndSurvivesSourceRemoval(t *testing.T) {
	env := newInstallStubEnv(t, false)
	unpacked := filepath.Join(t.TempDir(), "unpacked-tarball")
	stageReleaseDir(t, unpacked, "manual-tarball-binary")

	env.runScript(t, filepath.Join(unpacked, "install.sh"))
	must(t, os.RemoveAll(unpacked))

	stagedBin := filepath.Join(env.root, "usr/lib/big-apple-connect-box/big-apple-connect-box")
	data, err := os.ReadFile(stagedBin)
	must(t, err)
	if string(data) != "manual-tarball-binary" {
		t.Fatalf("staged binary content = %q, want %q", data, "manual-tarball-binary")
	}
	assertSymlink(t, filepath.Join(env.root, "usr/bin/big-apple-connect-box"), "/usr/lib/big-apple-connect-box/big-apple-connect-box")
}

func TestMenderRollbackPrunesRemovedUnitsAndHandlesFirstDeploy(t *testing.T) {
	env := newInstallStubEnv(t, false)
	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	stageReleaseDir(t, dest, "v2-with-extra-unit")
	// Simulate a release that added an extra service + timer.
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
	must(t, os.Remove(filepath.Join(dest, "big-apple-connect-box-extra.service")))
	must(t, os.Remove(filepath.Join(dest, "big-apple-connect-box-extra.timer")))
	env.runScript(t, "scripts/mender/ArtifactRollback_Leave_00_restore")

	for _, removed := range []string{extraServiceLink, extraTimerLink, extraWantsLink} {
		if _, err := os.Lstat(removed); !os.IsNotExist(err) {
			t.Errorf("expected removed unit symlink %s to be pruned, stat err = %v", removed, err)
		}
	}
	assertSymlink(t, filepath.Join(env.root, "etc/systemd/system/big-apple-connect-box.timer"), "/usr/lib/big-apple-connect-box/big-apple-connect-box.timer")

	// Now simulate a failed first deploy rollback where Mender removes dest completely.
	dataDB := filepath.Join(env.root, "data/big-apple-connect-box/scans-2026-12.db")
	must(t, os.MkdirAll(filepath.Dir(dataDB), 0o700))
	must(t, os.WriteFile(dataDB, []byte("keep-me"), 0o600))
	must(t, os.RemoveAll(dest))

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
