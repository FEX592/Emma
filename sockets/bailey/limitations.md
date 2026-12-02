# Baileys limitations and EMMA policy

Baileys is a reverse-engineered WebSocket client for WhatsApp Web, not an official WhatsApp Business Cloud API. The repository README warns against spam, stalking, and automated messaging that violates WhatsApp terms. WhatsApp account-side behavior, rate limits, protocol changes, and library breaking changes remain external risks.

EMMA currently has no live Baileys dependency, no real auth state, no real QR/pairing-code flow, and no outbound WhatsApp capability. The simulator must remain visibly labeled as such. A future adapter must pass independent package, dependency, egress, account-side-effect, storage, reconnect, and target-device review before activation.

Sources: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>, <https://baileys.wiki/authentication/session-management>.
