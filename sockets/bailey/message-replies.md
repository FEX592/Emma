# Baileys replies and quoted messages

A reply is a message send that references an existing message key and quoted content according to the installed Baileys message schema. The gateway must resolve and validate the quoted message inside the authorized chat scope.

Do not let a model invent a quoted-message key or use a reference from another chat. If the referenced message is unavailable, return a stable `QUOTED_MESSAGE_NOT_FOUND` result rather than guessing.

Version note: exact `contextInfo` and message-key types must be read from the installed version.
