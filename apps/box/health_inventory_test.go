//go:build unix

package main

import (
	"os"
	"os/exec"
	"testing"
)

func TestHealthInventoryWrapper(t *testing.T) {
	const path = "scripts/mender/mender-inventory-bac-health"
	info, err := os.Stat(path)
	must(t, err)
	if info.Mode().Perm()&0111 == 0 {
		t.Fatal("inventory wrapper isn't executable")
	}
	// Substitute the Linux tools without needing root, a service user or a Pi.
	for _, tc := range []struct{ status, space, want string }{
		{"0", "123", "bac_health_available=1\nbac_new_scans=2\nbac_free_mib=123\n"},
		{"1", "disk-name", "bac_health_available=0\nbac_free_mib=-1\n"},
		{"1", "98765432", "bac_health_available=0\nbac_free_mib=1000000\n"},
	} {
		cmd := exec.Command("sh", "-c", `
			timeout() {
				case "$*" in
					*"runuser -u big-apple-connect-box -- /bin/sh -c "*"cd /data/big-apple-connect-box"*"exec /usr/bin/big-apple-connect-box health"*) ;;
					*) return 99 ;;
				esac
				echo "private diagnostic" >&2
				echo bac_new_scans=2
				return "$status"
			}
			df() { printf 'Avail\n%s\n' "$space"; }
			status=$1 space=$2
			. "$3"
		`, "sh", tc.status, tc.space, path)
		out, err := cmd.CombinedOutput()
		if err != nil || string(out) != tc.want {
			t.Errorf("wrapper: %q, %v; want %q", out, err, tc.want)
		}
	}
}
