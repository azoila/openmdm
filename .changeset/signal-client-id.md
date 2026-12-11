---
"@openmdm/core": minor
"@openmdm/push-aws-iot": minor
"@openmdm/client": minor
---

A stable MQTT client ID per device for the signal channel.

- `@openmdm/core`: signal tickets carry `cid`, the client ID the device must connect with, and the grant from `issueSignalTicket` returns it as `clientId`. The ID is `{topicPrefix with / as -}-{deviceId}` (new `deviceSignalClientId`), so when a device reconnects the broker drops its previous session, and two deployments in one IoT account stay apart. New `isClientIdSafe`. `verifySignalTicket` rejects a `cid` outside `[A-Za-z0-9_.:-]{1,128}`.
- `@openmdm/push-aws-iot`: for a ticket with a client ID, the authorizer allows `iot:Connect` only under that ID and refuses a connection that uses another. Tickets without one (from older servers) still connect with any ID, unless the new `requireClientId` option is set. Agents must connect with the grant's `clientId`: openmdm-android 0.6.2 does.
- `@openmdm/client`: `SignalTicket.clientId`.
