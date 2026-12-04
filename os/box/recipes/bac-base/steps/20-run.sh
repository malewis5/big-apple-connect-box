#!/usr/bin/env bash
set -euo pipefail

# Configure Raspberry Pi 4 boot partition watchdog parameters (S4) in
# ${RUGIX_LAYER_DIR}/roots/boot/{config.txt,cmdline.txt}.
BOOT_DIR="${RUGIX_LAYER_DIR}/roots/boot"
CONFIG_TXT="${BOOT_DIR}/config.txt"
CMDLINE_TXT="${BOOT_DIR}/cmdline.txt"

if [ ! -f "${CONFIG_TXT}" ]; then
    echo "error: expected Pi boot config at ${CONFIG_TXT}" >&2
    exit 1
fi

if [ ! -f "${CMDLINE_TXT}" ]; then
    echo "error: expected Pi kernel cmdline at ${CMDLINE_TXT}" >&2
    exit 1
fi

# Remove any first-boot SSH trigger files from the boot partition.
rm -f "${BOOT_DIR}/ssh" "${BOOT_DIR}/ssh.txt"

# Ensure config.txt sets kernel_watchdog_timeout=120 under [all] so no
# preceding model filter section in config.txt can shadow it.
tmp_config="$(mktemp)"
grep -Ev '^[[:space:]]*kernel_watchdog_timeout=' "${CONFIG_TXT}" > "${tmp_config}" || true
printf '\n# Big Apple Connect hardware watchdog (S4)\n[all]\nkernel_watchdog_timeout=120\n' >> "${tmp_config}"
mv "${tmp_config}" "${CONFIG_TXT}"

# Ensure cmdline.txt remains a single line with panic=10 and bcm2835_wdt.nowayout=1.
raw_cmdline="$(tr '\r\n' '  ' < "${CMDLINE_TXT}")"
cleaned_tokens=()
for token in ${raw_cmdline}; do
    case "${token}" in
        panic=*|bcm2835_wdt.nowayout=*)
            ;;
        *)
            cleaned_tokens+=("${token}")
            ;;
    esac
done
cleaned_tokens+=("panic=10" "bcm2835_wdt.nowayout=1")
printf '%s\n' "${cleaned_tokens[*]}" > "${CMDLINE_TXT}"
