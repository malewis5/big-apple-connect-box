# Changelog

## [0.2.11](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.10...v0.2.11) (2026-12-18)


### Features

* **box:** run the first managed speed test after claim ([#188](https://github.com/malewis5/big-apple-connect-box/issues/188)) ([c00d5aa](https://github.com/malewis5/big-apple-connect-box/commit/c00d5aa36ee19db494938cf5ec981b0722fde39b))

## [0.2.10](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.9...v0.2.10) (2026-12-17)


### Features

* make boxes claimable and share new results only after consent ([#184](https://github.com/malewis5/big-apple-connect-box/issues/184)) ([778c300](https://github.com/malewis5/big-apple-connect-box/commit/778c30016ff1219d052055f986b9e8e0df6ea0f6))

## [0.2.9](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.8...v0.2.9) (2026-12-17)


### Features

* **box:** apply versioned SQLite migrations on writable open ([#181](https://github.com/malewis5/big-apple-connect-box/issues/181)) ([622174d](https://github.com/malewis5/big-apple-connect-box/commit/622174da85bee1811bd0342343955a0d6cd12dc0))

## [0.2.8](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.7...v0.2.8) (2026-12-17)


### Features

* **box:** add lightweight HTTPS checks to each measurement round ([#180](https://github.com/malewis5/big-apple-connect-box/issues/180)) ([a63047a](https://github.com/malewis5/big-apple-connect-box/commit/a63047a2dd2900973d5fc9f64bab0b7a775a832e))


### Bug Fixes

* correct connectivity reports across clock sync and simplify wired diagnostics ([#178](https://github.com/malewis5/big-apple-connect-box/issues/178)) ([04b8015](https://github.com/malewis5/big-apple-connect-box/commit/04b80153628ae5378054025aff6f6d38433c7936))

## [0.2.7](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.6...v0.2.7) (2026-12-17)


### Features

* **box:** collect wired diagnostics and report observed connectivity ([#176](https://github.com/malewis5/big-apple-connect-box/issues/176)) ([4c08650](https://github.com/malewis5/big-apple-connect-box/commit/4c08650ae7dfc3b9ce42d4b16e0953def42873dd))

## [0.2.6](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.5...v0.2.6) (2026-12-16)


### Bug Fixes

* **box:** include fleet health in managed installs and Mender updates ([#171](https://github.com/malewis5/big-apple-connect-box/issues/171)) ([1877a16](https://github.com/malewis5/big-apple-connect-box/commit/1877a16355fb142bcbc27ee39c7867549f171389))

## [0.2.5](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.4...v0.2.5) (2026-12-16)


### Features

* **box:** report local fleet health through opt-in Mender inventory ([#164](https://github.com/malewis5/big-apple-connect-box/issues/164)) ([0dbcb3a](https://github.com/malewis5/big-apple-connect-box/commit/0dbcb3ad6899aacc0fd8e2052b7c56dee4948248))


### Bug Fixes

* **box:** bind upload cursors to monthly SQLite database generations ([#162](https://github.com/malewis5/big-apple-connect-box/issues/162)) ([4a0d0cc](https://github.com/malewis5/big-apple-connect-box/commit/4a0d0cc5f31eef0d7932202329ca80c94c46493c))
* **box:** isolate rejected rows and retry them without blocking fresh uploads ([#163](https://github.com/malewis5/big-apple-connect-box/issues/163)) ([85fcfdc](https://github.com/malewis5/big-apple-connect-box/commit/85fcfdc660715198e8d44686e0673175445a8940))
* **box:** require a valid ingest receipt before advancing upload progress ([#161](https://github.com/malewis5/big-apple-connect-box/issues/161)) ([de1a7f6](https://github.com/malewis5/big-apple-connect-box/commit/de1a7f6ab3f573e7b17f42a0ffe383292cd66392))

## [0.2.4](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.3...v0.2.4) (2026-12-11)


### Features

* **box:** add zero-PII batch uploader and upload systemd timer ([#151](https://github.com/malewis5/big-apple-connect-box/issues/151)) ([b638bb5](https://github.com/malewis5/big-apple-connect-box/commit/b638bb5274933f23a1313ef9a1d53400f97826b4))

## [0.2.3](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.2...v0.2.3) (2026-12-11)


### Features

* **box:** sign Mender release artifacts with ECDSA P-256 ([#149](https://github.com/malewis5/big-apple-connect-box/issues/149)) ([4d0ce2e](https://github.com/malewis5/big-apple-connect-box/commit/4d0ce2e33533b26a2ef5812b5cd173b8f617409d))

## [0.2.2](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.1...v0.2.2) (2026-12-10)


### Bug Fixes

* **box:** symlink install from /usr/lib/big-apple-connect-box and harden rollback ([#146](https://github.com/malewis5/big-apple-connect-box/issues/146)) ([30621d0](https://github.com/malewis5/big-apple-connect-box/commit/30621d02d83fa81f55c9cbe83af64d2b0e36083a))

## [0.2.1](https://github.com/malewis5/big-apple-connect-box/compare/v0.2.0...v0.2.1) (2026-12-09)


### Bug Fixes

* **box:** document Mender directory artifact release ([#141](https://github.com/malewis5/big-apple-connect-box/issues/141)) ([7cffdcd](https://github.com/malewis5/big-apple-connect-box/commit/7cffdcdf74386814c559fb2666a74fb7aa7c2f62))

## [0.2.0](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.9...v0.2.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* remove custom OTA, fleet app, image builder, and CLI in favor of Mender ([#136](https://github.com/malewis5/big-apple-connect-box/issues/136))

### Features

* **box,fleet,web:** Pi 5 LED status feedback and resident QR setup page ([#134](https://github.com/malewis5/big-apple-connect-box/issues/134)) ([28e5a25](https://github.com/malewis5/big-apple-connect-box/commit/28e5a25a5b19dc82b45e828de6206ebb90cefcbf))


### Code Refactoring

* remove custom OTA, fleet app, image builder, and CLI in favor of Mender ([#136](https://github.com/malewis5/big-apple-connect-box/issues/136)) ([56e8369](https://github.com/malewis5/big-apple-connect-box/commit/56e836908a656a8a633ad2420ed5dc601e4f5aa4))

## [0.1.9](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.8...v0.1.9) (2026-12-08)


### Bug Fixes

* **box:** match the image check to the outbox's setgid mode ([#131](https://github.com/malewis5/big-apple-connect-box/issues/131)) ([4dbbd38](https://github.com/malewis5/big-apple-connect-box/commit/4dbbd3891a8ab2dda703b5b8382235b7409c8b92))

## [0.1.8](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.7...v0.1.8) (2026-12-08)


### Features

* **box,fleet:** structured diagnostics pipeline, idiomatic Suspense skeletons, and simplified single-job UI ([#129](https://github.com/malewis5/big-apple-connect-box/issues/129)) ([b71a8a0](https://github.com/malewis5/big-apple-connect-box/commit/b71a8a00bf5881caf09015d61652189282ac6a33))

## [0.1.7](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.6...v0.1.7) (2026-12-08)


### Bug Fixes

* **box:** keep outbox file open during upload to prevent inode reuse ([#126](https://github.com/malewis5/big-apple-connect-box/issues/126)) ([494a385](https://github.com/malewis5/big-apple-connect-box/commit/494a38518bb0f02b3001bb85ef8f64d7f4ded1af))

## [0.1.6](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.5...v0.1.6) (2026-12-08)


### Features

* v2 box storage, auto-rollback updater, Ed25519 signed check-in, and OIDC fleet app ([#124](https://github.com/malewis5/big-apple-connect-box/issues/124)) ([9a57140](https://github.com/malewis5/big-apple-connect-box/commit/9a57140a5425e1a69648eaf291278cd1232ecce6))

## [0.1.5](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.4...v0.1.5) (2026-12-07)


### Bug Fixes

* **box:** delete old ping rounds whole and skip pruning on unset clocks ([#113](https://github.com/malewis5/big-apple-connect-box/issues/113)) ([da79c86](https://github.com/malewis5/big-apple-connect-box/commit/da79c863b669ca3d2c73e761e0a51f8e12fcf963))

## [0.1.4](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.3...v0.1.4) (2026-12-07)


### Bug Fixes

* **box:** report the version in use and bound the clean-up of old rows ([#111](https://github.com/malewis5/big-apple-connect-box/issues/111)) ([1057df2](https://github.com/malewis5/big-apple-connect-box/commit/1057df2f208d5a1cfda783b74ffd7bdac1b2870b))

## [0.1.3](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.2...v0.1.3) (2026-12-07)


### Features

* **box:** measure with no outside programs and keep a year of pings ([#107](https://github.com/malewis5/big-apple-connect-box/issues/107)) ([eb0e1a7](https://github.com/malewis5/big-apple-connect-box/commit/eb0e1a70117d8466bccac4d4a7e8b3a1801887e4))
* **box:** ship the updater in releases, units and a golden image ([#105](https://github.com/malewis5/big-apple-connect-box/issues/105)) ([8f5aa5f](https://github.com/malewis5/big-apple-connect-box/commit/8f5aa5fc3ac701e5b9a47135b0bd95bab1870514))
* **box:** update itself from verified releases ([#106](https://github.com/malewis5/big-apple-connect-box/issues/106)) ([ede1d93](https://github.com/malewis5/big-apple-connect-box/commit/ede1d938488155d1510c0cacd011ff01c080ddf9))

## [0.1.2](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.1...v0.1.2) (2026-12-05)


### Documentation

* **box:** document immutable releases and cut 0.1.2 ([#68](https://github.com/malewis5/big-apple-connect-box/issues/68)) ([87a86ab](https://github.com/malewis5/big-apple-connect-box/commit/87a86ab9bfd19cf479254036cbf0c49428fdfa90))

## [0.1.1](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.0...v0.1.1) (2026-12-04)


### Bug Fixes

* **deps:** bump the go group across 1 directory with 2 updates ([#48](https://github.com/malewis5/big-apple-connect-box/issues/48)) ([edd24ea](https://github.com/malewis5/big-apple-connect-box/commit/edd24eaab24991c1e3cb102894be60bfc2af6381))
* **deps:** update Go and web dependencies ([#51](https://github.com/malewis5/big-apple-connect-box/issues/51)) ([13acdcb](https://github.com/malewis5/big-apple-connect-box/commit/13acdcb42c7c55b18146431749dbe84676514fda))

## [0.1.0](https://github.com/malewis5/big-apple-connect-box/compare/v0.0.4...v0.1.0) (2026-12-03)


### ⚠ BREAKING CHANGES

* replace box v1 with Linux-only v2 ([#45](https://github.com/malewis5/big-apple-connect-box/issues/45))

### Features

* replace box v1 with Linux-only v2 ([#45](https://github.com/malewis5/big-apple-connect-box/issues/45)) ([fd707da](https://github.com/malewis5/big-apple-connect-box/commit/fd707da3406dc399c44bc07f606d7d4f9172198b))

## [0.0.4](https://github.com/malewis5/big-apple-connect-box/compare/v0.0.3...v0.0.4) (2026-11-17)


### Features

* ping the router and internet every 10 seconds in daemon mode ([#40](https://github.com/malewis5/big-apple-connect-box/issues/40)) ([3239e1d](https://github.com/malewis5/big-apple-connect-box/commit/3239e1d65b1a31e0dc5de34e5975af2d866bdc86))

## [0.0.3](https://github.com/malewis5/big-apple-connect-box/compare/v0.0.2...v0.0.3) (2026-11-13)


### Bug Fixes

* **deps:** bump golang.org/x/net from 0.49.0 to 0.55.0 in /apps/box ([#14](https://github.com/malewis5/big-apple-connect-box/issues/14)) ([377276f](https://github.com/malewis5/big-apple-connect-box/commit/377276f494e446c68e6b66ab4447af615c6e7460))
* **deps:** update every dependency in one go ([#25](https://github.com/malewis5/big-apple-connect-box/issues/25)) ([fd18f5e](https://github.com/malewis5/big-apple-connect-box/commit/fd18f5e57930a2acf138834676d35d36597ad02c))

## [0.0.2](https://github.com/malewis5/big-apple-connect-box/compare/v0.0.1...v0.0.2) (2026-11-12)


### Features

* add a starter website in apps/web ([31a8585](https://github.com/malewis5/big-apple-connect-box/commit/31a8585a7c9031039167cc919342ccc87f47319f))
* move the measuring program to apps/box ([92f97e4](https://github.com/malewis5/big-apple-connect-box/commit/92f97e4b84a7818c5e4d8ec4687c77a87088169e))

## 0.0.1 (2026-11-12)

The first release: one program that measures a home internet connection and saves what it finds to a local SQLite database.

* **The setup:** cable or Wi-Fi, link speed, Wi-Fi signal, the router and modem as they describe themselves, and the provider.
* **The measurements:** ping, last-mile delay, name-lookup time, hop count and an NDT7 speed test, following [Netrics](https://github.com/internet-innovation/netrics). The router is pinged during the speed test.
* **Two kinds of scan:** light every five minutes and full every hour, or one on demand.
* **Evidence as returned:** every stored value is kept with the exact text it was read from.
* **Downloads** for Raspberry Pi, Linux, Windows and macOS, each with a checksum and a build attestation.

Run on macOS and Linux. On Windows, the tests run.


### Features

* report the version the program was built from ([8b55519](https://github.com/malewis5/big-apple-connect-box/commit/8b555197343a79bf91e132b0fb439092aa40800d))
