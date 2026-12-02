# Baileys connection management

The socket is a persistent WebSocket connection. `connection.update` reports lifecycle changes. After QR scanning, WhatsApp may deliberately disconnect the socket so the client can reconnect with full credentials. Reconnect behavior must classify logout/authentication errors separately from transient network errors.

EMMA's gateway should own a serialized lifecycle state machine, bounded retry with backoff and jitter, credential-preserving reconnect, explicit logout/reset, and stable redacted error codes. A process restart must recover only from durable auth state and must never replay an unknown external side effect blindly.

Source: <https://baileys.wiki/authentication/qr-code>.
