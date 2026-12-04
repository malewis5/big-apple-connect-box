#!/usr/bin/env bash
set -euo pipefail

# Ensure CA trust store is up to date after installing ca-certificates.
if command -v update-ca-certificates >/dev/null 2>&1; then
    update-ca-certificates
fi

# 1. Disable SSH on box-pi4.
# Do not mask ssh.service so box-pi4-bench can cleanly layer core/ssh on top.
systemctl disable ssh.service ssh.socket 2>/dev/null || true
if dpkg-query -W -f='${Status}' openssh-server 2>/dev/null | grep -q "install ok installed"; then
    DEBIAN_FRONTEND=noninteractive apt-get purge -y openssh-server
    DEBIAN_FRONTEND=noninteractive apt-get autoremove -y
fi
rm -f /boot/ssh /boot/ssh.txt /boot/firmware/ssh /boot/firmware/ssh.txt

# 2. Disable password logins on all local login accounts.
# Using '*' in /etc/shadow disables password authentication everywhere while
# still permitting SSH public-key login for root when box-pi4-bench layers core/ssh.
usermod -p '*' root
while IFS=: read -r username _ uid _ _ _ shell; do
    if [ "${uid}" -ge 1000 ] && [ "${username}" != "nobody" ]; then
        case "${shell}" in
            */nologin|*/false) ;;
            *) usermod -p '*' "${username}" ;;
        esac
    fi
done < /etc/passwd

# 3. Configure systemd hardware watchdog (S4).
install -D -m 0644 \
    "${RECIPE_DIR}/files/bac-watchdog.conf" \
    /etc/systemd/system.conf.d/bac-watchdog.conf

# 4. Configure Rugix persistent state for ONLY the four allowed directories.
install -d -m 0755 /etc/rugix/state
find /etc/rugix/state -mindepth 1 -maxdepth 1 -type f -name '*.toml' -delete
install -m 0644 \
    "${RECIPE_DIR}/files/bac-state.toml" \
    /etc/rugix/state/bac-state.toml

# Ensure persisted directory mountpoints exist in the base rootfs with safe defaults.
install -d -m 0700 /var/lib/big-apple-connect-box
install -d -m 0700 /var/lib/bac-fleet
install -d -m 0755 /var/lib/bac-ota
install -d -m 0755 /var/lib/systemd/timesync
