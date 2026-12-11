#!/bin/sh
# Stamps a single box's upload.json (created by `pnpm --filter web db:provision`)
# onto a flashed resident SD card's /data partition (or a copied golden .img).
#
# On first boot, systemd-sysusers creates the big-apple-connect-box account and
# tmpfiles.conf's `Z /data/big-apple-connect-box` rule sets ownership while
# preserving 0600 permissions on upload.json.
#
# Usage:
#   sh image/stamp.sh --data-dir /mnt/data provisioned/<box_id>/upload.json
#   sudo sh image/stamp.sh --partition /dev/sdX4 provisioned/<box_id>/upload.json
#   sudo sh image/stamp.sh --image box-copy.img provisioned/<box_id>/upload.json
set -eu

usage() {
	cat >&2 <<'EOF'
usage: sh image/stamp.sh [--force] (--data-dir DIR | --partition DEV | --image FILE.img) UPLOAD_JSON
EOF
	exit 2
}

mode=""
target=""
force=0

while [ $# -gt 0 ]; do
	case "$1" in
		--data-dir)
			[ $# -ge 2 ] || usage
			mode="dir"
			target="$2"
			shift 2
			;;
		--partition)
			[ $# -ge 2 ] || usage
			mode="part"
			target="$2"
			shift 2
			;;
		--image)
			[ $# -ge 2 ] || usage
			mode="image"
			target="$2"
			shift 2
			;;
		--force)
			force=1
			shift
			;;
		-h|--help)
			usage
			;;
		*)
			break
			;;
	esac
done

[ -n "$mode" ] && [ $# -eq 1 ] || usage
upload_json="$1"

[ -f "$upload_json" ] || { echo "error: upload.json not found: $upload_json" >&2; exit 1; }

# Validate upload.json structure without printing its ingest_token.
validate_upload_json() {
	file="$1"
	if command -v python3 >/dev/null 2>&1; then
		python3 - "$file" <<'PY'
import json, sys, urllib.parse
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
if not isinstance(data, dict):
    sys.exit("error: upload.json must be a JSON object")
endpoint = data.get("endpoint")
token = data.get("ingest_token")
if not isinstance(endpoint, str) or not endpoint:
    sys.exit("error: upload.json missing endpoint")
parsed = urllib.parse.urlparse(endpoint)
if parsed.scheme not in ("https", "http") or not parsed.netloc:
    sys.exit("error: upload.json endpoint must be an http(s) URL")
if parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"):
    sys.exit("error: upload.json endpoint must use https:// for non-loopback hosts")
if not isinstance(token, str) or len(token) < 16:
    sys.exit("error: upload.json missing valid ingest_token")
PY
	elif command -v node >/dev/null 2>&1; then
		node -e '
const fs = require("node:fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("upload.json must be a JSON object");
const u = new URL(data.endpoint);
if (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))) {
  throw new Error("upload.json endpoint must use https://");
}
if (typeof data.ingest_token !== "string" || data.ingest_token.length < 16) {
  throw new Error("upload.json missing valid ingest_token");
}
' "$file"
	else
		grep -q '"endpoint"' "$file" && grep -q '"ingest_token"' "$file" || {
			echo "error: upload.json must contain endpoint and ingest_token" >&2
			exit 1
		}
	fi
}

validate_upload_json "$upload_json"

work=""
loop=""
mounted=""
cleanup() {
	if [ -n "$mounted" ]; then
		umount "$mounted" 2>/dev/null || true
	fi
	if [ -n "$loop" ]; then
		losetup -d "$loop" 2>/dev/null || true
	fi
	if [ -n "$work" ]; then
		rm -rf "$work"
	fi
}
trap cleanup EXIT

case "$mode" in
	dir)
		[ -d "$target" ] || { echo "error: --data-dir does not exist: $target" >&2; exit 1; }
		data_root="$target"
		;;
	part)
		[ -b "$target" ] || { echo "error: --partition is not a block device: $target" >&2; exit 1; }
		[ "$(id -u)" -eq 0 ] || { echo "error: --partition requires root (run with sudo)" >&2; exit 1; }
		work=$(mktemp -d)
		mkdir -p "$work/data"
		mount "$target" "$work/data"
		mounted="$work/data"
		data_root="$mounted"
		;;
	image)
		[ -f "$target" ] || { echo "error: --image file not found: $target" >&2; exit 1; }
		[ "$(id -u)" -eq 0 ] || { echo "error: --image requires root on Linux (run with sudo)" >&2; exit 1; }
		command -v losetup >/dev/null 2>&1 || { echo "error: losetup is required for --image (Linux only)" >&2; exit 1; }
		work=$(mktemp -d)
		mkdir -p "$work/data"
		loop=$(losetup --find --show --partscan "$target")
		tries=0
		until mount "${loop}p4" "$work/data" 2>/dev/null; do
			tries=$((tries + 1))
			[ "$tries" -lt 10 ] || { echo "error: could not mount Mender /data partition (${loop}p4)" >&2; exit 1; }
			sleep 1
		done
		mounted="$work/data"
		data_root="$mounted"
		;;
esac

box_dir="$data_root/big-apple-connect-box"
dest="$box_dir/upload.json"

if [ -e "$dest" ] && [ "$force" -ne 1 ]; then
	echo "error: refusing to overwrite existing $dest (pass --force to replace)" >&2
	exit 1
fi

umask 077
install -d -m 700 "$box_dir"
tmp_dest="$box_dir/.upload.json.tmp.$$"
cp "$upload_json" "$tmp_dest"
chmod 600 "$tmp_dest"
mv -f "$tmp_dest" "$dest"
sync

echo "Stamped upload.json (0600) into $dest."
