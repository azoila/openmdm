# Roadmap

> Scope: [`azoila/openmdm`](https://github.com/azoila/openmdm) (TypeScript server SDK) and
> [`azoila/openmdm-android`](https://github.com/azoila/openmdm-android) (Android agent and library).
> Last updated 2026-12-11.

Planned work is tracked as GitHub issues labelled
[`roadmap`](https://github.com/azoila/openmdm/issues?q=is%3Aissue+label%3Aroadmap) in each repository, with a priority:

| Label | Meaning |
|---|---|
| `P1` | Now: the next things to land |
| `P2` | Next: planned, not started |
| `P3` | Later: wanted, needs design or a larger effort |

This file is the overview. The issues hold the detail and the discussion: comment there, or open
a new issue if something is missing.

## Now (P1)

| | Repository | Item |
|---|---|---|
| [openmdm#72](https://github.com/azoila/openmdm/issues/72) | openmdm | Cross-stack contract tests between the TS server and the Android agent |
| [openmdm#73](https://github.com/azoila/openmdm/issues/73) | openmdm | Persist webhook endpoints and delivery history |
| [openmdm-android#37](https://github.com/azoila/openmdm-android/issues/37) | android | `isKioskActive` reports false under soft kiosk (API 24–27) |
| [openmdm-android#38](https://github.com/azoila/openmdm-android/issues/38) | android | CI: move off deprecated Node 20 actions and `setup-java` v4 |
| [openmdm-android#31](https://github.com/azoila/openmdm-android/issues/31) | android | Add a LICENSE file |

## Next (P2)

| | Repository | Item |
|---|---|---|
| [openmdm#74](https://github.com/azoila/openmdm/issues/74) | openmdm | Default command expiry per command type |
| [openmdm#75](https://github.com/azoila/openmdm/issues/75) | openmdm | Tests for `@openmdm/client`, `plugin-kiosk` and `storage-s3` |
| [openmdm#76](https://github.com/azoila/openmdm/issues/76) | both | Release checklist: verify on a real device before publishing |
| [openmdm#45](https://github.com/azoila/openmdm/issues/45) | openmdm | Docs: migrate to fumadocs 16 |
| [openmdm-android#39](https://github.com/azoila/openmdm-android/issues/39) | android | Report signal connection state in the heartbeat |
| [openmdm-android#40](https://github.com/azoila/openmdm-android/issues/40) | android | Measure the cellular data cost of the signal keepalive |
| [openmdm-android#41](https://github.com/azoila/openmdm-android/issues/41) | android | Real-hardware validation pass for managed provisioning and DPM calls |
| [openmdm-android#42](https://github.com/azoila/openmdm-android/issues/42) | android | `PolicyMapper`: deserialize the nested policy fields |
| [openmdm-android#43](https://github.com/azoila/openmdm-android/issues/43) | android | VPN and proxy policy stubs: implement or remove |

## Later (P3)

| | Repository | Item |
|---|---|---|
| [openmdm#77](https://github.com/azoila/openmdm/issues/77) | openmdm | Device presence from the signal broker (AWS IoT lifecycle events) |
| [openmdm-android#44](https://github.com/azoila/openmdm-android/issues/44) | android | Work profile / COPE support |
| [openmdm-android#45](https://github.com/azoila/openmdm-android/issues/45) | android | Play Integrity attestation at enrollment |
| [openmdm-android#46](https://github.com/azoila/openmdm-android/issues/46) | android | Guide: recovering a fleet from a TLS pin lockout |

## Done

The foundation, with the pull requests that delivered it.

**Server SDK (`@openmdm/*`)**

- Enrollment: HMAC-SHA256 and ECDSA P-256 device-pinned-key flows with single-use challenges (#17); enrollment rate limiting and timestamp freshness (#29); enrollment errors mapped to real HTTP statuses (#48).
- Device auth: token renewal and revocation, constant-time checks, no header-only identity (#29); agent-friendly heartbeat envelope instead of 401/404 (#29).
- Command delivery: idempotency keys, expiry, retries, dead-letter (#30); acknowledged-then-dropped commands recovered (#33); atomic command transitions scoped to the calling device (#63).
- Control plane: tenant isolation, enforced RBAC, automatic audit logging (#31); policy versioning, history, rollback and drift detection (#32).
- Device state: desired state, lifecycle state machine with two-phase unenroll, canonical inventory and update enforcement with escalation (#36, #43).
- Push: honest delivery results (#33); `createMDM` takes one adapter or a list, sends to all, and stores tokens for the first describing adapter (#65, #70).
- Signal channel: publish-only MQTT signals (#66), signal tickets for per-device subscriptions (#68), AWS IoT Core publisher and ticket authorizer (#69).
- Tooling: generated schema that runs, with CLI parity (#35); real Android provisioning payloads from `openmdm enroll qr` (#40); geofence persistence and policy-override revert (#34).

**Android (`br.com.zoila.openmdm`)**

- Published to Maven Central: `openmdm-android` (library) and `openmdm-agent` (agent core), with the agent extracted as an embeddable library.
- Security: certificate pinning to trust anchors with a signed pinning-override order; APK hash verification on install; Keystore-backed pinned-key enrollment in the library.
- Android Enterprise: managed provisioning (QR / afw#), compliance enforcement, managed configurations, OS update policy, certificate install, password policy.
- Reliability: offline-resilient heartbeat and command handling, fast in-process command polling, unlock lockouts that survive reboots correctly.
- Signals (0.6.x): MQTT over WebSocket with per-device tickets, reconnect on network change, broker pins separate from API pins.

## Contributing

Pick an issue, say you're on it in a comment, and see [CONTRIBUTING.md](CONTRIBUTING.md).
Larger items (P3) benefit from a short design note in the issue before code.
