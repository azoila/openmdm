---
"@openmdm/core": minor
"@openmdm/push-fcm": minor
---

`createMDM({ push })` now takes a push adapter, or a list of them, as the docs already showed. Before, `push: fcmPushAdapter(...)` failed the type check and, at runtime, was replaced by an adapter that only logged sends, so consumers patched `mdm.push.send` themselves. A provider config is still accepted.

- New `combinePushAdapters(...adapters)`: sends through all of them and succeeds when any delivers.
- New optional `PushAdapter.describe(deviceId)`: what enrollment tells the device about the transport. `fcmPushAdapter` reports `{ provider: 'fcm' }`. An adapter without it makes enrollment report `polling`.
- When an adapter keeps no push tokens itself, they are stored in the database under the provider its `describe` reports.
