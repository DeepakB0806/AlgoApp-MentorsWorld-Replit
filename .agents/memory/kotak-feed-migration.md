---
name: Kotak feed migration
description: User-confirmed status of Kotak's old HSM and the active HSI/native market-feed split.
---

Kotak has discontinued HSM, while HSI is functional. The native market-data feed is a separate WebSocket that uses Kotak's account-specific feed URL and session `sid`; do not treat HSI authentication as proof that the native market feed is connected.

The user confirms the Bangalore relay supports HTTP and WSS, and that HSI and HSM have already used it. Distinguish the app-to-relay scheme from the relay-to-Kotak target: an HTTP listener can accept a WS upgrade and proxy the account's WSS feed, while an HTTPS probe only tests TLS on that listener.

Development and Production use the same Bangalore relay server; do not ask for separate environment-specific relay endpoints. Verify the configured ingress scheme and port against that shared server before changing the client's WebSocket scheme.

**Why:** The broker login and HSI can succeed while market-data ticks remain unavailable until the separate native feed URL, session ID, and subscription flow are correct. Confusing plain-HTTP relay ingress with WSS proxy support leads to incorrect conclusions about the existing relay.

**How to apply:** Keep legacy HSM startup stopped. Use the same relay server for Development and Production. Follow the established HSI/HSM relay URL conversion for SFeed, but validate the native feed independently: confirm Kotak auth acknowledgement and a subscribed tick rather than relying on socket-open status alone. Inspect the current relay implementation before claiming upstream TLS verification or relay-header filtering.
