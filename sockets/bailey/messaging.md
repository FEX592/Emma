# Baileys messaging

The official repository README documents text, quoted messages, mentions, forwarding, location, contacts, reactions, polls, media, and message-state operations. Exact method signatures and message schemas are version-sensitive and must be taken from the installed package declarations and examples.

EMMA should expose narrow normalized capabilities such as `whatsapp.message.send`, `whatsapp.message.read`, and `whatsapp.message.dispatch`, not raw model access to `sock.sendMessage`. Each capability must validate chat identifiers, content size, quoted-message references, media references, permissions, rate limits, and idempotency.

Source: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
