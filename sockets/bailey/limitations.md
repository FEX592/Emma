# Baileys limitations and EMMA policy

Baileys is a reverse-engineered WebSocket client for WhatsApp Web, not an official WhatsApp Business Cloud API. The repository README warns against spam, stalking, and automated messaging that violates WhatsApp terms. WhatsApp account-side behavior, rate limits, protocol changes, and library breaking changes remain external risks.

EMMA has a live `plogme@2.2.17` dependency, real auth state, pairing-code flow, reconnect handling, inbound text normalization, and outbound text capability. The simulator remains visibly labeled as such for deterministic local tests. The exact dependency review and excluded optional helpers are recorded in `docs/live-pairing-review.md`.

Sources: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>, <https://baileys.wiki/authentication/session-management>.
