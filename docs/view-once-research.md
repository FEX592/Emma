# View-once and companion-browser research

## Findings

- The current lockfile resolution, `wolfsocket@1.1.0`, exports `Browsers.android('13')`, which produces an Android-class browser descriptor. `Browsers.ubuntu('Chrome')` remains available as a web-class descriptor.
- Baileys documents QR and phone-number pairing through `connection.update`; pairing codes require an E.164 phone number without a plus sign.
- WhatsApp may withhold view-once media from web-class linked devices. An Android-class companion can receive the content after a fresh pairing, but this depends on WhatsApp account-side behavior and may be rejected for some Business accounts.
- When a delivered message contains `viewOnceMessage`, `viewOnceMessageV2`, or `viewOnceMessageV2Extension`, EMMA can unwrap it and use the existing `downloadMediaMessage` path. If WhatsApp delivers only an empty view-once stub, there is no media key to download and EMMA must report it as unavailable.
- EMMA intentionally retains downloaded inbound media under its existing private-media policy. This feature adds no automatic deletion or cache cleanup.

## Sources

- [Baileys connecting and pairing documentation](https://baileys.wiki/docs/socket/connecting/)
- [Baileys message handling documentation](https://baileys.wiki/docs/socket/handling-messages/)
- [Baileys view-once companion-device issue #2930](https://github.com/WhiskeySockets/Baileys/issues/2930)
- [Wolf Sockets npm registry metadata](https://registry.npmjs.org/wolfsocket)
