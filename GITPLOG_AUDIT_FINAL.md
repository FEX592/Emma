Gitplog@1.1.1 Capability Audit — Final Corrected Report (LIVE VERIFIED)
Package: gitplog@1.1.1 at node_modules/gitplog/ in EMMA
Repository: https://github.com/gitplog/GO
Verified against: Installed source code + live socket instantiation with mocks
No files modified.

================================================================================
1. SOCKET COMPOSITION — RECONCILED (CORRECT CHAIN)
================================================================================

Actual lib/Socket/index.js (lines 1-54):
import { makeCommunitiesSocket } from './communities.js';
import { makeInteropSocket } from './interop.js';
import { makePrivacySocket } from './privacy.js';
import { makeRegistrationSocket } from './registration.js';
import { makeManagedAccountSocket } from './managed-account.js';
import { makeGraphQLSocket } from './graphql.js';
import { checkStatusWA } from './ban-checker.js';

const makeWASocket = (config) => {
    const baseSock = makeCommunitiesSocket(newConfig);
    const interopSock = makeInteropSocket(baseSock);
    const privacySock = makePrivacySocket(interopSock);
    const registrationSock = makeRegistrationSocket(privacySock);
    const managedSock = makeManagedAccountSocket(registrationSock);
    const sock = makeGraphQLSocket(managedSock);
    sock.checkStatusWA = checkStatusWA;
    return sock;
};

Correct wrapper chain (innermost -> outermost):
1. makeSocket (lib/Socket/socket.js) — base transport
2. makeChatsSocket (lib/Socket/chats.js) — wraps makeSocket
3. makeGroupsSocket (lib/Socket/groups.js) — wraps makeChatsSocket
4. makeAIGroupsSocket (lib/Socket/aigroups.js) — wraps makeGroupsSocket
5. makeNewsletterSocket (lib/Socket/newsletter.js) — wraps makeAIGroupsSocket
6. makeUsernameSocket (lib/Socket/username.js) — wraps makeNewsletterSocket
7. makeMessagesSocket (lib/Socket/messages-send.js) — wraps makeUsernameSocket (SEND core)
8. makeMessagesRecvSocket (lib/Socket/messages-recv.js) — wraps makeMessagesSocket (INBOUND core)
9. makeBusinessSocket (lib/Socket/business.js) — wraps makeMessagesRecvSocket
10. makeCommunitiesSocket (lib/Socket/communities.js) — wraps makeBusinessSocket
11. makeInteropSocket (lib/Socket/interop.js) — wraps makeCommunitiesSocket
12. makePrivacySocket (lib/Socket/privacy.js) — wraps makeInteropSocket
13. makeRegistrationSocket (lib/Socket/registration.js) — wraps makePrivacySocket
14. makeManagedAccountSocket (lib/Socket/managed-account.js) — wraps makeRegistrationSocket
15. makeGraphQLSocket (lib/Socket/graphql.js) — wraps makeManagedAccountSocket
16. checkStatusWA attached as sock.checkStatusWA

Discrepancy vs initial report: The initial chain was WRONG. makeMessagesSocket wraps makeUsernameSocket (not makeMessagesRecvSocket); they are separate branches. makeCommunitiesSocket is innermost (layer 2), not outermost. makeBusinessSocket inherits communities methods through the chain below it.

LIVE INSTANTIATION RESULT: Socket instantiated successfully with mock authState.
- 730 public function methods confirmed exposed
- 32 non-function properties confirmed (authState, ev, signalRepository, ws, user, type, logger, mutexes, caches, etc.)

================================================================================
2. COMPLETE INBOUND CAPABILITY CATALOGUE
================================================================================

Events emitted by the library (verified via ev.emit in source):
connection.update, creds.update, chats.upsert, chats.update, chats.delete, chats.lock,
contacts.upsert, contacts.update, messages.upsert, messages.update, messages.delete,
messages.reaction, messages.media-update, message-receipt.update, message-capping.update,
presence.update, poll.vote, call, blocklist.update, labels.edit, labels.association,
groups.upsert, groups.update, group-participants.update, group.join-request,
group.member-tag.update, lid-mapping.update, newsletter.live-update,
newsletter-participants.update, newsletter.reaction, newsletter.view, newsletter.status,
newsletter-settings.update, messaging-history.set, messaging-history.status,
settings.update, fake-chat, event

Events consumed internally (WS listeners): CB:notification, CB:status, CB:ack,class:message,
CB:ib,,dirty, CB:notification,w:gp2, CB:ib,,edge_routing, CB:ib,,offline_preview,
CB:ib,,offline, CB:failure, ev.on('call'), ev.on('connection.update')

Events in EMMA list but NOT library emissions: blocklist.set (library only emits blocklist.update)

================================================================================
3. COMPLETE OUTBOUND CAPABILITY CATALOGUE
================================================================================

All 730 methods are publicly exposed. Key categories:

Messaging (core): sendMessage, relayMessage, sendReceipt, sendReceipts, readMessages,
sendMessageModify, sendMessageModifyV2 (alias), sendBulkReactions, sendAsMimic, sendFile,
sendInstantImage, sendInstantVideo, sendPhotoLive (aliases), sendScheduledCall,
sendNewsletterFollowerInvite, sendSplitPayment, updateSplitPayment, sendRequestPaymentPayload,
sendGroupMention, sendMention, sendMentionEveryone, sendVpcRequest, sendPaymentDetails,
sendGroupRootKeyRequest, sendProgress, updateRestrictedChat, sendLatex, sendLatexImage,
sendMetaAI, aiPrompt, scheduleMessage, sendStatusMention, sendStatusMentions (duplicate),
sendTable, sendUnifiedTable, sendList, sendCodeBlock, sendCarousel, replyButton

Rich messages (Gitplog extensions, lines 3586-4036): sendCopyButton, sendRichText,
sendRichTextCopy, sendMarkdownQuote, sendQuoteCopy, sendRichImage, sendRichLink,
sendSocialProfile, sendInstagramProfile (duplicate def), sendFacebookProfile, sendTikTokProfile,
sendYouTubeProfile, sendXProfile, sendUnifiedResponse, sendRichMap, sendRichQuiz,
sendBotPromptSuggestions, sendBotSources, sendRichDynamicMedia, sendBotPttTranscript, richMenu,
sendA2UICommandMenu, sendA2UIMessage, sendMetaA2UI, sendAIRichCommandMenu, sendSocialEntity,
sendBotDiagnostics, sendBotCommand, sendBotPlanning, sendBotToolResult, sendBotPlan
All delegate to relayRichMessage -> relayMessage.

Status/newsletter publishing: sendStatus, sendStatusTemplate, sendNewsletterStatus
Media: sendAlbumMessage, sendVideoGridMessage, sendGroupStatus, sendHtmlMessage,
sendRichHtmlMessage, sendRichMediaMessage
Interactive: sendRichButtonGrid, HoldOn (alias), sendWhatsAppFlow, sendWhatsAppFeedbackFlow,
sendBookingConfirmation, sendRequestContactInfo, sendInteractiveContactCard, sendLocationButtonCard,
sendMenuButtonCard, sendStickerAnnotation, sendRichWebview, sendInteractiveTable
View-once: autoVV, antiVV, isViewOnce, getViewOnceInfo

Groups: groupCreate, groupLeave, groupUpdateSubject, groupUpdateDescription, groupInviteCode,
groupAcceptInvite, groupRevokeInvite, groupRevokeInviteV4, groupAcceptInviteV4,
groupRequestParticipantsList, groupRequestParticipantsUpdate, groupParticipantsUpdate,
groupAcknowledge, groupGetLinkedParticipants, groupJoinLinked, getGroupProfilePictures,
groupCreateSubGroupSuggestion, groupSubGroupSuggestionsAction, groupFetchAllParticipating,
reportContact, reportGroup, deleteGroupStatus, groupQuery, groupMetadata

Communities: communityCreate, communityCreateGroup, communityLeave, communityUpdateSubject,
communityUpdateDescription, communityLinkGroup, communityUnlinkGroup, communityFetchLinkedGroups,
communityInviteCode, communityRevokeInvite, communityAcceptInvite, communityRevokeInviteV4,
communityAcceptInviteV4, communityGetInviteInfo, communityToggleEphemeral, communitySettingUpdate,
communityMemberAddMode, communityJoinApprovalMode, communityFetchAllParticipating,
communityRequestParticipantsList, communityRequestParticipantsUpdate, communityParticipantsUpdate

Newsletters: newsletterCreate, newsletterUpdate, newsletterUpdateName, newsletterUpdateDescription,
newsletterUpdatePicture, newsletterRemovePicture, newsletterFollow, newsletterUnfollow,
newsletterMute, newsletterUnmute, newsletterSubscribers, newsletterSubscribed, newsletterMetadata,
newsletterGetInviteInfo, newsletterFetchMessages, subscribeNewsletterUpdates, newsletterReactMessage,
newsletterAdminCount, newsletterAdminCapabilities, newsletterCanPostStatus, newsletterChangeOwner,
newsletterDemote, newsletterDelete, executeWMexQuery

Account/Privacy: 8 privacy setting updates + getStatusPrivacy/setStatusPrivacy, MEX privacy methods
(getPrivacySettings, setPrivacySetting, updatePrivacyContactList, getPrivacyContactList,
updateTextStatus, getTextStatusList, updateUserStatus, fetchUserPictureInfo, setProfilePictureMex,
accountLogin, accountLogout, addMultiAccountLink, addTrustedDevice, getTrustedDevices,
untrustTrustedDevice, deleteTrustedDevice, revokeMultiAccount, fetchMobileConfig, notifyPushName,
contactIntegrityQuery, bizIntegrityQuery, linkedProfilesSet/Remove/Update, migrateBlocklistLid, qrCodeScan),
Username methods (checkUsername, setUsername, deleteUsername, getMyUsername, setUsernamePin,
findUserByUsername, fetchContactUsernames, getUsernameRecommendations),
Registration methods (password/passkey/contacts/age/etc.), Managed account methods

Business: getCatalog, getCollections, getOrderDetails, productCreate, productUpdate, productDelete,
updateBusinessProfile (also updateBussinesProfile), updateCoverPhoto, removeCoverPhoto

GraphQL: ~120+ www()-based methods (AI imagine, Meta AI memory, bot creation, events, payments,
UPI, Pix, WAMO newsletters, business catalog, etc.) — all delegate to executeWWWGraphQL

Interop: fetchIntegrators, acceptInteropTOS, optInIntegrators, optOutIntegrators,
resolveInteropUser/Users, getReachabilitySettings, setReachabilitySettings, blockInteropUser,
unblockInteropUser, reportInteropSpam, trustInteropContact, initInterop, resetInteropSession,
createInteropGroup, leaveInteropGroup, addParticipantsToInteropGroup, queryInteropGroupInfo,
queryInteropPrivacySetting(s), updateInteropPrivacySetting(s), getInteropGroupAddPrivacy

Socket base: query, sendNode, sendRawMessage, waitForMessage, waitForSocketOpen, logout, end,
registerSocketEndHandler, uploadPreKeys, uploadPreKeysToServerIfRequired, digestKeyBundle,
rotateSignedPreKey, requestPairingCode, updateServerTimeOffset, sendUnifiedSession,
executeUSyncQuery, onWhatsApp, fetchAccountReachoutTimelock, fetchNewChatMessageCap,
sendWAMBuffer, checkStatusWA

Chats base: ~50 methods (presence, profile, blocklist, contacts, labels, quick replies, star,
favorites, business profile, app state, push config, bot ops, chatModify, etc.)

Status actions: onStatusMessage, onGroupStatusMessage, likeStatus, viewStatus, commentStatus,
downloadStatus, likeGroupStatus, viewGroupStatus, deleteGroupStatus

Call/VoIP: ActiveCall, CallState, VoipClient, CodyV2VoipClient, createCodyV2VoipClient,
ensureVoipResources, inspectVoipResources, fetchVoipResourcesFromBrowser, etc.

Builders: Button, Carousel, AIRich, A2UI/sendA2UIWidget, MetaA2UI, CFC/CFCBuilder

================================================================================
4. PUBLIC SOCKET METHOD INVENTORY (LIVE CONFIRMED)
================================================================================

730 function methods + 32 properties.
Confirmed method names include: C2582, HoldOn, acceptCall, acceptInteropTOS, accountLogin,
aiGroupCreate, aiPrompt, antiVV, assertSessions, autoVV, bizIntegrityQuery, blockBot,
botProactiveMessageControlStatus, brAuthorizePayment, brandIdsGetPhoneNumbers,
businessInteractionPills, cancelGroupCall, canonicalEntQueryFeature, captureAndResendUnifiedResponse,
chatModify, checkDeviceRegistration, checkPassword, checkStatusWA, checkUsername,
cleanDirtyBits, commentStatus, communityCreate, communityCreateGroup, communityFetchAllParticipating,
communityInviteCode, communityLeave, communityMetadata, communityParticipantsUpdate,
communityQuery, communityRevokeInvite, communitySettingUpdate, communityToggleEphemeral,
completePixTransaction, confirmDeviceLogout, contactIntegrityQuery, contactsBackup,
contactsUpload, createCallLink, createDogfoodingTask, createEvent, createGroupSuspensionAppeal,
createInteropGroup, createMemuProfile, createParticipantNodes, ctwaAdsContextBiz,
deleteBroadcastList, deleteEvent, deleteGenAiTasks, deleteGroupStatus, deleteImagineMeOnboarding,
deletePassword, deleteTrustedDevice, deleteUserBillAccount, digestKeyBundle,
digitalContentIapPurchaseQuote, downloadStatus, dropInImagineGenerate, editGenAiTask, end,
enrollAndGetIncentiveReferralId, escpsMigration, executeFacebookGraphQL, executeUSyncQuery,
executeWMexQuery, executeWWWGraphQL, executeWamoGraphQL, externalCtxAuthoriseWAChat,
facebookAccountName, fbMemuPermissionQuery, fbUsernameRecommendations, fetchABProps,
fetchAccountReachoutTimelock, fetchBlocklist, fetchBotPkiCrl, fetchBroadcastListQuota,
fetchContactUsernames, fetchDisappearingDuration, fetchIntegrators, fetchMediaConn,
fetchMessageHistory, fetchMetaAiModes, fetchMobileConfig, fetchNewChatMessageCap,
fetchPrivacySettings, fetchQRCode, fetchStatus, fetchUserNoticesById, fetchUserPictureInfo,
findUserByUsername, findUserId, genAiEditAnimate, genAiEditBackdropSuggestions,
genAiEditImageBackdrop, genAiEditSuggestions, genAiEditUploadAuthenticImage,
genAiImagineBulkFor3pIntents, genAiImagineBulkSendMediaToChat, genAiImagineCanvasApi,
genAiImagineDownloadMedia, genAiImagineEdit, genAiImagineGenerate, genAiImagineGenerateFlash,
genAiImagineGenerateFromImage, genAiImagineGenerateStreaming, genAiImagineHasMemuProfile,
genAiImagineInspirationCanvasApi, genAiImaginePromptSummarization, genAiImagineRegenerate,
genAiImagineRestyleSections, genAiImagineSendMediaToChat, genAiImagineSuggestions,
genAiImagineUpdateMemuProfilePermission, genAiMeMenuUpdateVoice, genAiSocialEntityDetails,
genAiVerifyMemuPhotos, genCreatePaymentKey, genDeletePaymentKey, genShareRemittanceIntent,
genUpdatePaymentKey, generateLinkingBundle, generateMessageTag, getAgeExperience, getAiPredictedAge,
getAutoConfChallenge, getBillComplaintUrl, getBillReceipt, getBillerPlans, getBotListV2,
getBotProfile, getBusinessProfile, getBusinessProfileWebsiteShimUrl, getCacheableUnlinkedBundle,
getCatalog, getChatBlockingStatus, getCollections, getCompliance, getCustomUrls, getDcpProducts,
getDsbInfo, getDynamicRegistrationUpsells, getEligibility, getEvent, getEventLinkPreview,
getGroupProfilePictures, getImagineMeOnboarded, getInteropGroupAddPrivacy, getMediaHost,
getMemuStickerById, getMerchantPixInfo, getMyUsername, getOptOutList, getOrCreateEventInviteLink,
getOrderDetails, getPaymentKey, getPixBankList, getPrivacyContactList, getPrivacySettings,
getPushConfig, getReachabilitySettings, getRegistrationUpsells, getRemittanceTransactionDetails,
getSignupMetadata, getStatusPrivacy, getSubscribedTasksForThread, getSubscriptionsAndFeatureFlags,
getTextStatusList, getTrustedDevices, getUSyncDevices, getUnkuAgeInfo, getUnlinkedBundle,
getUpiAccounts, getUpiLiteDetails, getUpiPurposeLimitingKey, getUpiToken, getUserDisclosures,
getUsernameRecommendations, getViewOnceInfo, getWaMeLink, getWaOldResponse, grepCode,
groupAcceptInvite, groupAcceptInviteV4, groupAcknowledge, groupCall, groupCreate,
groupCreateSubGroupSuggestion, groupFetchAllParticipating, groupGetInviteInfo,
groupGetLinkedParticipants, groupInviteCode, groupJoinApprovalMode, groupJoinLinked, groupLeave,
groupMemberAddMode, groupMetadata, groupParticipantsUpdate, groupQuery, groupRequestParticipantsList,
groupRequestParticipantsUpdate, groupRevokeInvite, groupRevokeInviteV4, groupSettingUpdate,
groupSubGroupSuggestionsAction, groupToggleEphemeral, groupUpdateDescription, groupUpdateSubject,
hasBusinessIntent, hasPassword, hatchChannelLink, hatchChannelMetadata, imagineCanvasContent,
imagineEdit, imagineEditVideo, imagineEditVideoStyles, imagineExpand, imagineGenerateAnimate,
imagineIntents, imagineMeDeleteOnboarding, imagineMeIsOnboarded, imagineMeOnboarding,
imagineMeOnboardingWithValidation, imagineReport, keyClear, regPasskeyDisable, regPasskeyEnable,
regPasskeyFinish, regPasskeyStart, regPasskeyUpdateEncryptionStatus, registerAllAccounts,
registerInit, registerSocketEndHandler, registrationDynamicUpsellShown, registrationUpsellShown,
rejectCall, relayMessage, reminderCreate, reminderDelete, removeAccountReachoutTimelock,
removeChatLabel, removeCompanionDevice, removeContact, removeCoverPhoto, removeEventInvitations,
removeFromFavorites, removeMessageLabel, removeProfilePicture, removeQuickReply,
removeSelfEventInvitation, replyButton, reportAndBlockUser, reportContact, reportGroup,
reportInteropSpam, reportMessage, reportSpam, reportUser, requestPairingCode, requestPeerLogsUpload,
requestPlaceholderResend, requestRecentConversationsOnDemand, resetDirectChatWallpaper,
resetGroupWallpaper, resetInteropSession, resolveInteropUser, resolveInteropUsers, resyncAppState,
revokeMultiAccount, richMenu, rotateEventInviteLink, rotateSignedPreKey, saveAvatarPose,
saveRemittancePaymentMessageId, saveSenderPaymentMessagePreference, scheduleMessage,
selectedOrDefaultPose, selfContactsQuery, sendA2UICommandMenu, sendA2UIMessage, sendAIRichCommandMenu,
sendAlbumMessage, sendAsMimic, sendBookingConfirmation, sendBotCommand, sendBotDiagnostics,
sendBotPlan, sendBotPlanning, sendBotPromptSuggestions, sendBotPttTranscript, sendBotSources,
sendBotToolResult, sendBulkReactions, sendBusinessActionPills, sendCarousel, sendCodeBlock,
sendCopyButton, sendFacebookProfile, sendFile, sendGitplog, sendGitplogResponse, sendGroupHistory,
sendGroupMention, sendGroupRootKeyRequest, sendGroupStatus, sendHtmlMessage, sendInstagramProfile,
sendInstantImage, sendInstantVideo, sendInteractiveContactCard, sendInteractiveTable, sendKeyIndexList,
sendLatex, sendLatexImage, sendLink, sendLinkPreview, sendLinkV2, sendList, sendLocationButtonCard,
sendMarkdownQuote, sendMention, sendMentionEveryone, sendMenuButtonCard, sendMessage,
sendMessageAck, sendMessageModify, sendMessageModifyV2, sendMetaA2UI, sendMetaAI, sendMiniApp,
sendNewRichMedia, sendNewsletterFollowerInvite, sendNewsletterStatus, sendNode, sendPaymentDetails,
sendPeerDataOperationMessage, sendPhotoLive, sendPresenceUpdate, sendProgress, sendQuoteCopy,
sendRawMessage, sendReceipt, sendReceipts, sendReels, sendRequestContactInfo,
sendRequestPaymentPayload, sendRetryRequest, sendRichAIResponse, sendRichButtonGrid,
sendRichDynamicMedia, sendRichGeneration, sendRichHtmlMessage, sendRichImage, sendRichLabelMessage,
sendRichLink, sendRichMap, sendRichMedia, sendRichMediaMessage, sendRichQuiz, sendRichSources,
sendRichText, sendRichTextCopy, sendRichWebview, sendScheduledCall, sendSlotMachine, sendSocialEntity,
sendSocialProfile, sendSplitPayment, sendStatus, sendStatusMention, sendStatusMentions,
sendStatusTemplate, sendStickerAnnotation, sendTable, sendTikTokProfile, sendUnifiedResponse,
sendUnifiedSession, sendUnifiedTable, sendUnifiedThemedMessage, sendVideoGridMessage, sendVpcRequest,
sendWAMBuffer, sendWebsitePreview, sendWhatsAppFeedbackFlow, sendWhatsAppFlow, sendXProfile,
sendYouTubeProfile, setAccessToken, setAgeExperience, setCompliance, setContactBirthday,
setDirectChatColorScheme, setDirectChatWallpaper, setGroupColorScheme, setGroupWallpaper,
setPassword, setPrivacySetting, setProfilePictureMex, setPushConfig, setReachabilitySettings,
setStatusPrivacy, setUsername, setUsernamePin, setWamoAuth, setWamoUserIdVersion, signPrivateCredential,
simpleEcho, star, startChatContextIntegrityQuery, storePrivacyTokens, submitAge, submitBugReport,
subscribeNewsletterUpdates, suggestedContactsV2, supportContactForm, teeChatParticipationToken,
terminateCall, toggleCallLinkWaitingRoom, toggleGroupHistory, tosSetResult, trustInteropContact,
unblockBot, unblockInteropUser, unifiedConversationStarters, untrustTrustedDevice, updateBioPrivacy,
updateBlockStatus, updateBusinessProfile, updateBussinesProfile, updateCallPrivacy,
updateChatBlockingStatus, updateCoverPhoto, updateDefaultDisappearingMode,
updateDisableLinkPreviewsPrivacy, updateEvent, updateEventRsvp, updateGroupsAddPrivacy,
updateInteropPrivacySetting, updateInteropPrivacySettingWithContactList, updateKeyIndexList,
updateLastSeenPrivacy, updateMediaMessage, updateMemberLabel, updateMemuSelfie, updateMessagesPrivacy,
updateOnlinePrivacy, updatePrivacyContactList, updateProfileName, updateProfilePicture,
updateProfilePicturePrivacy, updateProfileStatus, updateReadReceiptsPrivacy, updateRestrictedChat,
updateRichGeneration, updateServerTimeOffset, updateSplitPayment, updateStatusPrivacy,
updateTextStatus, updateUserStatus, upiAcceptMandate, upiCreateMandate, upiExecuteMandate,
upiPauseMandate, upiRejectMandate, upiResumeMandate, upiRevokeMandate, upiSendOtp, upiVerifyOtp,
uploadGroupHistory, uploadPreKeys, uploadPreKeysToServerIfRequired, upsertMessage, userCountryCodeGet,
usyncQuery, validateVerifierConfidence, viewGroupStatus, viewStatus, waBinaryDemoQuery,
waGizmoPostMetadata, waQuickPromotionLog, waSupportMessageFeedback, waUploadToServer,
waWebBizCreateOrderJob, waWebBizGraphqlRefreshCart, waWebBizQueryOrderJob, waffleUserAgeCheck,
waitForConnectionUpdate, waitForMessage, waitForSocketOpen, wamoAfsSubscriptionInfo,
wamoBloksGetLayout, wamoCreateUser, wamoDeleteUser, wamoDyiJobCreate, wamoDyiJobDelete,
wamoDyiJobStatus, wamoHeartbeat, wamoHidePage, wamoHidePromo, wamoLinkUser, wamoPromoIdDelete,
wamoPromoIdQuery, wamoPromoIdSet, wamoReportPromo, wamoStartViewerSession, wamoSubCancelSubscription,
wamoSubOverrideStatus, wamoSubQueryStatus, wamoUnhidePage, wamoUnhidePageV2, wamoUserBasic,
wamoUserIdVersion, whatsappCatalogReportProduct, wwwCanonicalUserValid, wwwCreateAccessToken,
wwwCreateUser, wwwDeleteUser, wwwExchangeNonce, wwwGetCertificates, wwwGetNonce, wwwTradeNonces,
wwwTriggerRecovery, wwwValidateCanonicalUser

Properties: CLIENT_PERSIST_GQL_IDS, ENDPOINTS, FACEBOOK_GQL_IDS, INTEGRATOR_BIRDYCHAT,
INTEGRATOR_HAIKET, INTEROP_MEX_QUERY_IDS, MANAGED_ACCOUNT_MEX_IDS, PRIVACY_MEX_IDS,
REGISTRATION_MEX_IDS, USERNAME_CHECK_RESULT, USERNAME_QUERY_IDS, USERNAME_SOURCE, WAMO_GQL_IDS,
WWW_GQL_IDS, appStatePatchMutex, authState, devicesMutex, ev, logger, messageMutex,
messageRetryManager, newsletterServerIdCache, notificationMutex, placeholderResendCache,
receiptMutex, serverProps, signalRepository, type, user, userDevicesCache, wamBuffer, ws

================================================================================
5. INTERNAL-ONLY CAPABILITY INVENTORY
================================================================================
relayMessage (messages-send.js:661), createParticipantNodes (600), assertSessions (525),
extractGroupMetadata (groups.js:360), extractCommunityMetadata (communities.js:~440),
extractAIGroupMetadata (aigroups.js:184), handleMessage (messages-recv.js), handleReceipt,
handleNotification, handleNewsletterStatus, makeNoiseHandler (Utils/noise-handler.js),
makeEventBuffer (Utils/event-buffer.js), makeLibSignalRepository (Signal/libsignal.js),
executeWMexQuery (mex.js), buildReportNode (groups.js:36), buildGroupStatusRevokeMessage (groups.js),
generateWAMessage/FromContent (Utils/messages.js), prepareWAMessageMedia (Utils/messages-media.js),
waUploadToServer (Utils/index.js), decryptMediaNode (Utils/index.js), downloadMediaMessage (Utils/messages.js),
generateProfilePicture/HD (Utils/messages-media.js), sendStickerAnnotationBatch (Utils/sticker-annotation.js),
makeMutex/makeKeyedMutex (Utils/make-mutex.js), MessageRetryManager (Utils/message-retry-manager.js)
NOTE: originalSend (messages-send.js:2998) is REFERENCED but UNDEFINED — runtime defect.

================================================================================
6. SUSPICIOUS ENTRIES RESOLVED
================================================================================
C2582: messages-send.js:4757 — socket.C2582 = (jid, target) => C2582(socket, jid, target). Implemented but undocumented.
sendMessageModifyV2: line 2308 — exact alias of sendMessageModify.
sendStatusMentions: line 1817 — identical body to sendStatusMention (line 1808). Duplicate.
sendInstagramProfile: defined twice (line 3708 delegates to sendSocialProfile; line 3951 own impl). Second overrides first.
newsletter events: newsletter.reaction (379), newsletter.view (388), newsletter.status (776),
newsletter.live-update (321), newsletter-participants.update (331/399), newsletter-settings.update (412) — all VERIFIED emitted.
Rich-message methods: all sendRich*/sendBot*/sendSocialProfile/sendWhatsAppFlow at lines 3586-4036 are implemented, delegating to relayRichMessage -> relayMessage.

================================================================================
7. UNSUPPORTED AND PARTIALLY IMPLEMENTED FEATURES
================================================================================
Unsupported:
- Newsletter poll voting (EMMA guard throws WHATSAPP_OPERATION_UNSUPPORTED)
- Interop inbound messages (interop.js initInterop warns "NOT YET SUPPORTED")
- Mobile API (socket.js throws "Mobile API is not supported anymore")
- sendMessage gitplog retry path: originalSend undefined — ReferenceError at runtime

Partially implemented:
- checkStatusWA: heuristic HTTP query to v.whatsapp.net; not a ban guarantee
- Albums: sendAlbumMessage implemented; no dedicated album receive event
- View-once: autoVV/antiVV implemented but media-key dependent
- Chat color/wallpaper: proto types exist; EMMA guard throws WHATSAPP_OPERATION_UNSUPPORTED
- Scheduled messages: scheduleMessage implemented for direct chats/groups only
- Message capping/reachout timelock: readable via MEX; no control

Protocol-defined only: AIRichResponse*, BotCapabilityMetadata, ACP2Setting, ADVDeviceIdentity,
DeviceCapabilities types in WAProto but no public socket methods.

================================================================================
8. SOURCE PATHS AND LINE NUMBERS
================================================================================
lib/index.js — entry point
lib/Socket/index.js — composition (line 49: checkStatusWA attach)
lib/Socket/socket.js — base transport (1049 lines)
lib/Socket/chats.js — chats base (1853+ lines)
lib/Socket/groups.js — groups (570 lines)
lib/Socket/aigroups.js — AI groups (184+ lines)
lib/Socket/newsletter.js — newsletters (~430 lines)
lib/Socket/username.js — username (235+ lines)
lib/Socket/messages-send.js — outbound (4773 lines)
lib/Socket/messages-recv.js — inbound (2215 lines)
lib/Socket/business.js — business/catalog (~411 lines)
lib/Socket/communities.js — communities (~440 lines)
lib/Socket/interop.js — interop (~560 lines)
lib/Socket/privacy.js — privacy MEX (431+ lines)
lib/Socket/registration.js — registration MEX (~420 lines)
lib/Socket/managed-account.js — managed account (~193 lines)
lib/Socket/graphql.js — GraphQL (~830+ lines)
lib/Socket/status-actions.js — status actions (~498 lines)
lib/Socket/mex.js — MEX wrapper
lib/Socket/ban-checker.js — checkStatusWA (line 152)
lib/Defaults/index.js — defaults/media maps/cache TTLS
lib/WAProto/WAProto.proto — 656 protobuf messages
lib/WAProto/index.js — generated bindings (11MB)
lib/index.d.ts — main TS declarations (97KB)
lib/Builders/*.js — Button, Carousel, AIRich, A2UI, MetaA2UI, CFC
lib/Utils/*.js — message builders, crypto, media, rich messages

Final verification: All facts drawn from direct reading of installed source + live socket instantiation.
The originalSend ReferenceError and composition discrepancies are genuine defects. No files modified.
