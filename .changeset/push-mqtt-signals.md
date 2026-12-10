---
"@openmdm/push-mqtt": minor
---

New `mqttSignalAdapter`: a publish-only MQTT adapter. It publishes `{"type":"sync"}` to `{topicPrefix}/devices/{deviceId}/signals` (default prefix `openmdm`) and returns. It does not subscribe or wait for device acks: the command stays pending until the device fetches it over HTTP, as after an FCM push. The signal never carries command data.

- Opens its connection when a send needs it and closes it after `idleTimeoutMs` (default 0, so right after the send), which makes it usable from serverless functions. Concurrent sends and batches share one connection.
- A send succeeds once the broker accepts the publish (QoS 1 by default). A failed connection or publish is returned as a failed result, never thrown.
- Refuses device IDs that are empty or contain `/`, `+`, `#` or NUL, which could address another device's topic.
- `describe()` reports `provider: 'mqtt'` and the signal topic at enrollment, plus `deviceUrl` when given. It never reports `brokerUrl`.
- Keeps no push tokens, so it combines with `fcmPushAdapter` in `createMDM({ push: [...] })`.
- `pnpm --filter @openmdm/push-mqtt test:broker` runs the round trip against a live broker (`MQTT_TEST_BROKER_URL`). CI runs it against Mosquitto over MQTT and WebSocket.
