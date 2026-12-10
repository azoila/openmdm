---
"@openmdm/core": minor
"@openmdm/hono": minor
"@openmdm/client": minor
"@openmdm/push-mqtt": patch
---

Signal tickets, so a device can subscribe to its own MQTT signal topic.

- `@openmdm/core`: new `createMDM({ signals: { secret, url, topicPrefix?, ttlSeconds? } })` and `mdm.issueSignalTicket(deviceId)`. It returns `{ url, token, topics, expiresAt }` for the device's own topic (`{prefix}/devices/{deviceId}/signals`), or `null` when signals are off or the device is blocked or unenrolled. Unenrolling devices still get a ticket so they can fetch the unenroll command. An empty `secret` or `url` fails at startup. Also exports `signSignalTicket`, `verifySignalTicket` (depends only on `node:crypto`, for authorizers), `deviceSignalTopic` and `isTopicSafeId`. Ticket format: `base64url(JSON {sub, topics, exp}).base64url(HMAC-SHA256)`.
- `@openmdm/hono`: `GET /agent/signals/ticket`, behind device-token auth. Answers `{ ticket }` with `Cache-Control: no-store`, and `unenroll` when the device row is gone.
- `@openmdm/client`: `getSignalTicket()`.
- `@openmdm/push-mqtt`: `signalTopic` is now core's `deviceSignalTopic`, so the publish topic and the ticket topic come from one function.

New docs recipe: MQTT Signals.
