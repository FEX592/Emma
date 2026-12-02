# Baileys reactions

Reactions are message-state operations that target an existing message. The gateway must validate the target message key, chat scope, reaction content, and permission before dispatch.

The operation has an external side effect and should carry an idempotency key. Do not retry an uncertain reaction indefinitely. Verify the gateway acceptance result and record only redacted metadata.

Source: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
