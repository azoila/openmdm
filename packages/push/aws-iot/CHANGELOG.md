# @openmdm/push-aws-iot

## 0.2.0

### Minor Changes

- [#90](https://github.com/azoila/openmdm/pull/90) [`ad4df9d`](https://github.com/azoila/openmdm/commit/ad4df9df7cec3d27bbea0b53b872643de280eb88) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - A stable MQTT client ID per device for the signal channel.

  - `@openmdm/core`: signal tickets carry `cid`, the client ID the device must connect with, and the grant from `issueSignalTicket` returns it as `clientId`. The ID is `{topicPrefix with / as -}-{deviceId}` (new `deviceSignalClientId`), so when a device reconnects the broker drops its previous session, and two deployments in one IoT account stay apart. New `isClientIdSafe`. `verifySignalTicket` rejects a `cid` outside `[A-Za-z0-9_.:-]{1,128}`.
  - `@openmdm/push-aws-iot`: for a ticket with a client ID, the authorizer allows `iot:Connect` only under that ID and refuses a connection that uses another. Tickets without one (from older servers) still connect with any ID, unless the new `requireClientId` option is set. Agents must connect with the grant's `clientId`: openmdm-android 0.6.2 does.
  - `@openmdm/client`: `SignalTicket.clientId`.

### Patch Changes

- Updated dependencies [[`ad4df9d`](https://github.com/azoila/openmdm/commit/ad4df9df7cec3d27bbea0b53b872643de280eb88)]:
  - @openmdm/core@0.14.0

## 0.1.1

### Patch Changes

- Updated dependencies [[`25991bf`](https://github.com/azoila/openmdm/commit/25991bf33ec217ea98393172969eb27c6117ece7)]:
  - @openmdm/core@0.13.1

## 0.1.0

### Minor Changes

- [#69](https://github.com/azoila/openmdm/pull/69) [`f158dec`](https://github.com/azoila/openmdm/commit/f158dec06f2771bbbffb165c70cb92944c2f125a) Thanks [@andersonkxiass](https://github.com/andersonkxiass)! - New package: device signals through AWS IoT Core.

  - `awsIotSignalAdapter({ endpoint })`: publishes `{"type":"sync"}` to `{prefix}/devices/{deviceId}/signals` with IoT's HTTPS `Publish` call (`@aws-sdk/client-iot-data-plane`, a peer dependency). It holds no connection, so it runs on Lambda. A publish that fails or takes longer than 1.5 s becomes a failed send, never a throw.
  - `awsIotSignalUrl({ endpoint, authorizerName })`: the WebSocket URL for `signals.url`.
  - `createSignalAuthorizer({ secret })` from `@openmdm/push-aws-iot/authorizer`: the IoT custom authorizer for core's signal tickets.
    - Grants `iot:Connect`, plus `iot:Subscribe` and `iot:Receive` on exactly the ticket's topics. Never publish, never a wildcard.
    - Disconnects when the ticket expires and checks again every 5 minutes.
    - Refuses missing, expired or forged tickets, and policies over IoT's 2048-character limit, with `isAuthenticated: false`.
    - Policy documents are sent as JSON strings, as IoT documents them.
    - Imports no AWS SDK.

### Patch Changes

- Updated dependencies [[`f5150fe`](https://github.com/azoila/openmdm/commit/f5150fe22ea8747528cab402ff4b644a044f473f), [`c74695c`](https://github.com/azoila/openmdm/commit/c74695c32569bc7dea282ed343c754d9eaa02de0)]:
  - @openmdm/core@0.13.0
