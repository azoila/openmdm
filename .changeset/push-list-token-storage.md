---
"@openmdm/core": patch
---

Store push tokens when `createMDM` gets a list of adapters.

With `push: [fcmPushAdapter(...), mqttSignalAdapter(...)]` (the setup in the MQTT Signals recipe), no push token was stored. Devices kept registering, FCM found no token to send to, and nothing reported an error. `combinePushAdapters` always forwards `registerToken`, so the database fallback for adapters that keep no tokens never ran.

Now the first adapter in the list with a `describe` (the transport enrollment told the device about) stores the token, under its own provider, unless it keeps tokens itself. That's the same rule as for a single adapter. A list without a describing adapter stores none, as a lone adapter that tells devices to poll.
