import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AgentRuntime, promptForTask, runtimeSystemPrompt } from '../apps/agent/engine.mjs';
import { composeTaskUpdate, formatTaskCommPromptSection } from '../apps/agent/task-communication/intelligence.mjs';
import { evaluateMentionAllEligibility } from '../apps/agent/mentions.mjs';

const THIRD_PERSON_SELF_PATTERNS = [
  /\bEMMA\s+runs\b/i,
  /\bEMMA(?:'s)?\s+(?:creator|quick first-read brain|core|native runtime|full agent loop|admin status)\b/i,
  /\bEmma\s+(?:should|can do|actually runs|is admin)\b/,
  /\bwhether\s+(?:EMMA|Emma)\s+(?:was|should)\b/i,
  /\b(?:her|she)\s+(?:system|full agent loop|natural reply|local installed|own tools)\b/i,
  /\bshe\s+lacks\b/i,
  /\btagged\s+Emma\b/i,
  /\bwhen\s+a\s+message\s+tags\s+EMMA\b/i,
  /\bEMMA\s+is\s+accountable\b/i,
  /\bEMMA\s+tagged\s+directly\b/i,
  /\bEMMA\s+voice\b/i
];

function assertNoThirdPersonSelfFraming(text, label) {
  const withoutQuotedExamples = String(text || '').replace(/"[^"\n]{1,60}"/g, '""');
  for (const re of THIRD_PERSON_SELF_PATTERNS) {
    assert.equal(
      re.test(withoutQuotedExamples),
      false,
      `${label} must not contain third-person self-framing matching ${re}`
    );
  }
}

function createTempStore() {
  return {
    getSetting: () => null,
    listSavedErrors: () => [],
    listTaskTraces: () => [],
    audit: () => {}
  };
}

test('config/emma-system-prompt.md and runtimeSystemPrompt use strict first-person self-perspective without third-person self-framing', () => {
  const md = readFileSync(resolve(process.cwd(), 'config', 'emma-system-prompt.md'), 'utf8');
  const sys = runtimeSystemPrompt(process.cwd(), [], null, null, null, process.cwd());

  assertNoThirdPersonSelfFraming(md, 'config/emma-system-prompt.md');
  assertNoThirdPersonSelfFraming(sys, 'runtimeSystemPrompt');

  assert.match(md, /I am \*\*EMMA\*\*/);
  assert.match(md, /strictly in first person/i);
  assert.match(md, /I am directly accountable for everything inside my own system/i);
  assert.match(sys, /strictly in first person/i);
  assert.match(sys, /baileys_exec/);
  assert.match(sys, /node_modules\/gitplog\//);
});

test('screenInboundMessage screening and owner-tag recheck prompts reason in first person without third-person Emma framing', async () => {
  const capturedCalls = [];
  const runtime = new AgentRuntime({
    store: createTempStore(),
    workspace: process.cwd(),
    provider: {
      complete: async (messages) => {
        capturedCalls.push(messages);
        if (capturedCalls.length === 1) {
          // Force the owner-tag recheck branch to verify its prompt too
          return JSON.stringify({
            thought: 'Let me check if I should respond.',
            shouldReply: false,
            decision: 'watch',
            isTask: false,
            needsAction: false
          });
        }
        return JSON.stringify({
          thought: 'My owner tagged me directly so I should jump in.',
          shouldReply: true,
          decision: 'engage',
          isTask: true,
          needsAction: true,
          reply: ''
        });
      }
    }
  });

  const result = await runtime.screenInboundMessage({
    text: '@EMMA check my latest status',
    chatId: '120363000000000000@g.us',
    isGroup: true,
    isTagged: true,
    isOwner: true,
    priority: 'tagged_group',
    mentionedSelf: true
  });

  assert.equal(result.shouldReply, true);
  assert.equal(result.decision, 'engage');
  assert.equal(capturedCalls.length, 2);

  const initialSystemPrompt = capturedCalls[0][0].content;
  assertNoThirdPersonSelfFraming(initialSystemPrompt, 'screenInboundMessage system prompt');
  assert.match(initialSystemPrompt, /strictly in first person/i);
  assert.match(initialSystemPrompt, /What you CAN do/);
  assert.match(initialSystemPrompt, /tags you directly/);

  const recheckMsg = capturedCalls[1][capturedCalls[1].length - 1].content;
  assertNoThirdPersonSelfFraming(recheckMsg, 'screenInboundMessage owner-tag recheck');
  assert.match(recheckMsg, /directly tagged you/i);
  assert.match(recheckMsg, /Reason in first person/i);
});

test('promptForTask, explainFailure, task communication, and mentions eligibility avoid third-person EMMA self-talk', async () => {
  const taskPrompt = promptForTask(
    { goal: 'Reply to the tag', actorRole: 'owner', conversationId: '120363000000000000@g.us' },
    {
      mentions: { mentionedSelf: true, mentionedOther: false, mentionedAll: false, mentionedJids: ['999@lid'] }
    },
    [],
    process.cwd()
  );

  assertNoThirdPersonSelfFraming(taskPrompt, 'promptForTask');
  assert.match(taskPrompt, /I was tagged directly \(self\)/);
  assert.match(taskPrompt, /strictly in first person/i);

  let explainSystemPrompt = '';
  let commSystemPrompt = '';
  const runtime = new AgentRuntime({
    store: createTempStore(),
    workspace: process.cwd(),
    provider: {
      complete: async (messages, _tools, opts) => {
        if (opts?.purpose === 'explain_failure') {
          explainSystemPrompt = messages[0].content;
          return 'Gomen, something broke on that check—let me retry cleanly.';
        }
        return '';
      }
    }
  });

  await runtime.explainFailure('Socket timed out', 'ETIMEDOUT');
  assertNoThirdPersonSelfFraming(explainSystemPrompt, 'explainFailure system prompt');
  assert.match(explainSystemPrompt, /strictly in first person/i);

  await composeTaskUpdate({
    state: {
      taskId: 't-1',
      goal: 'Check repo status',
      executionStatus: 'running',
      completedMilestones: [],
      remainingWork: ['verify tests'],
      errorsAndRecoveries: [],
      previousUpdates: []
    },
    eventType: 'task_paused',
    eventSummary: 'Paused cleanly',
    recipient: { chatKind: 'dm', authorityLevel: 'owner', appearsTechnical: true },
    allowSuppress: false,
    completeFn: async (messages) => {
      commSystemPrompt = messages[0].content;
      return JSON.stringify({ shouldSend: true, delivery: 'text', text: 'I paused here so you can take a quick look.', reason: 'paused' });
    }
  });
  assertNoThirdPersonSelfFraming(commSystemPrompt, 'composeTaskUpdate system prompt');
  assert.match(commSystemPrompt, /strictly in first person/i);

  const commSection = formatTaskCommPromptSection({ completedMilestones: [], remainingWork: [] });
  assertNoThirdPersonSelfFraming(commSection, 'formatTaskCommPromptSection');

  const adminCheck = evaluateMentionAllEligibility({
    chatId: '120363000000000000@g.us',
    groupSize: 50,
    selfIsAdmin: true
  });
  assertNoThirdPersonSelfFraming(adminCheck.reason, 'evaluateMentionAllEligibility');
  assert.match(adminCheck.reason, /I am admin/);
});
