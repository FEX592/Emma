import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { AgentRuntime } from '../apps/agent/engine.mjs';
import { ScheduledTaskService, nextCronRun } from '../apps/server/lib/scheduler.mjs';

const settings = { provider: 'custom', model: 'test-model', endpoint: 'http://127.0.0.1:1', requestTimeoutMs: 1000, maxRetries: 0 };

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-scheduler-'));
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => { store.close(); await rm(home, { recursive: true, force: true }); });
  return { home, store };
}

test('scheduled task runs as its owner through agent memory, current chat policy, normal traces and destination delivery', async t => {
  const { home, store } = await setup(t);
  const owner = 'whatsapp:15550001111';
  const chat = '15550001111@s.whatsapp.net';
  store.saveMemory(owner, 'owner.preference', 'Remember owner-only preference: concise morning reminders.', { kind: 'preference', pinned: true });
  store.saveMemory('whatsapp:15550002222', 'other.private', 'Private information from another actor.', { kind: 'fact' });
  store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'all', groupReadMode: 'tagged_only', nonOwnerTools: 'chat', directNumbers: [], blockedNumbers: [], groupJids: [], blockedGroupJids: [] });

  const prompts = [];
  const provider = { async complete(messages) { prompts.push(messages); return { type: 'final', text: 'Your scheduled reminder is due.' }; } };
  const agent = new AgentRuntime({ store, settings, workspace: home, provider });
  const deliveries = [];
  const scheduler = new ScheduledTaskService({ store, agent, sendReply: async (...args) => deliveries.push(args) });
  agent.scheduler = scheduler;
  const schedule = scheduler.create({ ownerActorId: owner, conversationId: chat, goal: 'Remind me to review the plan.', runAt: new Date(Date.now() + 60_000).toISOString() });
  store.updateScheduledTask(schedule.id, owner, { nextRunAt: new Date(Date.now() - 1000).toISOString() });

  await scheduler.tick();
  const saved = store.getScheduledTask(schedule.id, owner);
  assert.equal(saved.status, 'completed');
  assert.ok(saved.lastTaskId);
  const task = store.getTask(saved.lastTaskId);
  assert.equal(task.actorId, owner);
  assert.equal(task.actorRole, 'owner');
  assert.equal(task.conversationId, chat);
  assert.equal(task.status, 'completed');
  const promptText = prompts.flat().map(item => item.content).join('\n');
  assert.match(promptText, /concise morning reminders/);
  assert.doesNotMatch(promptText, /Private information from another actor/);
  assert.match(promptText, /Authoritative saved chat settings for this task/);
  assert.match(promptText, /tagged_only/);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0][0], chat);
  assert.equal(deliveries[0][1], 'Your scheduled reminder is due.');
  assert.match(deliveries[0][2].dedupeKey, new RegExp(schedule.id));
  assert.ok(store.listTaskTraces(saved.lastTaskId).some(trace => trace.event === 'model.request'));
  await scheduler.close();
});

test('cron schedules are timezone-aware and interrupted occurrences are skipped on restart', async t => {
  const next = nextCronRun('0 9 * * 1-5', 'Europe/London', new Date('2026-12-04T10:00:00.000Z'));
  assert.equal(next, '2026-12-07T09:00:00.000Z');
  assert.throws(() => nextCronRun('not cron', 'UTC'), /five-field cron expression/);
  assert.throws(() => nextCronRun('0 9 * * *', 'Invalid/Zone'), /valid IANA time zone/);

  const { home, store } = await setup(t);
  const owner = 'whatsapp:15550001111';
  const agent = { async createTask() { throw new Error('Interrupted tasks should not replay on startup.'); }, running: new Map() };
  const scheduler = new ScheduledTaskService({ store, agent, pollMs: 100_000 });
  const oneOff = scheduler.create({ ownerActorId: owner, conversationId: '15550001111@s.whatsapp.net', goal: 'One-time reminder.', runAt: new Date(Date.now() + 60_000).toISOString() });
  store.updateScheduledTask(oneOff.id, owner, { nextRunAt: new Date(Date.now() - 1000).toISOString() });
  assert.equal(store.claimDueScheduledTasks().some(row => row.id === oneOff.id), true);
  const recurring = scheduler.create({ ownerActorId: owner, conversationId: '15550001111@s.whatsapp.net', goal: 'Daily check.', cronExpression: '0 9 * * *', timezone: 'UTC' });
  store.updateScheduledTask(recurring.id, owner, { status: 'running', nextRunAt: new Date(Date.now() - 60_000).toISOString() });

  await scheduler.start();
  const recoveredOneOff = store.getScheduledTask(oneOff.id, owner);
  const recoveredRecurring = store.getScheduledTask(recurring.id, owner);
  assert.equal(recoveredOneOff.status, 'failed');
  assert.equal(recoveredRecurring.status, 'active');
  assert.ok(Date.parse(recoveredRecurring.nextRunAt) > Date.now());
  assert.match(recoveredRecurring.lastError, /occurrence was skipped/);
  await scheduler.close();
});

test('scheduled delivery rechecks current saved allowlists, blocked chats and mutes', async t => {
  const { store } = await setup(t);
  store.setSetting('whatsapp.allowedNumbers', ['15550001111']);
  const scheduler = new ScheduledTaskService({ store, agent: {} });
  const dm = '15550002222@s.whatsapp.net';
  const group = '120363025246125486@g.us';
  assert.equal(scheduler.destinationAllowed(dm).reason, 'owners_only');
  assert.equal(scheduler.destinationAllowed(group).reason, 'groups_disabled');
  store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'disabled', groupReadMode: 'adaptive', nonOwnerTools: 'owners_only', directNumbers: [], blockedNumbers: [], groupJids: [], blockedGroupJids: [] });
  assert.equal(scheduler.destinationAllowed(dm).allowed, true);
  store.setSetting('whatsapp.chatAccess', { dmPolicy: 'owners_only', groupPolicy: 'disabled', groupReadMode: 'adaptive', nonOwnerTools: 'owners_only', directNumbers: [], blockedNumbers: [], groupJids: [], blockedGroupJids: [] });
  assert.equal(scheduler.destinationAllowed(dm).reason, 'owners_only');
  assert.equal(scheduler.destinationAllowed(group).reason, 'groups_disabled');
  store.setSetting('whatsapp.chatAccess', { dmPolicy: 'all', groupPolicy: 'allowlist', groupReadMode: 'adaptive', nonOwnerTools: 'chat', directNumbers: [], blockedNumbers: [], groupJids: [group], blockedGroupJids: [] });
  assert.equal(scheduler.destinationAllowed(group).allowed, true);
  store.setChatPriority(group, { priority: 'muted' });
  assert.equal(scheduler.destinationAllowed(group).reason, 'chat_muted');
  await scheduler.close();
});
