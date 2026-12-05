# Changelog

## [0.1.2](https://github.com/malewis5/big-apple-connect-box/compare/v0.1.1...v0.1.2) (2026-12-05)


### Features

* **box:** add version, self-check, --save-ok, and OTA update flags (B1) ([#53](https://github.com/malewis5/big-apple-connect-box/issues/53)) ([6beed23](https://github.com/malewis5/big-apple-connect-box/commit/6beed23f1ff187398d3735f4b01bc467fa185cf7))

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
