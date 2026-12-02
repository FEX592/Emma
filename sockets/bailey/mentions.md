# Baileys mentions

Mentions require platform identifiers, not display names. EMMA must resolve a participant through the trusted gateway identity/alias table, including phone-number JID and LID aliases, before producing a mention.

Never infer authorization from a mention, and never treat a display name as identity proof. Validate that the target participant belongs to the chat and that the requesting identity may mention or message the target.

Version note: exact mention encoding is version-sensitive; inspect the installed message type declarations before implementing an adapter.
