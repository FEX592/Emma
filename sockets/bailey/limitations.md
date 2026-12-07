# Wolf Sockets limitations and EMMA policy

`wolfsocket@1.1.0` is a third-party, reverse-engineered WebSocket client for WhatsApp Web, not an official WhatsApp Business Cloud API. It is a fork of Baileys maintained by WOLF TECH. Account-side behavior, rate limits, protocol changes, package maintenance, and breaking changes remain external risks.

EMMA uses Wolf Sockets for live pairing, reconnect handling, inbound message/media/quote/mention normalization, and outbound WhatsApp operations. Its upstream-compatible API and documented fork extensions do not guarantee that every feature works with every account or current WhatsApp servers.

## View-once delivery

The adapter selects `Browsers.android('13')` by default because WhatsApp may withhold view-once media from web-class linked devices. A fresh pairing is required after changing the companion browser profile, and some WhatsApp Business accounts may reject the Android-class profile. Delivered view-once wrappers are unwrapped and passed through the ordinary inbound media path; retained files follow the existing private-media policy and are not automatically deleted. Empty or unavailable stubs are surfaced as unavailable rather than downloaded or silently discarded.

## Raw socket and pairing/connection policy

- **Raw socket methods**: Public callable methods on the paired Wolf Sockets socket are discoverable through `whatsapp_operation(discover)` and callable via `socketArgs`, alongside the store and convenience operations. This broad surface can trigger consequential WhatsApp actions.
- **Pairing and connection lifecycle stay gateway-owned**: EMMA reserves `requestPairingCode`, `fetchQRCode`, `logout`, `end`, `connect`, `reconnect`, `disconnect`, `shutdown`, `ws`, `ev`, `authState`, `auth`, and `saveCreds` for its gateway, and rejects calls to those methods with `CAPABILITY_UNSUPPORTED` or `WHATSAPP_OPERATION_UNSUPPORTED`.
- **Inspect live methods first**: Call `whatsapp_operation({ operation: "discover" })` to inspect methods exposed by the installed package. A package README or mocked test does not prove live account behavior.
- The adapter uses Wolf Sockets' standard `signalRepository.lidMapping.getPNForLID()` for phone-number resolution; it does not rely on Plogme's private `findUserId()` extension.

See `docs/live-pairing-review.md` for the exact package, integrity, lifecycle check, and audit record.

Sources: <https://github.com/wolvarex-254/wolfsocket>, <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>, <https://baileys.wiki/authentication/session-management>.
