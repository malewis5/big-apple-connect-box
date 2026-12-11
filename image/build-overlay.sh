#!/bin/sh
# Builds the rootfs overlay directory applied on top of Raspberry Pi OS during
# mender-convert. Pure POSIX sh; works on macOS or Linux without root or Docker.
#
# Usage:
#   MENDER_TENANT_TOKEN=... sh image/build-overlay.sh [options] PROGRAM OUT_DIR
#
# Options:
#   --server-url URL      Mender server URL (default: https://hosted.mender.io/)
#   --dev-ssh             Leave ssh.service/ssh.socket unmasked (bench Pis only)
#   --allow-empty-token   Allow empty MENDER_TENANT_TOKEN (for CI / overlay tests)
set -eu

usage() {
	cat >&2 <<'EOF'
usage: MENDER_TENANT_TOKEN=... sh image/build-overlay.sh [--server-url URL] [--dev-ssh] [--allow-empty-token] PROGRAM OUT_DIR
EOF
	exit 2
}

server_url="${MENDER_SERVER_URL:-https://hosted.mender.io/}"
dev_ssh=0
allow_empty_token=0

while [ $# -gt 0 ]; do
	case "$1" in
		--server-url)
			[ $# -ge 2 ] || usage
			server_url="$2"
			shift 2
			;;
		--dev-ssh)
			dev_ssh=1
			shift
			;;
		--allow-empty-token)
			allow_empty_token=1
			shift
			;;
		-h|--help)
			usage
			;;
		--)
			shift
			break
			;;
		-*)
			echo "unknown option: $1" >&2
			usage
			;;
		*)
			break
			;;
	esac
done

[ $# -eq 2 ] || usage
program="$1"
out="$2"

repo_root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
deploy_dir="$repo_root/apps/box/deploy"
verify_key="$repo_root/apps/box/scripts/mender/artifact-verify-key.pem"

[ -f "$program" ] && [ -x "$program" ] || { echo "error: PROGRAM must be an executable file: $program" >&2; exit 1; }
[ -f "$verify_key" ] || { echo "error: missing public verification key: $verify_key" >&2; exit 1; }

# Verify ELF magic (7f454c46) and e_machine == 0xb7 (AArch64) so an x86/macOS
# binary can never be baked into a Pi 5 image by mistake.
elf_magic=$(od -An -tx1 -N4 "$program" | tr -d ' \n')
elf_arch=$(od -An -tx1 -j18 -N1 "$program" | tr -d ' \n')
if [ "$elf_magic" != "7f454c46" ] || [ "$elf_arch" != "b7" ]; then
	echo "error: PROGRAM must be a 64-bit ARM Linux ELF binary (got magic=$elf_magic machine=$elf_arch)" >&2
	exit 1
fi

case "$server_url" in
	https://*) ;;
	*)
		echo "error: --server-url must start with https:// (got: $server_url)" >&2
		exit 1
		;;
esac
# Reject characters that would break JSON string literals.
case "$server_url" in
	*\"*|*\\*|*" "*|*"	"*|*"
"*)
		echo "error: --server-url contains invalid characters" >&2
		exit 1
		;;
esac

tenant_token="${MENDER_TENANT_TOKEN:-}"
if [ -z "$tenant_token" ] && [ "$allow_empty_token" -ne 1 ]; then
	echo "error: MENDER_TENANT_TOKEN must be set (or pass --allow-empty-token for offline tests)" >&2
	exit 1
fi
case "$tenant_token" in
	*\"*|*\\*|*" "*|*"	"*|*"
"*)
		echo "error: MENDER_TENANT_TOKEN contains invalid characters" >&2
		exit 1
		;;
esac

if [ -e "$out" ]; then
	if [ ! -d "$out" ] || [ -n "$(ls -A "$out")" ]; then
		echo "error: OUT_DIR already exists and is not empty: $out" >&2
		exit 1
	fi
else
	mkdir -p "$out"
fi
out=$(CDPATH= cd -- "$out" && pwd -P)

work=$(mktemp -d)
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

# 1. Install big-apple-connect-box via the canonical offline DESTDIR installer.
cp -R "$deploy_dir" "$work/deploy"
cp "$program" "$work/deploy/big-apple-connect-box"
chmod 755 "$work/deploy/big-apple-connect-box"
DESTDIR="$out" sh "$work/deploy/install.sh"

# 2. Install Mender signature verification key, mender.conf, and hard-disabled mender-connect.conf.
install -d -m 755 "$out/etc/mender"
install -m 644 "$verify_key" "$out/etc/mender/artifact-verify-key.pem"

umask 077
cat > "$out/etc/mender/mender.conf" <<EOF
{
  "ServerURL": "${server_url}",
  "TenantToken": "${tenant_token}",
  "ArtifactVerifyKeys": [
    "/etc/mender/artifact-verify-key.pem"
  ]
}
EOF
chmod 600 "$out/etc/mender/mender.conf"

# Defense-in-depth Layer 3: even if mender-connect were ever added later, every
# troubleshooting capability (shell, file transfer, port forward, client proxy) is disabled.
cat > "$out/etc/mender/mender-connect.conf" <<'EOF'
{
  "FileTransfer": {
    "Disable": true
  },
  "MenderClient": {
    "Disable": true
  },
  "PortForward": {
    "Disable": true
  },
  "Terminal": {
    "Disable": true
  }
}
EOF
chmod 600 "$out/etc/mender/mender-connect.conf"
umask 022

# 3. Mask mender-connect (Layer 2) and unnecessary/inbound resident services.
install -d -m 755 "$out/etc/systemd/system"
masked_units="mender-connect.service userconfig.service avahi-daemon.service avahi-daemon.socket bluetooth.service"
if [ "$dev_ssh" -ne 1 ]; then
	masked_units="$masked_units ssh.service ssh.socket"
fi
for unit in $masked_units; do
	ln -sf /dev/null "$out/etc/systemd/system/$unit"
done

# 4. Feed the Pi hardware watchdog from PID 1 and keep systemd journal in RAM.
install -d -m 755 "$out/etc/systemd/system.conf.d" "$out/etc/systemd/journald.conf.d"
printf '[Manager]\nRuntimeWatchdogSec=15s\n' > "$out/etc/systemd/system.conf.d/90-box-watchdog.conf"
printf '[Journal]\nStorage=volatile\n' > "$out/etc/systemd/journald.conf.d/90-box-storage.conf"
chmod 644 \
	"$out/etc/systemd/system.conf.d/90-box-watchdog.conf" \
	"$out/etc/systemd/journald.conf.d/90-box-storage.conf"
