import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';

import { parseIntent } from '../apps/agent/intent-parser.mjs';
import { AgentRuntime, promptForTask } from '../apps/agent/engine.mjs';
import { Store } from '../apps/server/lib/store.mjs';

async function withTempWorkspace(fn) {
  const dir = await mkdtemp(join(os.tmpdir(), 'emma-wa-reply-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('parseIntent supports replyTo/quoted aliases and explicit noQuote opt-out on final replies', () => {
  const r1 = parseIntent({ text: '{"type":"final","text":"Got it!","replyTo":"current"}' });
  assert.equal(r1.type, 'final');
  assert.equal(r1.replyOptions.quotedMessageId, 'current');

  const r2 = parseIntent({ text: '{"type":"final","text":"Standalone","noQuote":true}' });
  assert.equal(r2.type, 'final');
  assert.equal(r2.replyOptions.noQuote, true);
  assert.equal(r2.replyOptions.quotedMessageId, null);

  const r3 = parseIntent({ text: '{"type":"final","text":"No quote","quotedMessageId":null}' });
  assert.equal(r3.replyOptions.noQuote, true);
  assert.equal(r3.replyOptions.quotedMessageId, null);

  const r4 = parseIntent({ text: '{"type":"final","text":"Tag all","mentionAll":true}' });
  assert.equal(r4.replyOptions.mentionAll, true);
});

test('AgentRuntime lets model choose quoting (no auto-quote), saves errors for later fetch, and tracks every WA send outcome mid-task', async () => {
  await withTempWorkspace(async workspace => {
    const store = await new Store(join(workspace, 'wa-reply.sqlite')).open();
    const sentOps = [];
    const prompts = [];
    let sendAttempt = 0;

    const mockGateway = {
      state: () => ({ state: 'paired' }),
      capabilities: () => ['send_text'],
      executeOperation: async args => {
        sentOps.push(args);
        sendAttempt += 1;
        if (sendAttempt === 1) {
          return { ok: true, messageId: 'bot-msg-101', accepted: true };
        }
        if (sendAttempt === 2) {
          return { ok: true, messageId: 'bot-msg-102', accepted: true };
        }
        const err = new Error('Connection closed while sending');
        err.code = 'WA_CONNECTION_CLOSED';
        throw err;
      }
    };

    const responses = [
      { text: '{"intent":"baileys","operation":"send_text","text":"Normal message without quote"}' },
      { text: '{"intent":"baileys","operation":"send_text","text":"Explicitly quoting trigger","quotedMessageId":"current"}' },
      { text: '{"intent":"baileys","operation":"send_text","text":"Explicitly quoting previous","quotedMessageId":"previous"}' },
      { text: '{"type":"final","text":"Done checking outcomes."}' }
    ];
    let turn = 0;

    const agent = new AgentRuntime({
      store,
      settings: {},
      workspace,
      provider: {
        complete: async messages => {
          prompts.push(messages.map(m => m.content).join('\n'));
          return responses[turn++] || { text: 'done' };
        }
      },
      gateway: mockGateway,
      repoRoot: process.cwd(),
      home: workspace
    });

    const created = await agent.createTask({
      goal: 'Send messages with explicit quoting choice',
      actorId: 'local-owner',
      actorRole: 'owner',
      conversationId: '1234567890@s.whatsapp.net',
      triggerMessageId: 'inbound-msg-55'
    });
    await agent.running.get(created.id);

    // 1) First send had NO quotedMessageId -> must NOT auto-quote (still defaults jid to active chat)
    assert.equal(sentOps.length, 3);
    assert.equal(sentOps[0].jid, '1234567890@s.whatsapp.net');
    assert.equal(sentOps[0].quotedMessageId, undefined);

    // 2) Second send explicitly passed "current" -> quotes inbound-msg-55 (fromMe: false)
    assert.equal(sentOps[1].quotedMessageId, 'inbound-msg-55');
    assert.equal(sentOps[1].fromMe, false);

    // 3) Third send explicitly passed "previous" -> quotes bot-msg-102 (fromMe: true)
    assert.equal(sentOps[2].quotedMessageId, 'bot-msg-102');
    assert.equal(sentOps[2].fromMe, true);

    // 4) Model saw trigger ID, WA delivery status, saved errors, and every mid-task step outcome
    assert.match(prompts[0], /TRIGGER MESSAGE ID: inbound-msg-55/);
    assert.match(prompts[1], /RECENT WHATSAPP DELIVERY STATUS:/);
    assert.match(prompts[1], /\[SENT\] send_text.*messageId=bot-msg-101/);
    assert.match(prompts[2], /\[SENT\] send_text.*replyTo=inbound-msg-55.*messageId=bot-msg-102/);
    assert.match(prompts[3], /\[FAILED\] send_text.*err=WA_CONNECTION_CLOSED/);
    assert.match(prompts[3], /SAVED ERRORS \(fetch full history anytime via GET \/api\/errors\):/);
    assert.match(prompts[3], /WA_CONNECTION_CLOSED/);
    assert.match(prompts[3], /MID-TASK STEP OUTCOMES \(every success & error\):/);
    assert.match(prompts[3], /s1 \[OK\]/);
    assert.match(prompts[3], /s2 \[OK\]/);
    assert.match(prompts[3], /s3 \[ERROR\]/);

    // 5) Traces, step.outcome, task messages, and durable saved_errors recorded all outcomes
    const traces = store.listTaskTraces(created.id).filter(t => t.event === 'whatsapp.delivery');
    assert.equal(traces.length, 3);
    assert.equal(traces[0].details.ok, true);
    assert.equal(traces[1].details.quotedMessageId, 'inbound-msg-55');
    assert.equal(traces[2].details.ok, false);
    assert.equal(traces[2].details.errorCode, 'WA_CONNECTION_CLOSED');

    const stepOutcomes = agent.getTaskStepOutcomes(created.id);
    assert.equal(stepOutcomes.length, 3);
    assert.equal(stepOutcomes[0].details.ok, true);
    assert.equal(stepOutcomes[1].details.ok, true);
    assert.equal(stepOutcomes[2].details.ok, false);

    const savedErrors = agent.getSavedErrors({ taskId: created.id });
    assert.ok(savedErrors.some(e => e.code === 'WA_CONNECTION_CLOSED' && e.source === 'whatsapp.delivery'));
    assert.ok(savedErrors.some(e => e.code === 'WA_CONNECTION_CLOSED' && e.source === 'whatsapp_operation'));

    // 6) Post-task WA delivery failure is saved in saved_errors and fed into subsequent turns
    agent.recordWaDeliveryOutcome({
      taskId: created.id,
      conversationId: '1234567890@s.whatsapp.net',
      chatId: '1234567890@s.whatsapp.net',
      kind: 'final',
      ok: false,
      quotedMessageId: null,
      textPreview: 'Done checking outcomes.',
      errorCode: 'WHATSAPP_REPLY_FAILED',
      reason: 'Socket dropped after task completed'
    });
    const nextPrompt = promptForTask(
      { goal: 'Follow up', actorRole: 'owner', conversationId: '1234567890@s.whatsapp.net' },
      {
        waDeliveryFeedback: agent.getRecentWaDeliveries('1234567890@s.whatsapp.net'),
        savedErrors: agent.getSavedErrors({ conversationId: '1234567890@s.whatsapp.net' }),
        toolResults: []
      },
      [],
      workspace
    );
    assert.match(nextPrompt, /\[FAILED\] final.*WHATSAPP_REPLY_FAILED/);
    assert.match(nextPrompt, /SAVED ERRORS/);
    assert.match(nextPrompt, /Socket dropped after task completed/);

    store.close();
  });
});
