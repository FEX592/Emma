# Baileys events

The official event API exposes `sock.ev`. The documentation recommends `sock.ev.process` when related events must be handled as one batch. Important event families include:

- `connection.update`: connection state and QR information.
- `creds.update`: authentication credential changes.
- `messages.upsert`: incoming/outgoing message batches; distinguish `notify` from history/backfill `append`.
- `messages.update`: delivery, read, reaction, and poll updates.
- `messaging-history.set`: history sync batches.
- `chats.*`, `contacts.*`, `groups.*`, `group-participants.update`.
- `presence.update` and `call`.

Normalize events at the Node gateway. Include event, conversation, sender, correlation, and idempotency metadata. Do not pass the socket object or raw unbounded event payloads across IPC.

Source: <https://baileys.wiki/concepts/events>.
