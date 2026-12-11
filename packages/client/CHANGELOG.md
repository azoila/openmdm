# @openmdm/client

## 0.5.0

### Minor Changes

- [#90](https://github.com/azoila/openmdm/pull/90) [`ad4df9d`](https://github.com/azoila/openmdm/commit/ad4df9df7cec3d27bbea0b53b872643de280eb88) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - A stable MQTT client ID per device for the signal channel.

  - `@openmdm/core`: signal tickets carry `cid`, the client ID the device must connect with, and the grant from `issueSignalTicket` returns it as `clientId`. The ID is `{topicPrefix with / as -}-{deviceId}` (new `deviceSignalClientId`), so when a device reconnects the broker drops its previous session, and two deployments in one IoT account stay apart. New `isClientIdSafe`. `verifySignalTicket` rejects a `cid` outside `[A-Za-z0-9_.:-]{1,128}`.
  - `@openmdm/push-aws-iot`: for a ticket with a client ID, the authorizer allows `iot:Connect` only under that ID and refuses a connection that uses another. Tickets without one (from older servers) still connect with any ID, unless the new `requireClientId` option is set. Agents must connect with the grant's `clientId`: openmdm-android 0.6.2 does.
  - `@openmdm/client`: `SignalTicket.clientId`.

## 0.4.0

### Minor Changes

- [#68](https://github.com/azoila/openmdm/pull/68) [`f5150fe`](https://github.com/azoila/openmdm/commit/f5150fe22ea8747528cab402ff4b644a044f473f) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - Signal tickets, so a device can subscribe to its own MQTT signal topic.

  - `@openmdm/core`: new `createMDM({ signals: { secret, url, topicPrefix?, ttlSeconds? } })` and `mdm.issueSignalTicket(deviceId)`. It returns `{ url, token, topics, expiresAt }` for the device's own topic (`{prefix}/devices/{deviceId}/signals`), or `null` when signals are off or the device is blocked or unenrolled. Unenrolling devices still get a ticket so they can fetch the unenroll command. An empty `secret` or `url` fails at startup. Also exports `signSignalTicket`, `verifySignalTicket` (depends only on `node:crypto`, for authorizers), `deviceSignalTopic` and `isTopicSafeId`. Ticket format: `base64url(JSON {sub, topics, exp}).base64url(HMAC-SHA256)`.
  - `@openmdm/hono`: `GET /agent/signals/ticket`, behind device-token auth. Answers `{ ticket }` with `Cache-Control: no-store`, and `unenroll` when the device row is gone.
  - `@openmdm/client`: `getSignalTicket()`.
  - `@openmdm/push-mqtt`: `signalTopic` is now core's `deviceSignalTopic`, so the publish topic and the ticket topic come from one function.

  New docs recipe: MQTT Signals.

## 0.3.0

### Minor Changes

- [#29](https://github.com/azoila/openmdm/pull/29) [`d141b72`](https://github.com/azoila/openmdm/commit/d141b72f54ae16b6064e5b12a38ac92ee7d02d18) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - Fix the client↔server protocol break, close a device-auth bypass, and rate-limit enrollment.

  **Breaking (security fix): a bare `X-Device-Id` header no longer authenticates.**
  `deviceAuth` previously accepted the header as sufficient identity when no bearer
  token was present. Device ids are enumerable, so anyone could read any device's
  commands and config by sending the header. A verified device token is now the only
  accepted identity. Agents that relied on the header must send their token.

  **New agent routes.** `@openmdm/client` called four endpoints the adapter never
  served, so token refresh, command polling, event reporting, and push-token removal
  all 404'd against the shipped server:

  - `POST /agent/refresh-token` — exchanges the current token for a fresh one. Not
    behind `deviceAuth` by design: it accepts a recently-expired token (within the
    server's renewal grace window) so an agent that slept past expiry can recover.
    The signature is still fully verified, and unenrolled/blocked devices are refused.
  - `GET /agent/commands/pending` — poll commands without a full heartbeat.
  - `POST /agent/events` — agent-reported events (crashes, kiosk exit attempts).
  - `DELETE /agent/push-token` — remove one provider's token, or all of them.

  **Rate limiting** on the unauthenticated enrollment routes (`POST /agent/enroll`,
  `GET /agent/enroll/challenge`), enabled by default at 60 requests/60s per client IP.
  It is in-memory and per-process, so with N replicas the effective limit is N × max;
  pass `rateLimit: false` if your reverse proxy already handles this.

  **Client**: `refreshToken()` is now exposed on `MDMClient` for proactive rotation, and
  the automatic 401 → refresh → retry path now uses the device token rather than a
  `refreshToken` field the server never issued.

  A new contract test suite drives the real client against the real adapter over HTTP,
  so this class of divergence fails CI instead of shipping.

## 0.2.1

### Patch Changes

- [#9](https://github.com/azoila/openmdm/pull/9) [`ff0ec7f`](https://github.com/azoila/openmdm/commit/ff0ec7f545f97b2ed3620ceb542ef318ba52533c) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - Fix device enrollment signature divergence + add critical-path test coverage.

  **Bug fix (wire break):** `@openmdm/core`'s `verifyEnrollmentSignature()` used
  the canonical form `${identifier}:${timestamp}`, while `@openmdm/client`'s
  `generateEnrollmentSignature()` used a 9-field pipe-delimited form
  `[model, manufacturer, osVersion, serialNumber, imei, macAddress, androidId, method, timestamp].join('|')`.
  The two formats produce completely different HMACs, so any device using
  `@openmdm/client` to enroll against a server with `enrollment.deviceSecret`
  configured would **always fail** with `EnrollmentError: Invalid enrollment
signature`.

  The server now uses the same 9-field form as the client. This is the
  stronger signature (commits to the entire device-identity payload, not just
  the identifier) and matches the client without a client code change. For
  any device that enrolled against a pre-fix server with a configured
  `deviceSecret`, re-enrollment is required — but `@openmdm/client` users
  could not successfully enroll at all in practice, so there is no breaking
  upgrade path for real deployments.

  `verifyEnrollmentSignature()` is now exported from `@openmdm/core` for
  integrators who handle enrollment outside the default `mdm.enroll()` flow.
  `generateEnrollmentSignature()` is now exported from `@openmdm/client` so
  test suites and custom agents can reuse it.

  **New test coverage** — 59 new tests across critical-path code:

  - `packages/core/tests/enrollment-signature.test.ts` — contract test that
    imports both sides (core `verifyEnrollmentSignature` + client
    `generateEnrollmentSignature`) and asserts they agree on a shared
    fixture. This is the test that would have caught the bug.
  - `packages/core/tests/webhooks.test.ts` — HMAC signing, `sha256=` header
    format, timing-safe verify, 4xx-no-retry, 429/5xx retry, network-error
    retry, wildcard event matching, custom header pass-through, disabled
    endpoint skip.
  - `packages/core/tests/agent-protocol.test.ts` — `wantsAgentProtocolV2()`
    strict `'2'` equality (including whitespace + future version rejection),
    envelope builders, wire constant stability.
  - `packages/adapters/hono/tests/agent-envelope.test.ts` — v1↔v2 branching
    in `agentOkResponse`, `agentFailResponse`, `isAgentV2`, including the
    `reauth→401`, `unenroll→404`, `retry→503` legacy status mapping.
  - `packages/adapters/hono/tests/device-auth.test.ts` — integration test
    that mounts `honoAdapter()` against a mocked MDMInstance and fires
    requests at `/agent/heartbeat`, asserting the exact invariant that
    caused the original production auto-unenroll bug: a bad token becomes
    `reauth` under v2, NEVER `unenroll`.

  Vitest is now wired up in `@openmdm/hono` (config + test script). CI via
  turbo automatically picks up any workspace with a `test` script, so no
  workflow changes needed.

  Test totals: 35 → 94 passing across 7 files.

## 0.2.0

### Minor Changes

- [`7e46ef2`](https://github.com/azoila/openmdm/commit/7e46ef205d03dbc488c0ecf924d20aac88f60bc8) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - Initial release of OpenMDM - a modern, embeddable Mobile Device Management SDK for TypeScript.

  **Core Features:**

  - Device enrollment and management
  - Policy configuration and deployment
  - Command execution (sync, lock, wipe, reboot)
  - Application management
  - Event system with webhooks

  **Adapters:**

  - Hono framework adapter for HTTP endpoints
  - Drizzle ORM adapter for database operations
  - S3 storage adapter for APK uploads

  **Push Notifications:**

  - Firebase Cloud Messaging (FCM) adapter
  - MQTT adapter for private networks

  **Plugins:**

  - Kiosk mode plugin
  - Geofencing plugin

  **Tools:**

  - CLI for device and policy management
  - Client SDK for device-side integration
