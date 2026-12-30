# @openmdm/cli

## 0.6.7

### Patch Changes

- [#93](https://github.com/azoila/openmdm/pull/93) [`27d12e4`](https://github.com/azoila/openmdm/commit/27d12e4b2007c6508ddef9966d1d087dc21800c6) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - `drizzleAdapter` accepts a real Drizzle Postgres database. Its `db` type used to reject every one, so callers needed a cast such as `db as never`, which can now be removed.

  `openmdm init` generates a `src/mdm.ts` that type-checks: it passes the required `tables`, and an `auth.getUser` that denies every admin request until you connect your own session lookup.

## 0.6.6

### Patch Changes

- Updated dependencies [[`ad4df9d`](https://github.com/azoila/openmdm/commit/ad4df9df7cec3d27bbea0b53b872643de280eb88)]:
  - @openmdm/core@0.14.0

## 0.6.5

### Patch Changes

- Updated dependencies [[`25991bf`](https://github.com/azoila/openmdm/commit/25991bf33ec217ea98393172969eb27c6117ece7)]:
  - @openmdm/core@0.13.1

## 0.6.4

### Patch Changes

- Updated dependencies [[`f5150fe`](https://github.com/azoila/openmdm/commit/f5150fe22ea8747528cab402ff4b644a044f473f), [`c74695c`](https://github.com/azoila/openmdm/commit/c74695c32569bc7dea282ed343c754d9eaa02de0)]:
  - @openmdm/core@0.13.0

## 0.6.3

### Patch Changes

- Updated dependencies [[`3fb7f0a`](https://github.com/azoila/openmdm/commit/3fb7f0ac4d709f5142a1c4252777add53cea2dc9)]:
  - @openmdm/core@0.12.0

## 0.6.2

### Patch Changes

- Updated dependencies [[`72d3cd6`](https://github.com/azoila/openmdm/commit/72d3cd6e515fc2e8e3cafc6c2d4750a4a781622a)]:
  - @openmdm/core@0.11.1

## 0.6.1

### Patch Changes

- Updated dependencies [[`5378703`](https://github.com/azoila/openmdm/commit/537870352eb58606c6af581c073ab9245cb1d71b)]:
  - @openmdm/core@0.11.0

## 0.6.0

### Minor Changes

- [#40](https://github.com/azoila/openmdm/pull/40) [`438fa63`](https://github.com/azoila/openmdm/commit/438fa63f04769e22297fd5539929a1642d3cb01f) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - `openmdm enroll qr` now generates a real Android provisioning QR code.

  The command used to encode a plain enrollment URL
  (`https://…/enroll?token=…`). A factory-reset Android device scanning a
  provisioning QR expects the setup wizard's JSON format — the
  `android.app.extra.PROVISIONING_*` extras — so scanning the old output did
  nothing, with no error anywhere. Users following the README's QR flow hit a
  dead end and could not tell whether their agent build or their server was at
  fault.

  The command now emits the device-owner provisioning payload the OpenMDM
  Android agent's `QREnrollmentParser` reads: the DPC package/component extras,
  optional `PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION` /
  `SIGNATURE_CHECKSUM` for factory-reset installs, and the `openmdm.*`
  admin-extras bundle (server URL, device secret, enrollment token, policy,
  group).

  New options: `--server-url` (required, or `SERVER_URL` env), `--secret` (or
  `DEVICE_SECRET` env), `--apk-url`, `--checksum`, `--token`, `--json`. The
  command warns when `--apk-url` and `--checksum` aren't passed together, and
  explains that without an APK URL the QR only works on devices that already
  have the agent installed. `.svg` output is now supported alongside `.png`.

## 0.5.0

### Minor Changes

- [#35](https://github.com/azoila/openmdm/pull/35) [`cdac7e1`](https://github.com/azoila/openmdm/commit/cdac7e14bd85721d642b9f75c1172ee8d14f0fec) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - Make `openmdm generate` emit a schema that actually works.

  **The generated SQL never ran.** Tables were emitted in declaration order, and `mdm_devices` —
  declared first — carries a foreign key to `mdm_policies`, declared after it. Postgres rejected
  the very first statement with `relation "mdm_policies" does not exist`. The SQL this generator
  produced had never successfully built a database, and nothing caught it because nothing ever
  executed it. Tables are now topologically sorted by their foreign-key dependencies (all three
  dialects), and a new e2e test pipes the generated schema into a real Postgres on every CI run.

  **The declared schema was missing tables and columns the adapter requires.** `mdmSchema` in
  core is the single source the CLI generates from, and it had drifted from the runtime schema:
  no `mdm_enrollment_challenges` (required for device-pinned-key enrollment), no
  `mdm_policy_versions`, and missing `public_key`, `enrollment_method`, `tenant_id`,
  `applied_policy_version`, and every command-durability column. Consumers who ran
  `openmdm generate` got a schema the adapter could not run against, and hand-patched the
  generated file — carrying a "do not regenerate this" warning in their own repo.

  A **parity test** now asserts every runtime table and column is declared, so this drifts into a
  red build rather than a support ticket.

  **`openmdm migrate` no longer prints stale hand-written SQL.** It shipped a ~180-line blob
  maintained by hand inside the command, which declared `VARCHAR(255)` primary keys where the
  schema says `varchar(36)` and omitted four tables entirely. Both the schema and the rollback are
  now derived from `mdmSchema`, so they cannot drift again. (The command still only prints SQL and
  keeps no migration history — use `openmdm generate` with drizzle-kit for that.)

### Patch Changes

- Updated dependencies [[`cdac7e1`](https://github.com/azoila/openmdm/commit/cdac7e14bd85721d642b9f75c1172ee8d14f0fec), [`c2c16ab`](https://github.com/azoila/openmdm/commit/c2c16ab77d7293a8d190f46ecd5f86bcf6b8704c), [`8ecf8ca`](https://github.com/azoila/openmdm/commit/8ecf8ca5902ce20523635d65a019bcb8d5aaad6e), [`5d53670`](https://github.com/azoila/openmdm/commit/5d53670c1ab09fbbf330a35ee8dcd0e43e041082), [`d141b72`](https://github.com/azoila/openmdm/commit/d141b72f54ae16b6064e5b12a38ac92ee7d02d18), [`1fa4bee`](https://github.com/azoila/openmdm/commit/1fa4bee350c5934ebb57d6c578bb5106a9853740), [`bd64cd7`](https://github.com/azoila/openmdm/commit/bd64cd711505e8724ead5a76af6a1e8c1449c558)]:
  - @openmdm/core@0.10.0

## 0.4.2

### Patch Changes

- Updated dependencies [[`00ed63f`](https://github.com/azoila/openmdm/commit/00ed63fd0be0259786cbbc29285e34f7ea77f0c0), [`8de33da`](https://github.com/azoila/openmdm/commit/8de33da48b8dd3650dfb4cc5d1d0d0f33ffe2434)]:
  - @openmdm/core@0.9.0

## 0.4.1

### Patch Changes

- Updated dependencies [[`0a58d6d`](https://github.com/azoila/openmdm/commit/0a58d6de0641c095af46cb55e871c5dafab7dff5)]:
  - @openmdm/core@0.8.0

## 0.4.0

### Minor Changes

- [#7](https://github.com/azoila/openmdm/pull/7) [`e2b2414`](https://github.com/azoila/openmdm/commit/e2b241481f2361a8b8daa257dfb2a7519f83363d) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - Wire CLI commands to the real MDM instance instead of mock data.

  The `device`, `policy`, `stats`, and `push-test` commands now load the user's
  `createMDM()` instance from a config file and execute against the real
  database and push adapter. Previously these commands printed hardcoded mock
  data or used `setTimeout` placeholders.

  **Config discovery.** On invocation the CLI searches for the MDM instance at:

  - `openmdm.config.{ts,js,mjs}`
  - `src/mdm.{ts,js,mjs}` (matches what `openmdm init` generates)
  - `mdm.{ts,js,mjs}`

  The file must export an `MDMInstance` as either a named `mdm` export or the
  default export. TypeScript sources are loaded at runtime via `jiti` so users
  do not need a separate build step.

  **What changed per command:**

  - `device list / show / sync / lock / wipe / remove` now hit
    `mdm.devices.*` methods with real database reads and real push delivery.
  - `policy list / show / create / apply` now use `mdm.policies.*` with live
    device counts via `mdm.devices.list({ policyId })`.
  - `stats` now calls `mdm.dashboard.getStats()` and
    `mdm.dashboard.getCommandSuccessRates()`.
  - `push-test` now resolves the device and invokes `mdm.push.send()`.
  - `enroll qr / token` still generate unsigned development tokens but now
    print a clear warning that HMAC-signed, server-persisted tokens are
    scoped to Phase 2b (hardware-rooted identity).
  - `migrate` remains a deprecation stub pointing to the `generate` +
    `drizzle-kit` workflow, with clearer wording about what it does not do.

  **Breaking:** commands that previously worked against hardcoded mock data
  now fail fast if no MDM config file is found. Projects generated with
  `openmdm init` already produce a compatible `src/mdm.ts`.

### Patch Changes

- Updated dependencies [[`ff0ec7f`](https://github.com/azoila/openmdm/commit/ff0ec7f545f97b2ed3620ceb542ef318ba52533c)]:
  - @openmdm/core@0.7.0

## 0.3.2

### Patch Changes

- Updated dependencies [[`41b87bd`](https://github.com/azoila/openmdm/commit/41b87bd6f71b54fba4a9a67e6d8443006a685c98), [`c713954`](https://github.com/azoila/openmdm/commit/c71395403cb24b136e54a7d98662a7f599f1297a)]:
  - @openmdm/core@0.6.0

## 0.3.1

### Patch Changes

- Updated dependencies [[`997236f`](https://github.com/azoila/openmdm/commit/997236fca5bb2311b4e736b552500aacab6c82d8)]:
  - @openmdm/core@0.4.0

## 0.3.0

### Minor Changes

- [#4](https://github.com/azoila/openmdm/pull/4) [`bf9793b`](https://github.com/azoila/openmdm/commit/bf9793b056d83093068dea26d0dd9be813844077) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - feat(cli): add schema generator command (better-auth style)

  - Add `openmdm generate` command for generating database schemas
  - Support Drizzle ORM schema generation (PostgreSQL, MySQL, SQLite)
  - Support raw SQL schema generation (PostgreSQL, MySQL, SQLite)
  - Interactive prompts for adapter and provider selection
  - Resolves drizzle-kit ESM compatibility by generating schema files users run with their own tooling

  Migration workflow now follows better-auth pattern:

  1. `npx openmdm generate --adapter drizzle --provider pg`
  2. `npx drizzle-kit generate`
  3. `npx drizzle-kit migrate`

## 0.2.1

### Patch Changes

- Updated dependencies []:
  - @openmdm/core@0.3.0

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

### Patch Changes

- Updated dependencies [[`7e46ef2`](https://github.com/azoila/openmdm/commit/7e46ef205d03dbc488c0ecf924d20aac88f60bc8)]:
  - @openmdm/core@0.2.0
