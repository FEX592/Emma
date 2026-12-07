# Baileys limitations and EMMA policy

Baileys (`plogme@2.2.20`) is a reverse-engineered WebSocket client for WhatsApp Web, not an official WhatsApp Business Cloud API. WhatsApp account-side behavior, rate limits, protocol changes, and library breaking changes remain external risks.

EMMA runs a live `plogme@2.2.20` integration with pairing-code flow, reconnect handling, inbound text/media/quote/mention normalization, and outbound messaging/group/contact operations.

## View-once delivery

The adapter selects `Browsers.android('13')` by default because WhatsApp may withhold view-once media from web-class linked devices. A fresh pairing is required after changing the companion browser profile, and some WhatsApp Business accounts may reject the Android-class profile. Delivered view-once wrappers are unwrapped and passed through the ordinary inbound media path; retained files follow the existing private-media policy and are not automatically deleted. Empty or unavailable stubs are surfaced as unavailable rather than downloaded or silently discarded.

## Raw Socket & Pairing/Connection Policy

- **Unrestricted raw Baileys socket access**: Every live callable method on the paired `plogme@2.2.20` socket (including transport/MEX/session helpers such as `sendNode`, `query`, `sendRawMessage`, `assertSessions`, `uploadPreKeys`, `resyncAppState`, `signalRepository.*`, etc.) is exposed by `whatsapp_operation(discover)` and callable via `socketArgs`, alongside the 26 store and convenience operations.
- **Only pairing & connection lifecycle are blocked**: EMMA strictly reserves pairing and connection-lifecycle control (`requestPairingCode`, `fetchQRCode`, `pairingCode`, `requestRegistrationCode`, `register`, `startFreshPairing`, `completePairing`, `waitForPairing`, `logout`, `end`, `connect`, `reconnect`, `disconnect`, `shutdown`, `ws`, `ev`, `authState`, `auth`, `saveCreds`) for the gateway itself and rejects calls to them with `CAPABILITY_UNSUPPORTED` / `WHATSAPP_OPERATION_UNSUPPORTED`.
- **Inspect live methods first**: Call `whatsapp_operation({ operation: "discover" })` to inspect exact methods available on the paired socket; calling a non-existent method fails with `CAPABILITY_UNSUPPORTED` / `WHATSAPP_OPERATION_UNSUPPORTED`.
- Automated contract tests may mock adapter dependencies; those mocks do not prove live WhatsApp account behavior. See `docs/live-pairing-review.md` for dependency review details.

Sources: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>, <https://baileys.wiki/authentication/session-management>.
