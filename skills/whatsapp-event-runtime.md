# WhatsApp Event Runtime Skill (`manage_whatsapp_modules`)

Use `manage_whatsapp_modules` (owner-only) whenever you need custom, durable WhatsApp event processing, automation, moderation, routing, reaction tracking, group lifecycle handling, or multi-module systems. This replaces the old declarative trigger tool completely.

## Core Actions
- `status` / `list` / `get` — inspect runtime health, observed Baileys events, and registered modules.
- `create` — write a single-file (`code`) or multi-file (`files: { "helper.mjs": "..." }`) ESM module under `<EMMA_HOME>/whatsapp-modules/` and start it immediately when `enabled: true`.
- `update` — edit code, files, description, `enabled`, `bypassReadMode`, `timeoutMs`, or `maxConsecutiveErrors` and hot-reload without restarting EMMA.
- `write_file` / `read_file` / `delete_file` — manage supporting files inside a module folder.
- `start` / `stop` / `reload` / `enable` / `disable` / `delete` — lifecycle control.
- `test` — dry-run against a synthetic `{ eventName, payload, message, event, raw }` using a recording mock `ctx.sock` (set `liveSocket: true` only when intentionally testing against live WhatsApp).
- `logs` — read recent structured module logs and errors.

## Minimal Module Pattern
```js
export async function setup(ctx) {
  ctx.on('messages.upsert', async (evt, c) => {
    if (!evt.text || c.policy.isOwner(evt.actorJid)) return;
    if (/https?:\/\/chat\.whatsapp\.com\//i.test(evt.text)) {
      await c.sock.sendMessage(evt.chatId, { delete: evt.rawPayload?.key || { id: evt.messageId, remoteJid: evt.chatId, fromMe: false, participant: evt.actorJid } });
      return { bypassAgent: true };
    }
  }, { bypassReadMode: true, dedupe: true });
}
```

## Subscribing to Any Baileys Event (Including Unknown/Future Events)
- Exact: `ctx.on('group-participants.update', handler)`
- Prefix wildcard: `ctx.on('messages.*', handler)`
- Raw verbatim Baileys payload: `ctx.on('any.event.name', handler, { raw: true })`
- Wildcard: `ctx.on('*', handler)` (note: `creds.update` is always withheld for safety).

## Essential `ctx` Capabilities
- `ctx.sock`: live authenticated Baileys socket Proxy (reconnect-safe; pairing/auth lifecycle and direct mutation are blocked).
- `ctx.baileys`: `{ isConnected, state, getOwnJid, getOwnNumber, normalizeJid, getCachedGroupMetadata, getStoredMessageContent, executeOperation, discover, socketInfo, availableEvents }`.
- `ctx.kv`: persistent SQLite key-value store (`get`, `set`, `delete`, `all`) scoped to this module.
- `ctx.emit(name, payload)` & `ctx.export(name, fn)` / `ctx.modules.call(id, name, ...args)`: cooperate across multiple modules (loop depth capped at 8).
- `ctx.setTimeout` / `ctx.setInterval` / `ctx.clearTimer`: automatically cleaned up on stop/hot-reload.
- `ctx.sendText(jid, text, opts)` / `ctx.reply(evt, text, opts)`: guarded + **automatically wrapped** in the enforced WhatsApp-native style box (text-only `ctx.sock.sendMessage(jid, { text })` is auto-boxed as well, while non-text media/delete/react calls pass through untouched). Pass `rawText: true` only when intentionally opting out.
- `ctx.format`: `{ success, error, warning, info, box, ensure, isFormatted }` — renders the unified mobile-safe style box (`╭─`, `┃`, `╰─`, auto-wrapped for phone widths with compact footer, idempotent so it is never double-boxed). Never hand-roll closed ASCII/Unicode boxes (`┌───┐`, `+---+`).
- `ctx.policy`: `{ isOwner, evaluateInbound, checkDestination, getChatAccess, getOwnerNumbers }`.

## Enforced Style Box Output Example
```js
await ctx.reply(evt, ctx.format.warning('Group invite link blocked.', {
  action: 'delete',
  sender: evt.actorNumber || 'unknown'
}));
// Renders:
// ╭─ ⚠️ *WARNING*
// ┃ Group invite link blocked.
// ┃
// ┃ action: delete
// ┃ sender: 15552223333
// ╰─ _Anti Link_
```

## Best Practices
1. Prefer `test` with a synthetic event before leaving a new module active.
2. Always use `ctx.setTimeout` / `ctx.setInterval` instead of global timers so hot-reloads never leak.
3. Always use `ctx.format.success/error/warning/info(message, extra, options)` for module messages — never hand-roll closed terminal boxes. Plain text sent via `ctx.sendText`, `ctx.reply`, or text-only `ctx.sock.sendMessage` is auto-boxed automatically.
4. Return `{ bypassAgent: true }` only when the module completely handled the event and the chat should skip the LLM loop.
5. Set `bypassReadMode: true` on moderation/safety modules that must observe untagged group messages under `tagged_only` or `random` read modes.
6. Check `manage_whatsapp_modules(action="logs", id="...")` if a module auto-stops after repeated errors, patch the root cause with `update`, and `reload`.
7. Never call pairing/auth methods (`logout`, `end`, `connect`, `reconnect`, `requestPairingCode`, `fetchQRCode`) or try to mutate `sock.ws` / `sock.ev` / auth files.
