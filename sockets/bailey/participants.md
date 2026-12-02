# Baileys group participants

Participant identifiers may be phone-number JIDs or LIDs and can include device suffixes. Normalize identifiers through the gateway's trusted alias table. Do not resolve identity from message text, display names, or profile pictures.

Adding, removing, promoting, demoting, approving, or rejecting participants changes external access and requires an authorization check plus the configured approval policy.

Version note: exact group-participant payloads and method signatures must be checked against the installed package.
