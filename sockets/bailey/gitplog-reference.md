# Gitplog Reference Library — `gitplog@1.1.1`

**Purpose.** Progressive knowledge resource for EMMA's existing gitplog/Baileys integration.
**Status.** Resource, not rulebook. EMMA decides when and how to use it.
**Authoritative source.** The installed package source at `node_modules/gitplog/` remains the implementation truth. A method missing here does NOT mean it does not exist — investigate `node_modules/gitplog/lib/` directly.

## 1. Package identity

| Field | Value |
|---|---|
| Name | `gitplog` |
| Installed version | `1.1.1` |
| Repository | `https://github.com/gitplog/GO` |
| Installed at | `node_modules/gitplog/` |
| Entry point | `lib/index.js` (exports `makeWASocket` default + `WAProto`, `Utils`, `Types`, `Store`, `WABinary`, `WAM`, `WAUSync`, `Builders`) |
| Type declarations | `lib/index.d.ts` |
| Protobuf definitions | `WAProto/WAProto.proto` (656 messages) |
| Generated proto bindings | `WAProto/index.js` (~11 MB) + `WAProto/index.d.ts` (~42 KB) |

**Note:** Existing `sockets/bailey/*` docs reference `gitplog@1.1.0`. The installed package is `gitplog@1.1.1`. This reference is based on the installed `1.1.1` source.

## 2. Socket composition chain (innermost → outermost)

`lib/Socket/index.js` assembles the final socket. Each wrapper spreads the previous socket (`...sock`) and adds its own methods.

| Layer | Function | File | Wraps | Primary additions |
|---|---|---|---|---|
| 1 | `makeSocket` | `lib/Socket/socket.js` | — | Base transport: `ws`, `ev`, `authState`, `signalRepository`, `query`, `sendNode`, `sendRawMessage`, `waitForMessage`, `waitForSocketOpen`, `logout`, `end`, `registerSocketEndHandler`, `uploadPreKeys`, `rotateSignedPreKey`, `requestPairingCode`, `executeUSyncQuery`, `onWhatsApp`, `fetchAccountReachoutTimelock`, `fetchNewChatMessageCap`, `sendWAMBuffer`, `checkStatusWA` |
| 2 | `makeChatsSocket` | `lib/Socket/chats.js` | `makeSocket` | Presence, profile, blocklist, privacy settings, contacts, labels, quick replies, star, favorites, business profile, app state, push config, bot ops, `sendPresenceUpdate`, `presenceSubscribe` |
| 3 | `makeGroupsSocket` | `lib/Socket/groups.js` | `makeChatsSocket` | `groupCreate`, `groupLeave`, `groupUpdateSubject`, `groupParticipantsUpdate`, `groupMetadata`, `groupToggleEphemeral`, `groupInviteCode`, `groupAcceptInvite`, `groupRevokeInvite`, `groupGetLinkedParticipants`, `groupJoinLinked`, `getGroupProfilePictures`, `groupCreateSubGroupSuggestion`, `groupSubGroupSuggestionsAction`, `reportContact`, `reportGroup`, `deleteGroupStatus` |
| 4 | `makeAIGroupsSocket` | `lib/Socket/aigroups.js` | `makeGroupsSocket` | `aiGroupCreate`, `aiGroupLeave`, `aiGroupParticipantsUpdate`, `aiGroupUpdateSubject`, `aiGroupInviteCode`, `aiGroupRevokeInvite`, `aiGroupAcceptInvite`, `aiGroupAddBot`, `aiGroupSettingUpdate`, `aiGroupToggleEphemeral`, `aiGroupMetadata` + WS listener on `CB:notification,w:gp2` |
| 5 | `makeNewsletterSocket` | `lib/Socket/newsletter.js` | `makeAIGroupsSocket` | `newsletterCreate`, `newsletterUpdate`, `newsletterFollow`, `newsletterUnfollow`, `newsletterMute`, `newsletterUnmute`, `newsletterSubscribers`, `newsletterSubscribed`, `newsletterMetadata`, `newsletterGetInviteInfo`, `newsletterFetchMessages`, `subscribeNewsletterUpdates`, `newsletterReactMessage`, `newsletterAdminCount`, `newsletterAdminCapabilities`, `newsletterCanPostStatus`, `newsletterChangeOwner`, `newsletterDemote`, `newsletterDelete`, `newsletterUpdateName/Description/Picture/RemovePicture` |
| 6 | `makeUsernameSocket` | `lib/Socket/username.js` | `makeNewsletterSocket` | `checkUsername`, `checkUsernameMulti`, `setUsername`, `deleteUsername`, `getMyUsername`, `getUsernameRecommendations`, `setUsernamePin`, `findUserByUsername`, `fetchContactUsernames` |
| 7 | `makeMessagesSocket` | `lib/Socket/messages-send.js` | `makeUsernameSocket` | **Outbound messaging core:** `sendMessage`, `relayMessage`, `sendReceipt`, `readMessages`, `sendTable`, `sendList`, `sendCarousel`, `sendStatus`, `sendAlbumMessage`, all `sendRich*`/`sendBot*`/`sendSocialProfile`/`sendWhatsAppFlow` methods, `autoVV`, `antiVV`, `sendBulkReactions`, `sendAsMimic`, `scheduleMessage`, `sendMessageModify`, `sendStatusMention`, `sendStatusMentions`, etc. |
| 8 | `makeMessagesRecvSocket` | `lib/Socket/messages-recv.js` | `makeMessagesSocket` | **Inbound handling core:** `sendMessageAck`, `sendRetryRequest`, `rejectCall`, `acceptCall`, `terminateCall`, `offerCall`, `fetchMessageHistory`, `requestRecentConversationsOnDemand`, `requestPlaceholderResend`, `messageRetryManager` + WS listeners |
| 9 | `makeBusinessSocket` | `lib/Socket/business.js` | `makeMessagesRecvSocket` | `getCatalog`, `getCollections`, `getOrderDetails`, `productCreate`, `productUpdate`, `productDelete`, `updateBusinessProfile`, `updateCoverPhoto`, `removeCoverPhoto` |
| 10 | `makeCommunitiesSocket` | `lib/Socket/communities.js` | `makeBusinessSocket` | `communityCreate`, `communityCreateGroup`, `communityLeave`, `communityUpdateSubject`, `communityLinkGroup`, `communityUnlinkGroup`, `communityFetchLinkedGroups`, `communityInviteCode`, `communityRevokeInvite`, `communityAcceptInvite`, `communityGetInviteInfo`, `communityToggleEphemeral`, `communitySettingUpdate`, `communityMemberAddMode`, `communityJoinApprovalMode`, `communityFetchAllParticipating` |
| 11 | `makeInteropSocket` | `lib/Socket/interop.js` | `makeCommunitiesSocket` | `fetchIntegrators`, `acceptInteropTOS`, `optInIntegrators`, `createInteropGroup`, `leaveInteropGroup`, `addParticipantsToInteropGroup`, `queryInteropGroupInfo`, privacy settings, etc. |
| 12 | `makePrivacySocket` | `lib/Socket/privacy.js` | `makeInteropSocket` | MEX privacy methods: `getPrivacySettings`, `setPrivacySetting`, `updatePrivacyContactList`, `updateTextStatus`, `accountLogin`, `accountLogout`, `addTrustedDevice`, `linkedProfilesSet`, `migrateBlocklistLid`, `qrCodeScan`, etc. |
| 13 | `makeRegistrationSocket` | `lib/Socket/registration.js` | `makePrivacySocket` | Password/passkey/contacts/age/registration MEX methods (`hasPassword`, `setPassword`, `passkeyExists`, `regPasskeyStart`, `contactsUpload`, `submitAge`, etc.) |
| 14 | `makeManagedAccountSocket` | `lib/Socket/managed-account.js` | `makeRegistrationSocket` | Managed account linking, payments passkeys, UPI, IPLS methods |
| 15 | `makeGraphQLSocket` | `lib/Socket/graphql.js` | `makeManagedAccountSocket` | `executeWWWGraphQL`, `executeFacebookGraphQL`, `executeWamoGraphQL`, ~120+ `www()`-based methods (AI imagine, Meta AI memory, events, payments/UPI/Pix, business catalog, WAMO newsletters, etc.) |
| 16 | `checkStatusWA` | `lib/Socket/index.js` line 49 | `ban-checker.js` | Attached as `sock.checkStatusWA` |

**Corrected understanding:** `makeMessagesSocket` (layer 7, send core) wraps `makeUsernameSocket`, NOT `makeMessagesRecvSocket`. They are separate branches. `makeCommunitiesSocket` is innermost (layer 2), not outermost.

## 3. Events emitted by the library (verified via `ev.emit`)

`connection.update`, `creds.update`, `chats.upsert`, `chats.update`, `chats.delete`, `chats.lock`, `contacts.upsert`, `contacts.update`, `messages.upsert`, `messages.update`, `messages.delete`, `messages.reaction`, `messages.media-update`, `message-receipt.update`, `message-capping.update`, `presence.update`, `poll.vote`, `call`, `blocklist.update`, `labels.edit`, `labels.association`, `groups.upsert`, `groups.update`, `group-participants.update`, `group.join-request`, `group.member-tag.update`, `lid-mapping.update`, `newsletter.live-update`, `newsletter-participants.update`, `newsletter.reaction`, `newsletter.view`, `newsletter.status`, `newsletter-settings.update`, `messaging-history.set`, `messaging-history.status`, `settings.update`, `fake-chat`, `event`.

## 4. Internal-only capabilities (not exposed as public socket methods)

`relayMessage` (messages-send.js:661 — core encrypted dispatch), `createParticipantNodes` (600), `assertSessions` (525), `extractGroupMetadata` (groups.js:360), `extractCommunityMetadata` (communities.js), `extractAIGroupMetadata` (aigroups.js:184), `handleMessage`/`handleReceipt`/`handleNotification`/`handleNewsletterStatus` (messages-recv.js), `makeNoiseHandler` (Utils/noise-handler.js), `makeEventBuffer` (Utils/event-buffer.js), `makeLibSignalRepository` (Signal/libsignal.js), `executeWMexQuery` (mex.js), `buildReportNode` (groups.js:36), `generateWAMessage`/`FromContent` (Utils/messages.js), `prepareWAMessageMedia`/`downloadMediaMessage` (Utils/messages-media.js), `waUploadToServer`/`decryptMediaNode` (Utils/index.js), `sendStickerAnnotationBatch` (Utils/sticker-annotation.js), `makeMutex`/`makeKeyedMutex` (Utils/make-mutex.js), `MessageRetryManager` (Utils/message-retry-manager.js).

## 5. Key source paths and line numbers

- `lib/index.js` — package entry, exports `makeWASocket`, `checkStatusWA`
- `lib/Socket/index.js` — socket composition; line 49 attaches `checkStatusWA`
- `lib/Socket/socket.js` — base transport (1049 lines)
- `lib/Socket/chats.js` — chats base (1853+ lines)
- `lib/Socket/groups.js` — groups (570 lines)
- `lib/Socket/aigroups.js` — AI groups (184+ lines)
- `lib/Socket/newsletter.js` — newsletters (~430 lines)
- `lib/Socket/username.js` — username (235+ lines)
- `lib/Socket/messages-send.js` — outbound messaging (4773 lines)
- `lib/Socket/messages-recv.js` — inbound messaging (2215 lines)
- `lib/Socket/business.js` — business/catalog (~411 lines)
- `lib/Socket/communities.js` — communities (~440 lines)
- `lib/Socket/interop.js` — interop (~560 lines)
- `lib/Socket/privacy.js` — privacy MEX (431+ lines)
- `lib/Socket/registration.js` — registration MEX (~420 lines)
- `lib/Socket/managed-account.js` — managed account (~193 lines)
- `lib/Socket/graphql.js` — GraphQL (~830+ lines)
- `lib/Socket/status-actions.js` — status actions (~498 lines)
- `lib/Socket/mex.js` — MEX query wrapper
- `lib/Socket/ban-checker.js` — `checkStatusWA` (line 152)
- `lib/Defaults/index.js` — defaults, media maps, cache TTLS
- `lib/WAProto/WAProto.proto` — 656 protobuf messages
- `lib/WAProto/index.js` — generated protobuf bindings
- `lib/index.d.ts` — TypeScript declarations
- `lib/Builders/*.js` — Button, Carousel, AIRich, A2UI, MetaA2UI, CFC

## 6. Known defects and limitations

- **`originalSend` undefined:** `messages-send.js:2998` references `originalSend(jid, restContent, options)` in the `content.gitplog === true` path, but `originalSend` is never defined — this code path throws `ReferenceError` at runtime.
- **Mobile API unsupported:** `makeSocket` throws "Mobile API is not supported anymore."
- **Newsletter poll voting:** Not supported (server-side plaintext votes, not E2EE `pollUpdateMessage`).
- **Interop inbound:** `interop.js` `initInterop` warns receiving messages from BirdyChat/Haiket contacts is NOT YET SUPPORTED.
- **`checkStatusWA`:** Heuristic HTTP query to `v.whatsapp.net/v2/exist` — best-effort ban detection, NOT a guarantee against account restrictions.
- **Chat color/wallpaper:** Proto types exist; EMMA guard throws `WHATSAPP_OPERATION_UNSUPPORTED` for customization.
- **View-once:** `autoVV`/`antiVV` implemented but media-key dependent.
- **Albums:** `sendAlbumMessage` implemented (≥2 media items); no dedicated album receive event.

## 7. How to use this reference

1. **Check here first** when you want a quick method signature, event name, or source location.
2. **If a method is missing,** do not assume it does not exist. Investigate `node_modules/gitplog/lib/` directly: read source files, trace wrapper composition, inspect exports and TypeScript declarations.
3. **For runtime inspection,** use `operation: "discover"` via `whatsapp_operation` to enumerate live callable methods on the paired socket.
4. **When you discover undocumented functionality,** investigate its implementation, understand dependencies and limitations, distinguish verified behavior from assumptions, and consider adding findings here.
5. **Record version:** installed package is `gitplog@1.1.1` at `node_modules/gitplog/`. Revisit this reference when the package changes.

## 8. What this library is NOT

- Not a whitelist of allowed methods.
- Not a replacement for EMMA's existing raw socket access via `whatsapp_operation`.
- Not a new execution engine, permission system, socket wrapper, or middleware.
- Not proof that every possible API has been discovered.
- Not mandatory reading before any WhatsApp operation.

EMMA's existing architecture (`apps/gateway/baileys.mjs`, `outbound-guard.mjs`, `engine.mjs`) remains in control. This reference expands knowledge without taking control away.
