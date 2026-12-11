#!/bin/sh
# Builds a repeatable, hardened Mender A/B golden disk image for Raspberry Pi 5
# resident boxes using official mender-convert (pinned v5.3.1) in Docker.
#
# Output image characteristics:
# - Raspberry Pi OS Trixie 64-bit Lite with Mender A/B rootfs + auto-growing /data
# - big-apple-connect-box pre-installed via apps/box/deploy/install.sh
# - ArtifactVerifyKeys enforcing ECDSA P-256 signatures (artifact-verify-key.pem)
# - mender-connect disabled at all device layers: not installed, masked, disabled in config
# - Zero per-box secrets (stamp upload.json onto /data per SD card with image/stamp.sh)
#
# Usage:
#   MENDER_TENANT_TOKEN=... sh image/build.sh [--binary PATH] [--out-dir DIR] [--base-image PATH] [--dev-ssh]
set -eu

# Official Raspberry Pi OS Trixie Lite 64-bit image (pinned). Updating requires both lines.
RASPIOS_URL="https://downloads.raspberrypi.com/raspios_lite_arm64/images/raspios_lite_arm64-2026-12-05/2026-12-05-raspios-trixie-arm64-lite.img.xz"
RASPIOS_SHA256="995fcc1c74bc91003f861cc381847328ac2f9718bf9b3bcf972dbb11862f1a2b"
MENDER_CONVERT_VERSION="5.3.1"

usage() {
	cat >&2 <<'EOF'
usage: MENDER_TENANT_TOKEN=... sh image/build.sh [options]

Options:
  --binary PATH          Pre-built linux/arm64 big-apple-connect-box binary (default: cross-compile from apps/box)
  --base-image PATH      Local Raspberry Pi OS .img or .img.xz (default: download pinned Trixie Lite 64-bit)
  --out-dir DIR          Output directory for golden .img and .mender artifacts (default: image/out)
  --artifact-name NAME   Mender OS artifact name (default: big-apple-connect-os-<version>)
  --server-url URL       Mender server URL (default: https://hosted.mender.io/)
  --dev-ssh              Leave SSH unmasked for a bench/dev Pi (never use for resident boxes)
EOF
	exit 2
}

repo_root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
cache_dir="$repo_root/image/.cache"
out_dir="$repo_root/image/out"
binary_path=""
base_image=""
artifact_name=""
server_url="${MENDER_SERVER_URL:-https://hosted.mender.io/}"
dev_ssh=0

while [ $# -gt 0 ]; do
	case "$1" in
		--binary)
			[ $# -ge 2 ] || usage
			binary_path="$2"
			shift 2
			;;
		--base-image)
			[ $# -ge 2 ] || usage
			base_image="$2"
			shift 2
			;;
		--out-dir)
			[ $# -ge 2 ] || usage
			out_dir="$2"
			shift 2
			;;
		--artifact-name)
			[ $# -ge 2 ] || usage
			artifact_name="$2"
			shift 2
			;;
		--server-url)
			[ $# -ge 2 ] || usage
			server_url="$2"
			shift 2
			;;
		--dev-ssh)
			dev_ssh=1
			shift
			;;
		-h|--help)
			usage
			;;
		*)
			echo "unknown option: $1" >&2
			usage
			;;
	esac
done

[ -n "${MENDER_TENANT_TOKEN:-}" ] || {
	echo "error: MENDER_TENANT_TOKEN is required (export your Hosted Mender tenant token first)" >&2
	exit 1
}

command -v docker >/dev/null 2>&1 || { echo "error: docker is required to run mender-convert" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "error: docker daemon is not running" >&2; exit 1; }

sha256_check() {
	expected="$1"
	file="$2"
	if command -v sha256sum >/dev/null 2>&1; then
		printf '%s  %s\n' "$expected" "$file" | sha256sum --check >/dev/null
	else
		actual=$(shasum -a 256 "$file" | awk '{print $1}')
		[ "$actual" = "$expected" ] || { echo "error: SHA-256 mismatch for $file (got $actual, want $expected)" >&2; exit 1; }
	fi
}

mkdir -p "$cache_dir" "$out_dir"
out_dir=$(CDPATH= cd -- "$out_dir" && pwd -P)

work=$(mktemp -d)
chmod 700 "$work"
mc_dir="$cache_dir/mender-convert-${MENDER_CONVERT_VERSION}"
cleanup() {
	rm -rf "$work"
	# Clean staged overlay/config inside mender-convert so tenant token never lingers in cache.
	if [ -d "$mc_dir/input" ]; then
		rm -rf "$mc_dir/input/bac-overlay" "$mc_dir/input/bac-mender_convert_config"
	fi
}
trap cleanup EXIT

# 1. Obtain or cross-compile the linux/arm64 big-apple-connect-box binary.
version=$(git -C "$repo_root" describe --tags --always --dirty 2>/dev/null || echo "dev")
if [ -z "$artifact_name" ]; then
	artifact_name="big-apple-connect-os-${version}"
fi

if [ -z "$binary_path" ]; then
	echo "Cross-compiling apps/box for linux/arm64 (version=$version)..."
	binary_path="$work/big-apple-connect-box"
	(
		cd "$repo_root/apps/box"
		CGO_ENABLED=0 GOOS=linux GOARCH=arm64 \
			go build -trimpath -ldflags="-s -w -X main.version=${version}" -o "$binary_path" .
	)
fi

# 2. Build the hardened resident rootfs overlay.
overlay_dir="$work/overlay"
if [ "$dev_ssh" -eq 1 ]; then
	sh "$repo_root/image/build-overlay.sh" --server-url "$server_url" --dev-ssh "$binary_path" "$overlay_dir"
else
	sh "$repo_root/image/build-overlay.sh" --server-url "$server_url" "$binary_path" "$overlay_dir"
fi

# 3. Download and verify the pinned Raspberry Pi OS base image (unless supplied).
if [ -z "$base_image" ]; then
	cached_xz="$cache_dir/$(basename "$RASPIOS_URL")"
	if [ ! -f "$cached_xz" ]; then
		echo "Downloading pinned Raspberry Pi OS Trixie Lite 64-bit..."
		curl -fsSL -o "${cached_xz}.tmp" "$RASPIOS_URL"
		mv "${cached_xz}.tmp" "$cached_xz"
	fi
	echo "Verifying SHA-256 of $(basename "$cached_xz")..."
	sha256_check "$RASPIOS_SHA256" "$cached_xz"
	base_image="$cached_xz"
fi

# 4. Clone pinned mender-convert if not cached.
if [ ! -d "$mc_dir/.git" ]; then
	echo "Cloning mender-convert ${MENDER_CONVERT_VERSION}..."
	git clone --depth 1 --branch "$MENDER_CONVERT_VERSION" \
		https://github.com/mendersoftware/mender-convert.git "$mc_dir"
fi

mkdir -p "$mc_dir/input"
rm -rf "$mc_dir/input/bac-overlay" "$mc_dir/input/bac-mender_convert_config"
cp -R "$overlay_dir" "$mc_dir/input/bac-overlay"
chmod 700 "$mc_dir/input/bac-overlay"
cp "$repo_root/image/mender_convert_config" "$mc_dir/input/bac-mender_convert_config"

# Decompress base image into mender-convert/input if compressed.
base_name=$(basename "$base_image")
case "$base_name" in
	*.img.xz)
		raw_img_name="${base_name%.xz}"
		if [ ! -f "$mc_dir/input/$raw_img_name" ]; then
			echo "Decompressing $base_name..."
			xz -dkc "$base_image" > "$mc_dir/input/${raw_img_name}.tmp"
			mv "$mc_dir/input/${raw_img_name}.tmp" "$mc_dir/input/$raw_img_name"
		fi
		;;
	*.img)
		raw_img_name="$base_name"
		cp "$base_image" "$mc_dir/input/$raw_img_name"
		;;
	*)
		echo "error: --base-image must end in .img or .img.xz (got: $base_image)" >&2
		exit 1
		;;
esac

# 5. Run official mender-convert in Docker with a clean per-run deploy directory.
deploy_tmp="$work/deploy"
mkdir -p "$deploy_tmp"
echo "Running mender-convert ${MENDER_CONVERT_VERSION} (artifact=${artifact_name})..."
(
	cd "$mc_dir"
	DEPLOY_DIRECTORY="$deploy_tmp" \
	MENDER_ARTIFACT_NAME="$artifact_name" \
		./docker-mender-convert \
		--disk-image "input/${raw_img_name}" \
		--config configs/raspberrypi/uboot/debian/raspberrypi5_trixie_64bit_config \
		--config input/bac-mender_convert_config \
		--overlay input/bac-overlay
)

# 6. Move outputs to out_dir with 0600 permissions (image contains Mender TenantToken).
moved=0
for f in "$deploy_tmp/"*; do
	[ -f "$f" ] || continue
	dest="$out_dir/$(basename "$f")"
	mv "$f" "$dest"
	chmod 600 "$dest"
	echo "Built: $dest (0600)"
	moved=$((moved + 1))
done
if [ "$moved" -eq 0 ]; then
	echo "error: mender-convert completed but produced no artifacts in $deploy_tmp" >&2
	exit 1
fi
