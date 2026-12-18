---
name: Kotak Consumer ID metadata
description: How to handle separately supplied Consumer IDs alongside Kotak Neo UCC credentials.
---

Store a separately supplied Consumer ID as optional metadata on its Kotak broker profile, distinct from UCC and `clientId`. Do not pass it in Kotak Current v3 login or order requests unless official documentation adds that field.

**Why:** The official Current v3 SDK authentication functions document Consumer Key, mobile number, UCC, TOTP, and MPIN, but no additional Consumer ID. The SDK response identifiers `sid` and `rid` are session/request identifiers, not account Consumer IDs. Checked 2026-12-18.

**How to apply:** When a user supplies an identifier without an official API mapping, keep it profile-scoped and optional, prevent public API responses from returning its raw value, and re-check the official SDK/docs before ever using it in broker requests.

References:
- https://github.com/Kotak-Neo/kotak-neo-python/blob/main/docs/functions/authentication/totp_login.md
- https://github.com/Kotak-Neo/kotak-neo-python/blob/main/docs/functions/authentication/totp_validate.md
- https://github.com/Kotak-Neo/kotak-neo-python/blob/main/neo_api_client/services/totp.py
