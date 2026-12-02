# Baileys presence and receipts

Presence operations include subscribed contact presence and chat read/online state. The official repository README lists reading messages and updating presence. `presence.update` events describe contact status changes for subscribed chats.

Presence and read receipts are external effects that can reveal user activity. They require explicit capability permissions, per-chat policy, and rate limits. Do not enable them as incidental behavior for an unrelated task.

Sources: <https://baileys.wiki/concepts/events>, <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
