import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime, executeTool } from '../apps/agent/engine.mjs';
import { BaileysAdapter } from '../apps/gateway/baileys.mjs';
import {
  deleteQuickAction,
  findQuickActions,
  getQuickAction,
  inspectQuickActions,
  listQuickActions,
  parseBotLaunchCommand,
  parseQuickActionMarkdown,
  renderQuickActionMarkdown,
  resolveStepTemplates,
  runQuickAction,
  saveQuickAction,
  validateQuickActionDefinition
} from '../apps/agent/quick-actions.mjs';

const execFileAsync = promisify(execFile);

const baseSettings = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'http://127.0.0.1:1',
  requestTimeoutMs: 1000,
  maxRetries: 0
};

test('latest /getpp Quick Action replays fetched media with a fully interpolated fallback caption', async () => {
  const calls = [];
  const result = await runQuickAction({
    nameOrCommand: '/getpp',
    params: { number: '15551234567' },
    runtimeContext: { chatId: '15550001111@s.whatsapp.net' },
    executeStep: async (tool, args) => {
      calls.push({ tool, args });
      if (args.operation === 'profile_picture') return { ok: true, path: '/tmp/profile.jpg' };
      return { ok: true, messageId: 'sent-profile' };
    }
  });

  assert.equal(result.status, 'succeeded');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.path, '/tmp/profile.jpg');
  assert.equal(calls[1].args.jid, '15550001111@s.whatsapp.net');
  assert.equal(calls[1].args.caption, "Here's the profile pic for 15551234567 💅");
});

async function makeTempEnv(t) {
  const dir = await mkdtemp(join(tmpdir(), 'emma-qa-'));
  const store = await new Store(join(dir, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('Store indexes inbound media without leaking file paths or base64 into conversation_messages metadata', async t => {
  const { dir, store } = await makeTempEnv(t);
  const mediaDir = join(dir, 'media', 'inbound');
  await mkdir(mediaDir, { recursive: true });
  const imgPath = join(mediaDir, '2026-invoice-scan.png');
  const docPath = join(mediaDir, 'release-notes.txt');
  await writeFile(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  await writeFile(docPath, 'Build 91 release notes');

  const chatA = '15551110000@s.whatsapp.net';
  const chatB = '120363025246125486@g.us';

  const imgRec = store.recordInboundMedia({
    conversationId: chatA,
    messageId: 'MSG-IMG-1',
    senderId: 'whatsapp:15551110000',
    senderName: 'Sam',
    kind: 'image',
    fileName: '2026-invoice-scan.png',
    mimetype: 'image/png',
    bytes: 8,
    path: imgPath,
    caption: 'March invoice'
  });
  store.recordInboundMedia({
    conversationId: chatB,
    messageId: 'MSG-DOC-1',
    senderId: 'whatsapp:15552220000',
    senderName: 'Ada',
    kind: 'document',
    fileName: 'release-notes.txt',
    mimetype: 'text/plain',
    bytes: 21,
    path: docPath
  });

  store.addConversationMessage({
    conversationId: chatA,
    senderId: 'whatsapp:15551110000',
    senderName: 'Sam',
    role: 'user',
    content: 'Here is the invoice',
    messageId: 'MSG-IMG-1',
    attachments: [{ kind: 'image', path: imgPath, base64: 'AAAA', fileName: '2026-invoice-scan.png' }]
  });
  const storedMsg = store.getConversationMessageById(chatA, 'MSG-IMG-1');
  assert.equal(storedMsg.metadata.attachments[0].path, undefined);
  assert.equal(storedMsg.metadata.attachments[0].base64, undefined);

  const listA = store.listInboundMedia({ conversationId: chatA });
  assert.equal(listA.length, 1);
  assert.equal(listA[0].mediaId, imgRec.mediaId);
  assert.equal(listA[0].path, imgPath);

  const byMsg = store.findInboundMedia({ conversationId: chatA, messageId: 'MSG-IMG-1' });
  assert.equal(byMsg.fileName, '2026-invoice-scan.png');

  const byQuery = store.findInboundMedia({ allChats: true, kind: 'document', query: 'release' });
  assert.equal(byQuery.conversationId, chatB);
  assert.equal(byQuery.messageId, 'MSG-DOC-1');
});

test('BaileysAdapter auto-extracts quoted message media and supports list_media and pull_media', async t => {
  const home = await mkdtemp(join(tmpdir(), 'emma-baileys-media-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const received = [];
  const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const adapter = new BaileysAdapter({
    home,
    onMessage: m => received.push(m),
    antiBan: { delay: async () => {}, minTypingMs: 0, maxTypingMs: 0 },
    authStateLoader: async () => ({
      state: { creds: { registered: true, me: { id: '15550001111:1@s.whatsapp.net' } }, keys: {} },
      saveCreds: async () => {}
    }),
    socketFactory: () => ({
      ev: { on() {}, off() {} },
      user: { id: '15550001111:1@s.whatsapp.net' },
      sendPresenceUpdate: async () => {},
      sendMessage: async () => ({ key: { id: 'OUT-1' } }),
      end() {}
    }),
    mediaDownloader: async () => fakePng
  });
  await adapter.initialize();
  await adapter.connect();
  adapter.status = 'paired';

  // Trigger a reply quoting a message that carries an image
  const jid = '15559990000@s.whatsapp.net';
  await adapter.handleMessages({
    type: 'notify',
    messages: [{
      key: { remoteJid: jid, id: 'REPLY-WITH-QUOTE-1', fromMe: false },
      pushName: 'Owner',
      message: {
        extendedTextMessage: {
          text: 'Pull that photo I quoted',
          contextInfo: {
            stanzaId: 'QUOTED-IMG-99',
            quotedMessage: {
              imageMessage: {
                mimetype: 'image/png',
                caption: 'Diagram snap'
              }
            }
          }
        }
      }
    }]
  });

  assert.equal(received.length, 1);
  assert.equal(received[0].meta.quotedMessageId, 'QUOTED-IMG-99');
  assert.equal(received[0].meta.attachments.length, 1);
  assert.equal(received[0].meta.attachments[0].fromQuotedMessage, true);
  assert.equal(received[0].meta.attachments[0].sourceMessageId, 'QUOTED-IMG-99');
  assert.equal(received[0].meta.attachments[0].kind, 'image');
  assert.equal(received[0].meta.attachments[0].downloaded, true);

  const listed = await adapter.executeOperation({ operation: 'list_media', kind: 'image' });
  assert.equal(listed.items.length >= 1, true);
  assert.equal(listed.items[0].kind, 'image');

  const pulled = await adapter.executeOperation({ operation: 'pull_media', jid, messageId: 'QUOTED-IMG-99' });
  assert.equal(pulled.ok, true);
  assert.equal(pulled.kind, 'image');
  assert.equal(pulled.downloaded, true);
  assert.equal(Buffer.from(pulled.base64, 'base64').equals(fakePng), true);
});

test('AgentRuntime pull_media resolves quoted/current/latest media, attaches binary into multimodal context, and strips base64 from text trace', async t => {
  const { dir, store } = await makeTempEnv(t);
  const mediaDir = join(dir, 'media', 'inbound');
  await mkdir(mediaDir, { recursive: true });
  const photoPath = join(mediaDir, 'diagram.png');
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 5, 6, 7]);
  await writeFile(photoPath, pngBytes);

  const chatId = '15551234567@s.whatsapp.net';
  store.recordInboundMedia({
    conversationId: chatId,
    messageId: 'MSG-QUOTED-77',
    senderId: 'whatsapp:15551234567',
    senderName: 'Owner',
    kind: 'image',
    fileName: 'diagram.png',
    mimetype: 'image/png',
    bytes: pngBytes.length,
    path: photoPath
  });

  const seenRequests = [];
  let step = 0;
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    provider: {
      async complete(messages) {
        seenRequests.push(messages[1]);
        step += 1;
        if (step === 1) {
          return {
            type: 'tool_call',
            tool: 'whatsapp_operation',
            arguments: { operation: 'pull_media', messageId: 'quoted' }
          };
        }
        return { type: 'final', text: 'Pulled diagram.png right into context!' };
      }
    }
  });

  const task = await agent.createTask({
    goal: 'Check the photo I replied to',
    actorId: 'whatsapp:15551234567',
    actorRole: 'owner',
    conversationId: chatId,
    triggerMessageId: 'TRIGGER-88',
    quotedMessageId: 'MSG-QUOTED-77'
  });
  await agent.running.get(task.id);

  assert.equal(store.getTask(task.id).status, 'completed');
  assert.match(seenRequests[0].content, /Trigger quoted message ID.*MSG-QUOTED-77/);
  assert.match(seenRequests[0].content, /Recent inbound media in this chat/);
  assert.match(seenRequests[0].content, /diagram\.png/);
  // Step 2 must have hydrated attachment with base64 while NOT flooding text prompt with base64 blob
  assert.equal(seenRequests[1].attachments.length, 1);
  assert.equal(seenRequests[1].attachments[0].fileName, 'diagram.png');
  assert.equal(seenRequests[1].attachments[0].base64, pngBytes.toString('base64'));
  assert.equal(seenRequests[1].content.includes(pngBytes.toString('base64')), false);
  assert.match(seenRequests[1].content, /"hasInlineMedia":true/);
});

test('quick-actions.mjs validates non-fixed templates, auto-syncs index.md, parses /commands, chains steps, and guards shell params', async t => {
  const { dir, store } = await makeTempEnv(t);
  const workspace = join(dir, 'ws');
  await mkdir(workspace, { recursive: true });

  // Reject secrets, hardcoded JIDs, hardcoded media/inbound paths, and recursive quick_action steps
  assert.throws(() => validateQuickActionDefinition({
    slug: 'bad-jid',
    description: 'Should fail',
    steps: [{ tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: '120363025246125486@g.us', text: 'hi' } }]
  }), { code: 'QUICK_ACTION_FIXED_TARGET_DENIED' });

  assert.throws(() => validateQuickActionDefinition({
    slug: 'bad-path',
    description: 'Should fail',
    steps: [{ tool: 'read_file', arguments: { path: '/tmp/media/inbound/1735000000000-abcdef12-photo.png' } }]
  }), { code: 'QUICK_ACTION_FIXED_TARGET_DENIED' });

  assert.throws(() => validateQuickActionDefinition({
    slug: 'bad-secret',
    description: 'Should fail',
    steps: [{ tool: 'run_command', arguments: { command: 'echo api_key=sk-1234567890abcdef' } }]
  }), { code: 'QUICK_ACTION_SECRET_DENIED' });

  assert.throws(() => validateQuickActionDefinition({
    slug: 'bad-step-tool',
    description: 'Should fail',
    steps: [{ tool: 'quick_action', arguments: { action: 'list' } }]
  }), { code: 'QUICK_ACTION_STEP_TOOL_UNSUPPORTED' });

  // Save valid parameterized quick action and check Markdown + auto-generated index.md
  const saved = await saveQuickAction({
    slug: 'summarize-media-and-note',
    title: 'Summarize Inbound Media & Note',
    description: 'Pull latest or quoted media and record a chat note via Python.',
    combines: {
      skills: ['skills/whatsapp-groups-and-contacts.md'],
      sockets: ['sockets/bailey/media.md'],
      tools: ['whatsapp_operation:pull_media', 'run_python']
    },
    parameters: [
      { name: 'target', description: 'quoted|latest|messageId', default: 'latest' },
      { name: 'notePrefix', description: 'Optional label', required: false, default: 'Media' }
    ],
    steps: [
      { alias: 'media', tool: 'whatsapp_operation', arguments: { operation: 'pull_media', messageId: '{{target|latest}}' } },
      { alias: 'optionalCheck', tool: 'read_file', arguments: { path: 'optional-missing.txt' }, optional: true },
      { alias: 'inspect', tool: 'run_python', arguments: { code: 'import os; print(os.environ.get("QA_NOTE_PREFIX") + ":" + "{{steps.media.fileName}}")' } }
    ]
  }, { workspace });

  assert.equal(saved.saved, true);
  assert.equal(saved.command, '/summarize-media-and-note');

  const mdContent = await readFile(saved.filePath, 'utf8');
  const reparsed = parseQuickActionMarkdown(mdContent);
  assert.equal(reparsed.slug, 'summarize-media-and-note');
  assert.equal(reparsed.steps.length, 3);

  const indexMd = await readFile(saved.indexPath, 'utf8');
  assert.match(indexMd, /\/summarize-media-and-note/);
  assert.match(indexMd, /Summarize Inbound Media & Note|Pull latest or quoted media/);

  const rendered = renderQuickActionMarkdown(reparsed);
  assert.match(rendered, /```json quick-action/);

  // Command parsing with quoted positional + named flags
  const parsedForward = parseBotLaunchCommand('/forward-media "Engineering Team" target=quoted caption="Please review"', workspace);
  assert.equal(parsedForward.matched, true);
  assert.equal(parsedForward.params.group, 'Engineering Team');
  assert.equal(parsedForward.params.target, 'quoted');
  assert.equal(parsedForward.params.caption, 'Please review');

  // Shell metacharacter injection guard on direct template interpolation inside run_command
  assert.throws(
    () => resolveStepTemplates({ command: 'ls {{dir}}' }, { dir: 'foo; rm -rf /' }, {}, { shellSafe: true }),
    { code: 'QUICK_ACTION_UNSAFE_PARAM' }
  );

  // Execute saved quick action end-to-end (with optional step recovery + env vars + SQLite stats)
  const sampleFile = join(dir, 'sample.txt');
  await writeFile(sampleFile, 'hello media world');
  store.recordInboundMedia({
    conversationId: '15551234567@s.whatsapp.net',
    messageId: 'M-1',
    kind: 'document',
    fileName: 'sample.txt',
    mimetype: 'text/plain',
    bytes: 17,
    path: sampleFile
  });

  const runRes = await runQuickAction({
    nameOrCommand: '/summarize-media-and-note target=latest notePrefix="Invoice"',
    workspace,
    store,
    runtimeContext: { chatId: '15551234567@s.whatsapp.net', actorId: 'whatsapp:15551234567', actorRole: 'owner' },
    executeStep: (tool, args, meta) => executeTool(tool, args, {
      workspace,
      store,
      taskId: 'qa-unit-1',
      actorId: 'whatsapp:15551234567',
      actorRole: 'owner',
      conversationId: '15551234567@s.whatsapp.net',
      env: meta.env || process.env
    })
  });

  assert.equal(runRes.ok, true);
  assert.equal(runRes.steps[0].ok, true);
  assert.equal(runRes.steps[1].skipped, true);
  assert.equal(runRes.steps[2].ok, true);
  assert.match(runRes.finalResult.stdout, /Invoice:sample\.txt/);
  assert.equal(runRes.stats.runCount, 1);

  const stats = store.listQuickActionStats();
  assert.equal(stats[0].slug, 'summarize-media-and-note');
  assert.equal(stats[0].successCount, 1);

  // Delete cleans file and updates index.md
  const deleted = await deleteQuickAction('summarize-media-and-note', { workspace });
  assert.equal(deleted.deleted, true);
  const indexAfter = await readFile(deleted.indexPath, 'utf8');
  assert.doesNotMatch(indexAfter, /\/summarize-media-and-note/);
});

test('quick_action create/find/edit/delete management keeps slash commands runnable', async t => {
  const { dir, store } = await makeTempEnv(t);
  const ctx = {
    workspace: dir,
    store,
    taskId: 'qa-management',
    actorId: 'whatsapp:15550001111',
    actorRole: 'owner',
    conversationId: '15550001111@s.whatsapp.net'
  };

  const created = await executeTool('quick_action', {
    action: 'create',
    definition: {
      slug: 'daily-report',
      title: 'Daily status report',
      description: 'Collect the current project status for a daily report.',
      parameters: [{ name: 'topic', required: true, description: 'Report topic' }],
      steps: [{ alias: 'collect', tool: 'list_files', arguments: { path: '.' } }]
    }
  }, ctx);
  assert.equal(created.operation, 'create');
  assert.equal(created.command, '/daily-report');
  const nonOwnerCtx = { ...ctx, actorId: 'whatsapp:15550002222', actorRole: 'participant' };
  await assert.rejects(
    executeTool('quick_action', { action: 'create', definition: created.definition }, nonOwnerCtx),
    { code: 'ACCESS_DENIED' }
  );
  await assert.rejects(
    executeTool('quick_action', { action: 'edit', target: '/daily-report', title: 'Unauthorized edit' }, nonOwnerCtx),
    { code: 'ACCESS_DENIED' }
  );
  await assert.rejects(
    executeTool('quick_action', { action: 'create', definition: created.definition }, { ...ctx, actorRole: undefined }),
    { code: 'ACCESS_DENIED' }
  );
  await assert.rejects(
    executeTool('quick_action', {
      action: 'create',
      definition: {
        slug: 'daily-report',
        description: 'Duplicate action',
        steps: [{ tool: 'list_files', arguments: { path: '.' } }]
      }
    }, ctx),
    { code: 'QUICK_ACTION_ALREADY_EXISTS' }
  );

  const found = await executeTool('quick_action', { action: 'find', query: 'daily report' }, ctx);
  assert.equal(found.matches[0].command, '/daily-report');
  assert.equal(findQuickActions('project status', dir)[0].slug, 'daily-report');

  const edited = await executeTool('quick_action', {
    action: 'edit',
    target: '/daily-report',
    newSlug: 'project-report',
    description: 'Collect project updates for the daily status report.'
  }, ctx);
  assert.equal(edited.operation, 'edit');
  assert.equal(edited.previousSlug, 'daily-report');
  assert.equal(getQuickAction('/project-report', dir).steps[0].alias, 'collect');
  assert.equal(getQuickAction('/daily-report', dir), null);

  const stringifiedEdit = JSON.stringify({
    ...getQuickAction('/project-report', dir),
    description: 'Collect project updates from a stringified complete definition.'
  });
  const stringifiedResult = await executeTool('quick_action', {
    action: 'edit',
    target: '/project-report',
    definition: stringifiedEdit
  }, ctx);
  assert.equal(stringifiedResult.operation, 'edit');
  assert.match(getQuickAction('/project-report', dir).description, /stringified complete definition/);

  const ran = await executeTool('quick_action', {
    action: 'run',
    command: '/project-report topic=release'
  }, {
    ...ctx,
    quickActionStepRunner: async (tool, args) => ({ tool, args })
  });
  assert.equal(ran.ok, true);
  assert.equal(ran.slug, 'project-report');
  assert.deepEqual(ran.stepResults.collect.args, { path: '.' });

  const deleted = await executeTool('quick_action', { action: 'delete', target: '/project-report' }, ctx);
  assert.equal(deleted.deleted, true);
  assert.equal(getQuickAction('/project-report', dir), null);
});

test('direct quick-action task runs its saved steps and deterministic completion with no model calls', async t => {
  const { dir, store } = await makeTempEnv(t);
  await saveQuickAction({
    slug: 'direct-check',
    description: 'Save a deterministic check result.',
    steps: [{ alias: 'save', tool: 'save_memory', arguments: { key: 'direct-check', content: 'Completed without model planning.' } }]
  }, { workspace: dir });
  let providerCalls = 0;
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    provider: { async complete() { providerCalls += 1; throw new Error('Provider must not be called for a direct quick action.'); } }
  });
  const task = await agent.createTask({
    goal: '/direct-check',
    actorId: 'whatsapp:15550001111',
    actorRole: 'participant',
    conversationId: 'local-dashboard',
    screeningContext: { directQuickAction: { command: '/direct-check', params: {} } }
  });
  await agent.running.get(task.id);
  assert.equal(providerCalls, 0);
  assert.equal(store.getTask(task.id).status, 'completed');
  assert.match(store.getTask(task.id).result, /\/direct-check completed/);
  assert.equal(store.searchMemory('whatsapp:15550001111', 'direct-check').length, 1);
});

test('executeTool quick_action enforces owner-only save/delete and runs /forward-media 1-shot across pulled media + group lookup + send_media', async t => {
  const { dir, store } = await makeTempEnv(t);
  const mediaDir = join(dir, 'media', 'inbound');
  await mkdir(mediaDir, { recursive: true });
  const pdfPath = join(mediaDir, 'spec-v2.pdf');
  await writeFile(pdfPath, '%PDF-1.4\n%test');

  const sourceChat = '15551112222@s.whatsapp.net';
  const targetGroup = '120363025246125486@g.us';
  store.recordInboundMedia({
    conversationId: sourceChat,
    messageId: 'SRC-MEDIA-1',
    senderName: 'Owner',
    kind: 'document',
    fileName: 'spec-v2.pdf',
    mimetype: 'application/pdf',
    bytes: 14,
    path: pdfPath
  });

  const nonOwnerCtx = { workspace: dir, store, taskId: 'no-1', actorId: 'whatsapp:15553334444', actorRole: 'participant', conversationId: sourceChat };
  await assert.rejects(
    executeTool('quick_action', { action: 'save', slug: 'hack', description: 'Nope', steps: [{ tool: 'list_files', arguments: { path: '.' } }] }, nonOwnerCtx),
    { code: 'ACCESS_DENIED' }
  );
  await assert.rejects(
    executeTool('quick_action', { action: 'delete', name: 'pull-media' }, nonOwnerCtx),
    { code: 'ACCESS_DENIED' }
  );

  const gatewayOps = [];
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['find_group', 'send_media', 'pull_media', 'list_media'],
    executeOperation: async args => {
      gatewayOps.push(args);
      if (args.operation === 'find_group') {
        return { matches: [{ id: targetGroup, subject: 'Dev Team' }] };
      }
      if (args.operation === 'send_media') {
        return { ok: true, accepted: true, messageId: 'SENT-FWD-1', path: args.path, jid: args.jid };
      }
      return { ok: true };
    }
  };

  let step = 0;
  let seenPrompt = '';
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    provider: {
      async complete(messages) {
        step += 1;
        if (step === 1) {
          seenPrompt = messages[1].content;
          return {
            type: 'tool_call',
            tool: 'quick_action',
            arguments: { action: 'run', command: '/forward-media "Dev Team" target=SRC-MEDIA-1 caption="Latest spec"' }
          };
        }
        return { type: 'final', text: 'Forwarded spec-v2.pdf to Dev Team in one shot~' };
      }
    }
  });

  const task = await agent.createTask({
    goal: '/forward-media "Dev Team" target=SRC-MEDIA-1 caption="Latest spec"',
    actorId: 'whatsapp:15551112222',
    actorRole: 'owner',
    conversationId: sourceChat
  });
  await agent.running.get(task.id);

  assert.equal(store.getTask(task.id).status, 'completed');
  assert.match(seenPrompt, /Detected 1-shot launch command in request/);
  assert.equal(gatewayOps.length, 2);
  assert.equal(gatewayOps[0].operation, 'find_group');
  assert.equal(gatewayOps[0].query, 'Dev Team');
  assert.equal(gatewayOps[1].operation, 'send_media');
  assert.equal(gatewayOps[1].jid, targetGroup);
  assert.equal(gatewayOps[1].path, pdfPath);
  assert.equal(gatewayOps[1].caption, 'Latest spec');
});

test('sticker packs persist reusable sticker/audio choices and send only to the current chat', async t => {
  const { dir, store } = await makeTempEnv(t);
  const mediaDir = join(dir, 'media', 'inbound');
  await mkdir(mediaDir, { recursive: true });
  const stickerPath = join(mediaDir, 'reaction.webp');
  const audioPath = join(mediaDir, 'laugh.ogg');
  await writeFile(stickerPath, Buffer.from('webp-sticker'));
  await writeFile(audioPath, Buffer.from('opus-audio'));
  const actorId = 'whatsapp:15551112222';
  const chatId = '15551112222@s.whatsapp.net';

  store.addStickerPackItem({ ownerActorId: actorId, slug: 'reactions', title: 'Reactions', command: '/sticker pack=reactions', kind: 'sticker', path: stickerPath, fileName: 'reaction.webp', mimetype: 'image/webp' });
  store.addStickerPackItem({ ownerActorId: actorId, slug: 'reactions', kind: 'audio', path: audioPath, fileName: 'laugh.ogg', mimetype: 'audio/ogg; codecs=opus' });
  assert.deepEqual(store.listStickerPacks(actorId)[0], {
    id: store.listStickerPacks(actorId)[0].id,
    ownerActorId: actorId,
    slug: 'reactions',
    title: 'Reactions',
    description: null,
    command: '/sticker pack=reactions',
    createdAt: store.listStickerPacks(actorId)[0].createdAt,
    updatedAt: store.listStickerPacks(actorId)[0].updatedAt,
    itemCount: 2,
    stickerCount: 1,
    audioCount: 1
  });
  assert.equal(store.chooseStickerPackItem('whatsapp:other', 'reactions'), null);

  const gatewayOps = [];
  const gateway = {
    executeOperation: async args => { gatewayOps.push(args); return { accepted: true, messageId: 'STICKER-1', mediaType: args.mediaType }; }
  };
  const ctx = { workspace: dir, store, actorId, actorRole: 'owner', conversationId: chatId, gateway };
  const sent = await executeTool('manage_sticker_packs', { action: 'send', pack: 'reactions', kind: 'sticker' }, ctx);
  assert.equal(sent.accepted, true);
  assert.equal(gatewayOps[0].jid, chatId);
  assert.equal(gatewayOps[0].mediaType, 'sticker');
  assert.equal(gatewayOps[0].path, stickerPath);

  const stickerAction = getQuickAction('/sticker');
  assert.equal(stickerAction.steps[0].tool, 'manage_sticker_packs');
  assert.equal(stickerAction.steps[0].arguments.action, 'send');
});

test('Self-learning & rethink guard: EMMA saves a generalized quick action, reuses it across chats, and blocks cross-chat cold-DMs inside steps', async t => {
  const { dir, store } = await makeTempEnv(t);
  const groupJid = '120363025246125486@g.us';
  const memberJid = '15557778888@s.whatsapp.net';

  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['send_text'],
    executeOperation: async () => ({ ok: true, messageId: 'SENT-1' })
  };

  // 1. Agent saves a generalized quick action in task 1 and runs it in task 2
  let step = 0;
  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    provider: {
      async complete() {
        step += 1;
        if (step === 1) {
          return {
            type: 'tool_call',
            tool: 'quick_action',
            arguments: {
              action: 'save',
              slug: 'ping-with-memory',
              description: 'Save a project status note in chat memory and run an optional command check.',
              parameters: [
                { name: 'topic', description: 'Memory key suffix', required: true },
                { name: 'note', description: 'Status note', required: true }
              ],
              steps: [
                { alias: 'mem', tool: 'save_memory', arguments: { key: 'status.{{topic}}', content: '{{note}}', scope: 'chat', kind: 'project' } }
              ]
            }
          };
        }
        if (step === 2) {
          return {
            type: 'tool_call',
            tool: 'quick_action',
            arguments: { action: 'run', name: 'ping-with-memory', params: { topic: 'alpha', note: 'Green on build 10' } }
          };
        }
        return { type: 'final', text: 'Saved and ran /ping-with-memory!' };
      }
    }
  });

  const task1 = await agent.createTask({
    goal: 'Save a quick action for logging chat project status notes and run it for alpha.',
    actorId: 'whatsapp:15559999999',
    actorRole: 'owner',
    conversationId: groupJid
  });
  await agent.running.get(task1.id);
  assert.equal(store.getTask(task1.id).status, 'completed');
  assert.ok(getQuickAction('/ping-with-memory', dir));
  assert.equal(listQuickActions(dir).some(q => q.slug === 'ping-with-memory'), true);
  assert.equal(store.searchMemory('whatsapp:15559999999', 'Green on build 10', { conversationId: groupJid, scope: 'chat' }).length, 1);

  // 2. Pre-action rethink still blocks an unsolicited cold-DM inside a quick action step!
  await saveQuickAction({
    slug: 'dm-user-param',
    description: 'Send text to a parameterized JID',
    parameters: [{ name: 'targetJid', required: true }, { name: 'msg', required: true }],
    steps: [{ alias: 'send', tool: 'whatsapp_operation', arguments: { operation: 'send_text', jid: '{{targetJid}}', text: '{{msg}}' } }]
  }, { workspace: dir });

  let rogueStep = 0;
  const rogueAgent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    provider: {
      async complete(messages) {
        rogueStep += 1;
        if (rogueStep === 1) {
          return {
            type: 'tool_call',
            tool: 'quick_action',
            arguments: { action: 'run', name: 'dm-user-param', params: { targetJid: memberJid, msg: 'Sliding into DM' } }
          };
        }
        assert.match(messages[1].content, /ACTION_RETHINK_BLOCKED|cross-chat|DM/i);
        return { type: 'final', text: 'Stopped before sending an unsolicited DM!' };
      }
    }
  });
  const rogueTask = await rogueAgent.createTask({
    goal: '[Sam]: Haha anyone want tacos?',
    actorId: 'whatsapp:15559999999',
    actorRole: 'owner',
    conversationId: groupJid
  });
  await rogueAgent.running.get(rogueTask.id);
  assert.equal(store.getTask(rogueTask.id).result, 'Stopped before sending an unsolicited DM!');
});

test('CLI helper scripts/qa.mjs lists and dry-runs 1-shot quick actions cleanly', async () => {
  const listed = await execFileAsync(process.execPath, ['scripts/qa.mjs', 'list'], { cwd: process.cwd() });
  const parsedList = JSON.parse(listed.stdout);
  assert.equal(parsedList.count >= 4, true);
  assert.equal(parsedList.actions.some(a => a.command === '/pull-media'), true);
  assert.equal(parsedList.actions.some(a => a.command === '/forward-media'), true);

  const found = await execFileAsync(process.execPath, ['scripts/qa.mjs', 'find', 'pull', 'media'], { cwd: process.cwd() });
  const parsedFound = JSON.parse(found.stdout);
  assert.equal(parsedFound.actions.some(a => a.command === '/pull-media'), true);

  const dry = await execFileAsync(
    process.execPath,
    ['scripts/qa.mjs', '/forward-media', 'Engineering', 'target=quoted', 'caption=Check this', '--dry-run'],
    { cwd: process.cwd() }
  );
  const parsedDry = JSON.parse(dry.stdout);
  assert.equal(parsedDry.dryRun, true);
  assert.equal(parsedDry.command, '/forward-media');
  assert.equal(parsedDry.steps[0].arguments.messageId, 'quoted');
  assert.equal(parsedDry.steps[1].arguments.query, 'Engineering');
  assert.equal(parsedDry.steps[2].arguments.caption, 'Check this');
});

test('quick-action discovery reports malformed files and concurrent runs have one owner with terminal status', async t => {
  const { dir, store } = await makeTempEnv(t);
  const workspace = join(dir, 'isolated');
  await mkdir(join(workspace, 'quick-actions'), { recursive: true });
  await writeFile(join(workspace, 'quick-actions', 'broken.md'), '# Broken action\nThis is not a recipe.\n');

  const inspected = inspectQuickActions(workspace);
  assert.equal(inspected.actions.some(action => action.slug === 'broken'), false);
  assert.equal(inspected.errors.length, 1);
  assert.equal(inspected.errors[0].code, 'QUICK_ACTION_PARSE_FAILED');
  assert.throws(() => listQuickActions(workspace), { code: 'QUICK_ACTION_DISCOVERY_FAILED' });

  await rm(join(workspace, 'quick-actions', 'broken.md'));
  await saveQuickAction({
    slug: 'slow-check',
    description: 'Run one slow check with an explicit lifecycle.',
    steps: [{ alias: 'check', tool: 'run_python', arguments: { code: 'print("ok")' } }]
  }, { workspace });

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const executeStep = async () => {
    await gate;
    return { ok: true };
  };
  const first = runQuickAction({
    nameOrCommand: 'slow-check', workspace, store, taskId: 'duplicate-task',
    actorId: 'whatsapp:15550001111', conversationId: '15550001111@s.whatsapp.net', executeStep
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  const second = runQuickAction({
    nameOrCommand: 'slow-check', workspace, store, taskId: 'duplicate-task',
    actorId: 'whatsapp:15550001111', conversationId: '15550001111@s.whatsapp.net', executeStep
  });
  await assert.rejects(second, { code: 'QUICK_ACTION_ALREADY_RUNNING' });
  release();
  const result = await first;
  assert.equal(result.status, 'succeeded');
  assert.equal(store.listQuickActionRuns({ slug: 'slow-check' })[0].status, 'succeeded');
  assert.equal(store.listQuickActionRuns({ slug: 'slow-check' })[0].actorId, 'whatsapp:15550001111');
});


test('quick-action replay fails loudly on unresolved templates and records the first repairable step', async t => {
  const { dir, store } = await makeTempEnv(t);
  await saveQuickAction({
    slug: 'strict-replay',
    description: 'A replay with an intentionally missing required value.',
    parameters: [{ name: 'requiredValue', required: true }],
    steps: [{ alias: 'send', tool: 'run_python', arguments: { code: 'print("{{requiredValue}}")' } }]
  }, { workspace: dir });

  await assert.rejects(runQuickAction({
    nameOrCommand: '/strict-replay', workspace: dir, store,
    executeStep: async () => ({ ok: true })
  }), error => error.code === 'QUICK_ACTION_PARAM_REQUIRED');

  await assert.rejects(runQuickAction({
    nameOrCommand: '/strict-replay requiredValue=ok', workspace: dir, store,
    executeStep: async () => { throw Object.assign(new Error('runner failed'), { code: 'RUNNER_FAILED' }); }
  }), error => error.code === 'RUNNER_FAILED' && error.details.alias === 'send');
  const run = store.listQuickActionRuns({ slug: 'strict-replay' })[0];
  assert.equal(run.failureStep, 'send');
  assert.match(run.repairSuggestion, /send/);
});

test('workflow candidates retain exact successful arguments and remain pending for owner review', async t => {
  const { store } = await makeTempEnv(t);
  const task = store.createTask({ actorId: 'owner', actorRole: 'owner', conversationId: 'chat-1', goal: 'Do two exact steps.' });
  const workflow = { schemaVersion: 1, exact: true, steps: [{ alias: 'one', tool: 'read_file', arguments: { path: '/tmp/exact-file.txt' } }, { alias: 'two', tool: 'run_python', arguments: { code: 'print("done")' } }] };
  const saved = store.recordWorkflowCandidate({ taskId: task.id, actorId: 'owner', conversationId: 'chat-1', goal: task.goal, workflow });
  assert.equal(saved.status, 'pending');
  assert.equal(saved.workflow.steps[0].arguments.path, '/tmp/exact-file.txt');
  store.recordWorkflowCandidateFailure(task.id, { errorCode: 'STEP_BROKE', repairSuggestion: 'Repair step one.' });
  const updated = store.getWorkflowCandidate(task.id);
  assert.equal(updated.failureCount, 1);
  assert.equal(updated.lastErrorCode, 'STEP_BROKE');
  assert.equal(updated.repairSuggestion, 'Repair step one.');
});

test('CODY-adapted internal WhatsApp quick actions validate cleanly and execute in one shot', async t => {
  const { dir, store } = await makeTempEnv(t);
  const chatId = '120363025246125486@g.us';

  const inspected = inspectQuickActions();
  assert.deepEqual(inspected.errors, []);
  const all = listQuickActions();
  assert.equal(all.length >= 55, true);

  const expectedCommands = [
    '/tagall', '/hidetag', '/tagadmin', '/promote', '/demote', '/kick', '/add-member',
    '/group-setting', '/group-requests', '/ginfo', '/invite', '/invite-info', '/join-group',
    '/create-group', '/leave-group', '/setgpp', '/delgpp', '/setpp', '/delpp', '/setname',
    '/bio', '/getbio', '/jid', '/block', '/unblock', '/blocklist', '/favorites', '/calllink',
    '/privacy', '/pin', '/unpin', '/pinchat', '/clearchat', '/archive', '/mutechat', '/star',
    '/react', '/editmsg', '/delmsg', '/poll', '/location', '/presence', '/tovv', '/resend',
    '/poststory', '/gstatus', '/status-action', '/channel', '/community', '/report'
  ];
  for (const cmd of expectedCommands) {
    assert.ok(getQuickAction(cmd), `Expected quick action ${cmd} to be registered`);
  }

  // Create dummy media for /tovv & /setgpp tests
  const sampleImg = join(dir, 'sample.jpg');
  await writeFile(sampleImg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  store.recordInboundMedia({
    conversationId: chatId,
    messageId: 'IN-IMG-99',
    senderId: 'whatsapp:15551112222',
    kind: 'image',
    fileName: 'sample.jpg',
    mimetype: 'image/jpeg',
    bytes: 4,
    path: sampleImg,
    downloaded: true
  });

  const executedOps = [];
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => ['discover', 'send_text', 'send_media', 'group_metadata', 'group_update', 'group_requests', 'set_profile_picture', 'pin_message', 'chat_modify', 'resolve_jid', 'privacy_settings', 'group_status', 'status_post', 'newsletter_action', 'community_action', 'call_link'],
    executeOperation: async op => {
      executedOps.push(op);
      if (op.operation === 'group_metadata') return { id: chatId, subject: 'Ops Group', size: 12, announceOnly: false, description: 'Team chat' };
      if (op.operation === 'resolve_jid') return { kind: 'user', jid: '15553334444@s.whatsapp.net', lid: '777888@lid', phoneNumber: '15553334444' };
      if (op.operation === 'privacy_settings') return { settings: { last: 'contacts', online: 'match_last_seen' } };
      if (op.operation === 'group_update' && op.groupAction === 'invite_code') return { jid: chatId, code: 'INV77', inviteLink: 'https://chat.whatsapp.com/INV77' };
      if (op.operation === 'call_link') return { type: 'video', url: 'https://call.whatsapp.com/video/TOK1' };
      return { ok: true, operation: op.operation };
    }
  };

  // Multi-word /tagall, /hidetag, /editmsg positional parsing checks
  const parsedTag = parseBotLaunchCommand('/tagall Standup in 5 minutes!');
  assert.equal(parsedTag.params.message, 'Standup in 5 minutes!');
  const parsedEdit = parseBotLaunchCommand('/editmsg Updated line without typo');
  assert.equal(parsedEdit.params.text, 'Updated line without typo');
  const parsedGstatus = parseBotLaunchCommand('/gstatus Release candidate live!');
  assert.equal(parsedGstatus.params.text, 'Release candidate live!');

  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    provider: { async complete() { throw new Error('Direct slash command should bypass model provider'); } }
  });

  // Direct slash execution: /hidetag
  const t1 = await agent.createTask({
    goal: '/hidetag Quiet notice to all',
    actorId: 'whatsapp:15559999999',
    actorRole: 'owner',
    conversationId: chatId,
    screeningContext: { mode: 'quick_action', directQuickAction: parseBotLaunchCommand('/hidetag Quiet notice to all') }
  });
  await agent.running.get(t1.id);
  assert.equal(store.getTask(t1.id).status, 'completed');
  const hidetagSend = executedOps.find(o => o.operation === 'send_text');
  assert.equal(hidetagSend.hidetag, true);
  assert.deepEqual(hidetagSend.mentions, ['@all']);
  assert.equal(hidetagSend.text, 'Quiet notice to all');

  // Direct slash execution: /jid with lookup summary in final result
  const t2 = await agent.createTask({
    goal: '/jid 15553334444',
    actorId: 'whatsapp:15559999999',
    actorRole: 'owner',
    conversationId: chatId,
    screeningContext: { mode: 'quick_action', directQuickAction: parseBotLaunchCommand('/jid 15553334444') }
  });
  await agent.running.get(t2.id);
  assert.match(store.getTask(t2.id).result, /Done — \/jid completed/);
  assert.match(store.getTask(t2.id).result, /LID: 777888@lid/);

  // Direct slash execution: /tovv pulls inbound media & sends viewOnce=true
  const t3 = await agent.createTask({
    goal: '/tovv latest Peek',
    actorId: 'whatsapp:15559999999',
    actorRole: 'owner',
    conversationId: chatId,
    screeningContext: { mode: 'quick_action', directQuickAction: parseBotLaunchCommand('/tovv latest Peek') }
  });
  await agent.running.get(t3.id);
  const vvSend = executedOps.find(o => o.operation === 'send_media');
  assert.equal(vvSend.viewOnce, true);
  assert.equal(vvSend.path, sampleImg);
  assert.equal(vvSend.caption, 'Peek');

  // Direct slash execution: /gstatus text-only (no quoted media) omits path cleanly!
  const t4 = await agent.createTask({
    goal: '/gstatus Weekend vibe check',
    actorId: 'whatsapp:15559999999',
    actorRole: 'owner',
    conversationId: chatId,
    screeningContext: { mode: 'quick_action', directQuickAction: parseBotLaunchCommand('/gstatus Weekend vibe check') }
  });
  await agent.running.get(t4.id);
  const gstOp = executedOps.find(o => o.operation === 'group_status');
  assert.equal(gstOp.text, 'Weekend vibe check');
  assert.equal(gstOp.path, undefined);

  // Direct slash execution: /invite returns Invite URL in user-facing summary
  const t5 = await agent.createTask({
    goal: '/invite',
    actorId: 'whatsapp:15559999999',
    actorRole: 'owner',
    conversationId: chatId,
    screeningContext: { mode: 'quick_action', directQuickAction: parseBotLaunchCommand('/invite') }
  });
  await agent.running.get(t5.id);
  assert.match(store.getTask(t5.id).result, /https:\/\/chat\.whatsapp\.com\/INV77/);
});

test('expanded 500-command CODY quick actions register without collisions and execute end-to-end', async t => {
  const { dir, store } = await makeTempEnv(t);
  const chatId = '120363025246125486@g.us';

  const inspected = inspectQuickActions();
  assert.deepEqual(inspected.errors, []);
  const all = listQuickActions();
  assert.equal(all.length >= 100, true);

  const newCommands = [
    '/revoke', '/ephemeral', '/lockgc', '/unlockgc', '/gcname', '/gdesc', '/delgdesc',
    '/addmode', '/setapproval', '/togglehistory', '/membertag', '/listonline', '/saveall',
    '/gsdm', '/addmeta', '/forward', '/device', '/preview', '/vcf', '/ics', '/event',
    '/call', '/sreact', '/stickermeta', '/theme', '/chatbubble', '/chatbackground', '/addpoll',
    '/tochannel', '/chstatus', '/channeljid', '/disappearing', '/contact', '/mybots', '/aigroup',
    '/username', '/bancheck', '/resync', '/reachability', '/history',
    '/bizupdate', '/bizcover', '/catalog', '/labels', '/quickreply'
  ];
  for (const cmd of newCommands) {
    assert.ok(getQuickAction(cmd), `Expected new quick action ${cmd} to be registered`);
  }

  const executedOps = [];
  const gateway = {
    state: () => ({ state: 'paired', adapter: 'baileys', registered: true }),
    capabilities: () => [
      'group_update', 'group_online', 'group_metadata', 'forward_message', 'detect_device',
      'send_vcard', 'send_event', 'send_link_preview', 'send_call_button', 'chat_customize',
      'sticker_react', 'contact_action', 'ai_group', 'business_action', 'account_action',
      'group_status', 'newsletter_action', 'send_poll'
    ],
    executeOperation: async op => {
      executedOps.push(op);
      if (op.operation === 'detect_device') return { jid: op.jid, messageId: '3A9988', device: 'ios', platform: 'iPhone (iOS)' };
      if (op.operation === 'group_metadata') return { id: chatId, subject: 'Ops Group', size: 12, description: 'Team rules' };
      if (op.operation === 'chat_customize' && (op.action === 'list' || op.theme === 'list' || !op.theme)) {
        return { themes: ['default', 'emerald', 'pink'] };
      }
      if (op.operation === 'account_action' && op.action === 'ban_check') {
        return { phoneNumber: op.phoneNumber, result: { status: 'active' } };
      }
      return { ok: true, operation: op.operation };
    }
  };

  const agent = new AgentRuntime({
    store,
    settings: baseSettings,
    workspace: dir,
    gateway,
    provider: { async complete() { throw new Error('Direct slash command should bypass model provider'); } }
  });

  // Positional parsing checks
  assert.equal(parseBotLaunchCommand('/gcname Engineering War Room').params.subject, 'Engineering War Room');
  assert.equal(parseBotLaunchCommand('/gdesc Welcome new builders').params.description, 'Welcome new builders');
  assert.equal(parseBotLaunchCommand('/vcf Ada 15551234567').params.phoneNumber, '15551234567');

  for (const cmd of ['/device', '/lockgc', '/listonline', '/theme list', '/bancheck 15557778888', '/addmeta', '/vcf Ada 15551234567']) {
    const task = await agent.createTask({
      goal: cmd,
      actorId: 'whatsapp:15559999999',
      actorRole: 'owner',
      conversationId: chatId,
      screeningContext: { mode: 'quick_action', directQuickAction: parseBotLaunchCommand(cmd) }
    });
    await agent.running.get(task.id);
    assert.equal(store.getTask(task.id).status, 'completed', `Expected ${cmd} to complete cleanly`);
  }

  assert.equal(executedOps.some(o => o.operation === 'detect_device'), true);
  assert.equal(executedOps.some(o => o.operation === 'group_update' && o.groupAction === 'lock_all'), true);
  assert.equal(executedOps.some(o => o.operation === 'group_online'), true);
  assert.equal(executedOps.some(o => o.operation === 'chat_customize' && o.theme === 'list'), true);
  assert.equal(executedOps.some(o => o.operation === 'account_action' && o.action === 'ban_check' && o.phoneNumber === '15557778888'), true);
  assert.equal(executedOps.some(o => o.operation === 'send_vcard' && o.name === 'Ada' && o.phoneNumber === '15551234567'), true);
  assert.equal(store.searchMemory('whatsapp:15559999999', 'Team rules', { conversationId: chatId, scope: 'chat' }).length, 1);
});


