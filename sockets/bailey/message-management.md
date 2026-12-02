# Baileys message management

The official repository README lists delivery/read updates, edit, delete-for-everyone, delete-for-me, and chat-state operations. These operations require a validated message key and chat scope.

Treat edits and deletion as side effects. Require the correct permission and approval level, preserve an audit record, and do not claim completion until the gateway acknowledges the operation. The runtime must not replay an uncertain delete or edit after restart without an idempotency decision.

Source: <https://github.com/WhiskeySockets/Baileys/blob/master/README.md>.
