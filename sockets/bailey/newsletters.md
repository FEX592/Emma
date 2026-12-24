# Baileys Channels & Newsletters (`@newsletter`)

Verified against the installed `gitplog@1.1.0` socket in `apps/gateway/baileys.mjs`, `apps/agent/engine.mjs`, and `apps/server/lib/standalone-tools.mjs`.

## Channel Identifiers & Links
- Channel JIDs end with `@newsletter` (e.g., `120363000000000000@newsletter`).
- Channel invite URLs (`https://whatsapp.com/channel/<code>`) resolve cleanly via `resolve_jid` and `newsletter_action` (`inviteCode`, `code`, or `link`).

## Supported `newsletter_action` Actions
- **Read-only (`owner` & allowed read queries)**:
  - `subscribed` / `list`: `newsletterSubscribed()`
  - `info`: `newsletterMetadata('jid'|'invite', key)`
  - `fetch_messages` / `messages` / `history`: `newsletterFetchMessages(type, key, limit, after, before)` — automatically caches fetched posts including `key.server_id` so subsequent `react` / `interact_message` / `inspect_message` calls resolve cleanly.
  - `subscribers`: `newsletterSubscribers(jid)`
  - `admin_count`: `newsletterAdminCount(jid)`
  - `admin_capabilities` / `capabilities`: `newsletterAdminCapabilities(jid)`
  - `can_post_status`: `newsletterCanPostStatus(jid)`
  - `subscribe_updates` / `live_updates`: `subscribeNewsletterUpdates(jid)`
- **Mutating & Admin Actions (Owner-only policy enforced)**:
  - `create`: `newsletterCreate(name, description)`
  - `follow` / `unfollow` / `leave` / `mute` / `unmute`
  - `update` (supports `updates` object or `name`/`subject`/`description`), `update_picture`, `remove_picture`, `delete`
  - `change_owner` (`newOwnerJid` / `userJid`), `demote` (`userJid`)
  - `post` (text, media, album, link preview, poll), `send_poll` / `quiz`, `status` (`sendNewsletterStatus`)
  - `react` / `unreact` (routes to `newsletterReactMessage(jid, serverId, emoji)`; also invoked automatically by `react` and `interact_message` when `jid` ends with `@newsletter`)
  - `edit` / `delete_message` / `pin` / `unpin`

## Normalized Channel Events
Inbound socket events `newsletter.live-update`, `newsletter.reaction`, `newsletter-participants.update`, `newsletter-settings.update`, `newsletter.status`, and `newsletter.view` are normalized with `isChannel: true` and `chatId` set to the channel JID, and poll votes inside `newsletter.live-update` update live poll tallies.

