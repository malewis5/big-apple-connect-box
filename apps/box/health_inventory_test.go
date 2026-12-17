//go:build unix

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestHealthInventoryWrapper(t *testing.T) {
	const path = "deploy/mender-inventory-bac-health"
	info, err := os.Stat(path)
	must(t, err)
	if info.Mode().Perm()&0111 == 0 {
		t.Fatal("inventory wrapper isn't executable")
	}
	// Substitute the Linux tools without needing root, a service user or a Pi.
	for _, tc := range []struct{ status, snapshot, space, want string }{
		{"0", "bac_new_scans=2", "123", "bac_health_available=1\nbac_new_scans=2\nbac_free_mib=123\n"},
		{"0", "bac_new_rounds=2", "disk-name", "bac_health_available=1\nbac_new_rounds=2\nbac_free_mib=-1\n"},
		{"0", "bac_new_rounds=2", "98765432", "bac_health_available=1\nbac_new_rounds=2\nbac_free_mib=1000000\n"},
		{"0", "", "123", ""},        // inactive
		{"1", "partial", "123", ""}, // config error or timeout
	} {
		called := filepath.Join(t.TempDir(), "called-df")
		cmd := exec.Command("sh", "-c", `
			timeout() {
				case "$*" in
					*"runuser -u big-apple-connect-box -- /bin/sh -c "*"cd /data/big-apple-connect-box"*"exec /usr/bin/big-apple-connect-box health"*) ;;
					*) return 99 ;;
				esac
				echo "private diagnostic" >&2
				echo "$health"
				return "$status"
			}
			df() { touch "$called"; printf 'Avail\n%s\n' "$space"; }
			status=$1 health=$2 space=$3 called=$4
			. "$5"
		`, "sh", tc.status, tc.snapshot, tc.space, called, path)
		out, err := cmd.CombinedOutput()
		if _, err := os.Stat(called); tc.want == "" && !os.IsNotExist(err) {
			t.Error("wrapper measured free space without a snapshot")
		}
		if err != nil || string(out) != tc.want {
			t.Errorf("wrapper: %q, %v; want %q", out, err, tc.want)
		}
	}
}

func TestManagedInventoryLifecycle(t *testing.T) {
	const (
		name     = "mender-inventory-bac-health"
		target   = "/usr/lib/big-apple-connect-box/" + name
		install  = "scripts/mender/ArtifactInstall_Leave_00_install"
		rollback = "scripts/mender/ArtifactRollback_Leave_00_restore"
	)
	env := newInstallStubEnv(t, false)
	link := filepath.Join(env.root, "usr/share/mender/inventory", name)
	dest := filepath.Join(env.root, "usr/lib/big-apple-connect-box")
	absent := func() {
		t.Helper()
		if _, err := os.Lstat(link); !os.IsNotExist(err) {
			t.Fatalf("unexpected inventory link or file: %v", err)
		}
	}
	// A standalone tar install must stay standalone on a Mender base image.
	must(t, os.MkdirAll(filepath.Dir(link), 0o755))
	archive := t.TempDir()
	stageReleaseDir(t, archive, "standalone")
	env.runScript(t, filepath.Join(archive, "install.sh"))
	absent()
	if got, err := standaloneDir(env.root, env.root+managedWrapper); err != nil || got != env.root {
		t.Fatalf("standalone installation rejected local mode: %v", err)
	}
	// Managed first boot, then a repeat signed update.
	if out, err := env.runCommand(t, `sh "`+filepath.Join(archive, "install.sh")+`" --mender`); err != nil {
		t.Fatalf("managed install: %v: %s", err, out)
	}
	assertSymlink(t, link, target)
	if got, err := standaloneDir(env.root, env.root+managedWrapper); err == nil || got != "" {
		t.Fatal("managed installation permitted standalone mode")
	}
	assertMode(t, env.root+target, 0o755)
	stageReleaseDir(t, dest, "new")
	env.runScript(t, install)
	assertSymlink(t, link, target)
	assertMode(t, env.root+target, 0o755)
	// Restore a managed release, then simulate v0.2.5 with its old installer.
	env.runScript(t, rollback)
	assertSymlink(t, link, target)
	must(t, os.Remove(env.root+target))
	must(t, os.WriteFile(filepath.Join(dest, "install.sh"), []byte("#!/bin/sh\nexit 0\n"), 0o755))
	env.runScript(t, rollback)
	absent()
	// First OTA on a box without an inventory script, then first-install rollback.
	stageReleaseDir(t, dest, "first")
	env.runScript(t, install)
	assertSymlink(t, link, target)
	must(t, os.RemoveAll(dest))
	env.runScript(t, rollback)
	absent()
	// A pre-existing copy belongs to the provisioner or the operator.
	must(t, os.WriteFile(link, []byte("existing"), 0o755))
	stageReleaseDir(t, dest, "new")
	env.runScript(t, install)
	must(t, os.RemoveAll(dest))
	env.runScript(t, rollback)
	if b, err := os.ReadFile(link); err != nil || string(b) != "existing" {
		t.Fatalf("manual inventory script changed: %v", err)
	}
}
