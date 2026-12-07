# Wolf Sockets socket configuration

Wolf Sockets accepts a socket configuration object with the Baileys-compatible shape. Read the declarations shipped with the exact installed version before using configuration fields. The upstream references discuss browser identity, history synchronization, cached group metadata, `getMessage`, and `markOnlineOnConnect`.

EMMA should default to the smallest configuration that supports the requested task. Do not enable full-history sync, link previews, media processing, or presence features without a capability need and explicit resource policy. Never place credentials in a URL or ordinary logs.

Potential configuration areas include:

- `auth`: an implementation of the versioned authentication state interface.
- browser identity and history-sync flags.
- `cachedGroupMetadata` for group operations.
- `getMessage` backed by an authorized message store.
- online/presence behavior.

## Companion browser profile and view-once messages

EMMA uses `Browsers.android('13')` by default through the current Wolf Sockets package resolution. WhatsApp has historically delivered view-once media to phone-class companions while withholding it from web-class companions. A session linked with the Ubuntu/web-class profile cannot be upgraded in place: delete the session and pair again after changing `EMMA_WA_BROWSER=ubuntu` or the default Android profile. The Android profile may not be accepted by some WhatsApp Business accounts.

When a delivered `viewOnceMessage`, `viewOnceMessageV2`, or `viewOnceMessageV2Extension` contains media, EMMA unwraps it and sends it through the normal inbound attachment path. Files remain in the private inbound media directory under the existing retention policy; this feature does not delete them automatically. If WhatsApp sends an empty or unavailable view-once stub, the gateway exposes a truthful unavailable notice instead of attempting a download with an empty media key.

Sources: <https://github.com/wolvarex-254/wolfsocket>, <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
