---
"@openmdm/push-aws-iot": minor
---

New package: device signals through AWS IoT Core.

- `awsIotSignalAdapter({ endpoint })`: publishes `{"type":"sync"}` to `{prefix}/devices/{deviceId}/signals` with IoT's HTTPS `Publish` call (`@aws-sdk/client-iot-data-plane`, a peer dependency). It holds no connection, so it runs on Lambda. A publish that fails or takes longer than 1.5 s becomes a failed send, never a throw.
- `awsIotSignalUrl({ endpoint, authorizerName })`: the WebSocket URL for `signals.url`.
- `createSignalAuthorizer({ secret })` from `@openmdm/push-aws-iot/authorizer`: the IoT custom authorizer for core's signal tickets.
  - Grants `iot:Connect`, plus `iot:Subscribe` and `iot:Receive` on exactly the ticket's topics. Never publish, never a wildcard.
  - Disconnects when the ticket expires and checks again every 5 minutes.
  - Refuses missing, expired or forged tickets, and policies over IoT's 2048-character limit, with `isAuthenticated: false`.
  - Policy documents are sent as JSON strings, as IoT documents them.
  - Imports no AWS SDK.
