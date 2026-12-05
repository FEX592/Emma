# Baileys limitations and EMMA policy

Baileys (`plogme@2.2.20`) is a reverse-engineered WebSocket client for WhatsApp Web, not an official WhatsApp Business Cloud API. WhatsApp account-side behavior, rate limits, protocol changes, and library breaking changes remain external risks.

EMMA runs a live `plogme@2.2.20` integration with pairing-code flow, reconnect handling, inbound text/media/quote/mention normalization, and outbound messaging/group/contact operations.

## View-once delivery

The adapter selects `Browsers.android('13')` by default because WhatsApp may withhold view-once media from web-class linked devices. A fresh pairing is required after changing the companion browser profile, and some WhatsApp Business accounts may reject the Android-class profile. Delivered view-once wrappers are unwrapped and passed through the ordinary inbound media path; retained files follow the existing private-media policy and are not automatically deleted. Empty or unavailable stubs are surfaced as unavailable rather than downloaded or silently discarded.

## Strict Capability Guard Policy

- **Only verified operations may run**: Every `whatsapp_operation` call is validated against `SUPPORTED_WHATSAPP_OPERATIONS` (the 3 store operations, 20 gateway convenience operations, and `SAFE_BAILEYS_SOCKET_METHODS` verified in `plogme@2.2.20`) before execution and at the gateway boundary.
- **Dangerous & internal socket methods are blocked**: Even though `plogme` attaches 700+ internal/auth/payment/experimental functions to the socket object, EMMA strictly blocks `logout`, `end`, `requestPairingCode`, `fetchQRCode`, `sendNode`, `sendRawMessage`, `query`, key/session-management internals, payment/UPI helpers, and non-allowlisted names with `CAPABILITY_UNSUPPORTED` / `WHATSAPP_OPERATION_UNSUPPORTED`.
- **Never attempt unsupported operations**: If an operation is not in `index_tools.md` or returned by `whatsapp_operation(discover)`, do not try it or guess method names.
- Automated contract tests may mock adapter dependencies; those mocks do not prove live WhatsApp account behavior. See `docs/live-pairing-review.md` for dependency review details.

Sources: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>, <https://baileys.wiki/authentication/session-management>.
