#!/usr/bin/env bash
set -euo pipefail

DOC_DIR="/usr/share/doc/big-apple-connect"
PACKAGES_TSV="${DOC_DIR}/packages.tsv"
NOTICES_FILE="${DOC_DIR}/NOTICES"

REPO_URL="${RECIPE_PARAM_REPO_URL:-https://github.com/malewis5/big-apple-connect-box}"
SOURCE_OFFER_URL="${RECIPE_PARAM_SOURCE_OFFER_URL:-https://bigappleconnect.com/open-source}"
SOURCE_OFFER_CONTACT="${RECIPE_PARAM_SOURCE_OFFER_CONTACT:-https://github.com/malewis5/big-apple-connect-box/issues}"

install -d -m 0755 "${DOC_DIR}"

# 1. Generate packages.tsv: installed dpkg packages, versions, architectures,
#    and corresponding source package names/versions for S9 compliance & B3 archival.
{
    printf 'package\tversion\tarchitecture\tsource_package\tsource_version\n'
    dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\t${source:Package}\t${source:Version}\n' \
        | LC_ALL=C sort
} > "${PACKAGES_TSV}"
chmod 0644 "${PACKAGES_TSV}"

# 2. Generate NOTICES (project license, Go/third-party notice, written GPL/LGPL
#    source offer, and verbatim LICENCE.broadcom if present).
cat > "${NOTICES_FILE}" <<EOF
Big Apple Connect Box — Open Source Notices & Compliance (S9)
=============================================================

1. Big Apple Connect Box Software
---------------------------------
The Big Apple Connect Box measuring program (big-apple-connect-box), fleet agent
(fleet-agent), and OS image build definitions are licensed under the Apache
License, Version 2.0.

Source repository:
  ${REPO_URL}

A full copy of the Apache License, Version 2.0 is available in the repository
LICENSE file and at https://www.apache.org/licenses/LICENSE-2.0.

2. Go Runtime and Third-Party Go Modules
----------------------------------------
The big-apple-connect-box and fleet-agent binaries are compiled with the Go
programming language (BSD-3-Clause license) and include open-source Go module
dependencies declared in apps/box/go.mod and apps/fleet-agent/go.mod (including
the M-Lab NDT7 client, modernc.org/sqlite in big-apple-connect-box, and
go-jose/go-jose in fleet-agent). The full machine-readable Software Bill of
Materials (SPDX/CycloneDX) for each release is published alongside the release
artifacts.

3. Operating System Packages (Debian / Raspberry Pi OS)
-------------------------------------------------------
This image is built on Raspberry Pi OS Lite (64-bit) / Debian. The complete
inventory of installed packages, binary versions, and corresponding source
packages is recorded in:
  ${PACKAGES_TSV}

Individual package license and copyright files are installed under:
  /usr/share/doc/<package>/copyright

4. Written Offer for GPL / LGPL Corresponding Source Code
---------------------------------------------------------
This product contains software licensed under the GNU General Public License
(GPL), GNU Lesser General Public License (LGPL), and other copyleft licenses
that grant you the right to receive the corresponding source code.

In accordance with the applicable GPL/LGPL terms, we offer to provide the exact
corresponding source code for all GPL/LGPL-licensed operating system packages
included in this image for a period of at least three (3) years from the date
of distribution of this image or device.

You may obtain the corresponding source archives at no charge from:
  ${SOURCE_OFFER_URL}

To request a copy of the corresponding source code directly (at a charge no
more than the cost of physically performing source distribution), contact:
  ${SOURCE_OFFER_CONTACT}

Please include the release build identifier from /etc/bac-release when making a
request so we can match the exact package set in packages.tsv.
EOF

# Append LICENCE.broadcom verbatim if present in the image.
BROADCOM_LICENCE=""
for candidate in \
    /boot/firmware/LICENCE.broadcom \
    /boot/LICENCE.broadcom \
    /usr/lib/firmware/LICENCE.broadcom \
    /usr/share/doc/raspi-firmware/LICENCE.broadcom
do
    if [[ -f "${candidate}" ]]; then
        BROADCOM_LICENCE="${candidate}"
        break
    fi
done

if [[ -n "${BROADCOM_LICENCE}" ]]; then
    {
        printf '\n5. Broadcom Firmware Licence (%s)\n' "${BROADCOM_LICENCE}"
        printf '=============================================================\n'
        cat "${BROADCOM_LICENCE}"
        printf '\n'
    } >> "${NOTICES_FILE}"
else
    {
        printf '\n5. Broadcom Firmware Licence\n'
        printf '----------------------------\n'
        printf 'Raspberry Pi firmware components on the boot partition are subject to\n'
        printf 'LICENCE.broadcom distributed with the Raspberry Pi firmware package.\n'
    } >> "${NOTICES_FILE}"
fi

chmod 0644 "${NOTICES_FILE}"

# 3. Export compliance files to RUGIX_ARTIFACTS_DIR when running under Bakery
#    so CI (B3) can archive them and feed packages.tsv into collect-sources.sh.
if [[ -n "${RUGIX_ARTIFACTS_DIR:-}" ]]; then
    install -D -m 0644 "${PACKAGES_TSV}" "${RUGIX_ARTIFACTS_DIR}/compliance/packages.tsv"
    install -D -m 0644 "${NOTICES_FILE}" "${RUGIX_ARTIFACTS_DIR}/compliance/NOTICES"
fi
