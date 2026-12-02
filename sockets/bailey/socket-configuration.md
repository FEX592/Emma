# Baileys socket configuration

Baileys accepts a socket configuration object. The exact fields and types must be read from the installed version's `SocketConfig` declaration before use. The official references discuss browser identity, history synchronization, cached group metadata, `getMessage`, and `markOnlineOnConnect`.

EMMA should default to the smallest configuration that supports the requested task. Do not enable full-history sync, link previews, media processing, or presence features without a capability need and explicit resource policy. Never place credentials in a URL or ordinary logs.

Potential configuration areas include:

- `auth`: an implementation of the versioned authentication state interface.
- browser identity and history-sync flags.
- `cachedGroupMetadata` for group operations.
- `getMessage` backed by an authorized message store.
- online/presence behavior.

Source: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
