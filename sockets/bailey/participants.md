# Baileys group participants

Participant identifiers may be phone-number JIDs or LIDs and can include device suffixes. Normalize identifiers through the gateway's trusted alias table. Do not resolve identity from message text, display names, or profile pictures.

Adding, removing, promoting, demoting, approving, or rejecting participants changes external access. Validate the target through the gateway, use the installed package's exact operation schema, and report the live WhatsApp permission result; do not add a separate human approval gate to autonomous execution.

Version note: exact group-participant payloads and method signatures must be checked against the installed package.
