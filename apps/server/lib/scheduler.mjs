import { CronExpressionParser } from 'cron-parser';
import { DEFAULT_CHAT_ACCESS, normalizeGroupJid, validateChatAccess } from './settings.mjs';
import { isGroupJid, phoneNumberFromJid } from '../../agent/chat-selector.mjs';
import { inferScheduleExecution, executeFastScheduledAction } from '../../agent/fast-dispatch.mjs';
import { getDefaultHardwareCoordinator } from './hardware-parallel.mjs';
import { deterministicStandaloneToolCheck, executeStandaloneBotTool } from './standalone-tools.mjs';

const MAX_GOAL_LENGTH = 4000;
const MAX_FUTURE_MS = 5 * 366 * 24 * 60 * 60 * 1000;

function validTimeZone(value) {
  const timezone = String(value || 'UTC').trim();
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
  catch { throw new TypeError('Use a valid IANA time zone such as UTC or America/New_York.'); }
  return timezone;
}

export function nextCronRun(expression, timezone = 'UTC', from = new Date()) {
  const fields = String(expression || '').trim().split(/\s+/);
  if (fields.length !== 5) throw new TypeError('Use a standard five-field cron expression: minute hour day-of-month month day-of-week.');
  const tz = validTimeZone(timezone);
  try {
    const next = CronExpressionParser.parse(fields.join(' '), { currentDate: from, tz }).next().toDate();
    if (next.getTime() - from.getTime() > MAX_FUTURE_MS) throw new TypeError('The next run must be within five years.');
    return next.toISOString();
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError(`Invalid cron expression: ${error.message}`);
  }
}

function validateRunAt(value, now = Date.now()) {
  const input = String(value || '').trim();
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(input)) throw new TypeError('runAt must be an ISO-8601 date/time with an explicit UTC offset or Z.');
  const epoch = Date.parse(input);
  if (!Number.isFinite(epoch) || epoch <= now) throw new TypeError('runAt must be a valid future date and time.');
  if (epoch - now > MAX_FUTURE_MS) throw new TypeError('The next run must be within five years.');
  return new Date(epoch).toISOString();
}

export class ScheduledTaskService {
  constructor({
    store,
    agent,
    sendReply = null,
    logger = null,
    pollMs = 10_000,
    gateway = null,
    workspace = null,
    home = null,
    repoRoot = null,
    updater = null,
    settings = null,
    capabilities = [],
    executeTool = null,
    deterministicToolCheck = null,
    hardware = null
  } = {}) {
    this.store = store;
    this.agent = agent;
    this.sendReply = sendReply;
    this.logger = logger;
    this.pollMs = Math.max(1_000, pollMs);
    this.gateway = gateway;
    this.workspace = workspace;
    this.home = home;
    this.repoRoot = repoRoot;
    this.updater = updater;
    this.settings = settings;
    this.capabilities = Array.isArray(capabilities) ? capabilities : [];
    this.executeTool = executeTool;
    this.deterministicToolCheck = deterministicToolCheck;
    this.hardware = hardware || getDefaultHardwareCoordinator();
    this.timer = null;
    this.started = false;
    this.unsubscribeStore = null;
    this.running = false;
    this.closed = false;
  }

  rescheduleTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.started || this.closed) return;
    let waitMs = this.pollMs;
    const nextIso = this.store.getNextScheduledRunAt?.();
    if (nextIso) {
      const nextMs = Date.parse(nextIso);
      if (Number.isFinite(nextMs)) {
        waitMs = Math.max(0, Math.min(this.pollMs, nextMs - Date.now()));
      }
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick().catch(error => this.logger?.error?.('SCHEDULER', 'Scheduled-task polling failed.', { error: error?.message }));
    }, waitMs);
    this.timer.unref?.();
  }

  create({ ownerActorId, conversationId, goal, runAt = null, cronExpression = null, timezone = 'UTC', actionType = 'auto', actionPayload = null }) {
    const cleanGoal = String(goal || '').trim();
    if (!ownerActorId || !conversationId || !cleanGoal || cleanGoal.length > MAX_GOAL_LENGTH) {
      throw new TypeError(`A destination, owner, and task description of 1–${MAX_GOAL_LENGTH} characters are required.`);
    }
    if (Boolean(runAt) === Boolean(cronExpression)) throw new TypeError('Provide either runAt for a one-time task or cronExpression for a recurring task.');
    const tz = cronExpression ? validTimeZone(timezone) : 'UTC';
    const nextRunAt = cronExpression
      ? nextCronRun(cronExpression, tz)
      : validateRunAt(runAt);
    const inferred = inferScheduleExecution({
      goal: cleanGoal,
      actionType,
      actionPayload,
      workspace: this.workspace || this.agent?.workspace || null
    });
    const created = this.store.createScheduledTask({
      ownerActorId,
      conversationId,
      goal: cleanGoal,
      cronExpression: cronExpression ? String(cronExpression).trim() : null,
      timezone: tz,
      nextRunAt,
      actionType: inferred.actionType,
      actionPayload: inferred.actionPayload
    });
    this.rescheduleTimer();
    return created;
  }

  list(ownerActorId) {
    return this.store.listScheduledTasks(ownerActorId);
  }

  manage({ action, id, ownerActorId }) {
    if (action === 'list') return { schedules: this.list(ownerActorId) };
    if (!id) throw new TypeError('Provide the schedule ID to manage.');
    const current = this.store.getScheduledTask(id, ownerActorId);
    if (!current) throw Object.assign(new Error('That schedule was not found for this owner.'), { code: 'SCHEDULE_NOT_FOUND' });
    if (action === 'cancel') {
      const updated = this.store.updateScheduledTask(id, ownerActorId, { status: 'cancelled' });
      this.rescheduleTimer();
      return updated;
    }
    if (action === 'pause') {
      if (current.status === 'running') throw new TypeError('A schedule cannot be paused while its task is already running.');
      const updated = this.store.updateScheduledTask(id, ownerActorId, { status: 'paused' });
      this.rescheduleTimer();
      return updated;
    }
    if (action === 'resume') {
      if (current.status !== 'paused') throw new TypeError('Only paused schedules can be resumed.');
      const nextRunAt = current.cronExpression
        ? nextCronRun(current.cronExpression, current.timezone)
        : (Date.parse(current.nextRunAt) > Date.now() ? current.nextRunAt : new Date().toISOString());
      const updated = this.store.updateScheduledTask(id, ownerActorId, { status: 'active', nextRunAt, lastError: null });
      this.rescheduleTimer();
      return updated;
    }
    throw new TypeError('Use list, create, cancel, pause, or resume.');
  }

  async start() {
    if (this.started || this.closed) return;
    this.started = true;
    const interrupted = this.store.listRunningScheduledTasks();
    for (const item of interrupted) {
      if (item.cronExpression) {
        try {
          this.store.recoverScheduledTask(item.id, item.ownerActorId, { status: 'active', nextRunAt: nextCronRun(item.cronExpression, item.timezone) });
        } catch (error) {
          this.store.recoverScheduledTask(item.id, item.ownerActorId, { status: 'failed', error: `Could not recover recurring schedule: ${error.message}`.slice(0, 500) });
        }
      } else {
        this.store.recoverScheduledTask(item.id, item.ownerActorId, { status: 'failed' });
      }
    }
    if (interrupted.length) this.logger?.warn?.('SCHEDULER', 'Recovered interrupted schedules; missed occurrences were not replayed.', { count: interrupted.length });
    this.unsubscribeStore = this.store.onChange?.(topic => {
      if (topic === 'schedule' && this.started && !this.closed && !this.running) {
        this.rescheduleTimer();
      }
    }) || null;
    await this.tick();
  }

  async tick() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      const snap = await this.hardware.snapshot();
      const batchLimit = Math.max(2, snap.profile.schedulerBatch);
      const due = this.store.claimDueScheduledTasks(new Date().toISOString(), batchLimit);
      if (due.length > 0) {
        await this.hardware.runParallelSettled(due, schedule => this.execute(schedule), { lane: 'io' });
      }
    } finally {
      this.running = false;
      if (this.started && !this.closed) {
        this.rescheduleTimer();
      }
    }
  }

  async execute(schedule) {
    const ranAt = new Date().toISOString();
    let task = null;
    let failure = null;
    try {
      const destinationCheck = this.destinationAllowed(schedule.conversationId);
      if (!destinationCheck.allowed) throw Object.assign(new Error(`Current owner chat settings block this scheduled destination (${destinationCheck.reason}).`), { code: 'SCHEDULE_DESTINATION_BLOCKED' });

      const resolvedExecuteTool = this.executeTool || (async (toolName, toolArgs, opts) => {
        if (!this.agent) {
          return executeStandaloneBotTool(toolName, toolArgs, { ...opts, hardware: this.hardware });
        }
        const mod = await import('../../agent/engine.mjs');
        return mod.executeTool(toolName, toolArgs, opts);
      });
      const resolvedGuard = this.deterministicToolCheck || ((toolName, toolArgs, ctx) => {
        if (this.agent?.deterministicToolCheck) {
          return this.agent.deterministicToolCheck(toolName, toolArgs, {
            ...ctx,
            screeningContext: { fastDirectOwnerAction: true }
          });
        }
        return deterministicStandaloneToolCheck(toolName, toolArgs, {
          actorRole: ctx?.actorRole || 'owner',
          gateway: this.gateway
        });
      });

      const fastResult = await executeFastScheduledAction({
        schedule,
        workspace: this.workspace || this.agent?.workspace || null,
        store: this.store,
        gateway: this.gateway || this.agent?.gateway || null,
        scheduler: this,
        updater: this.updater || this.agent?.updater || null,
        settings: this.settings || this.agent?.settings || null,
        logger: this.logger,
        home: this.home || this.agent?.home || null,
        repoRoot: this.repoRoot || this.agent?.repoRoot || process.cwd(),
        capabilities: this.capabilities?.length ? this.capabilities : (this.agent?.capabilities || []),
        sendReply: this.sendReply,
        executeTool: resolvedExecuteTool,
        deterministicToolCheck: resolvedGuard
      });

      if (fastResult?.handled) {
        this.logger?.route?.('Executed fast direct scheduled action', {
          scheduleId: schedule.id,
          actionType: fastResult.actionType,
          chat: schedule.conversationId
        });
      } else {
        task = await this.agent.createTask({
          goal: `Scheduled task (schedule ${schedule.id}, due ${schedule.nextRunAt}). Follow the saved owner chat settings and the normal EMMA task, memory, and tool rules. Task: ${schedule.goal}`,
          actorId: schedule.ownerActorId,
          actorRole: 'owner',
          conversationId: schedule.conversationId,
          autoTaskAck: false
        });
        await this.agent.running.get(task.id)?.catch(() => {});
        task = this.store.getTask(task.id);
        if (!task || task.status !== 'completed') {
          const details = task ? this.store.getTaskFailure(task.id) : null;
          throw new Error(details?.message || `Agent task ended with status ${task?.status || 'unknown'}.`);
        }
        if (task.resultType !== 'no_reply' && String(task.result || '').trim() && schedule.conversationId !== 'local-dashboard') {
          const delivery = await this.sendReply?.(schedule.conversationId, task.result, {
            dedupeKey: `scheduled:${schedule.id}:${schedule.nextRunAt}`,
            taskId: task.id,
            kind: 'scheduled'
          });
          if (delivery?.ok === false) throw new Error('The scheduled result could not be delivered to WhatsApp.');
        }
      }
    } catch (error) {
      failure = String(error?.message || error).slice(0, 500);
      this.logger?.error?.('SCHEDULER', 'Scheduled task failed.', { scheduleId: schedule.id, taskId: task?.id, actionType: schedule.actionType, error: failure });
      this.store.diagnostic({ level: 'error', code: 'SCHEDULED_TASK_FAILED', summary: 'A scheduled EMMA task failed.', correlationId: task?.id || schedule.id, details: { scheduleId: schedule.id, actionType: schedule.actionType, error: failure } });
    }

    let nextRunAt = null;
    let status = failure ? 'failed' : 'completed';
    if (schedule.cronExpression) {
      try {
        nextRunAt = nextCronRun(schedule.cronExpression, schedule.timezone, new Date());
        status = 'active';
      } catch (error) {
        failure = `Could not calculate next recurring run: ${error.message}`.slice(0, 500);
        status = 'failed';
      }
    }
    this.store.finishScheduledTask(schedule.id, schedule.ownerActorId, {
      status,
      nextRunAt,
      taskId: task?.id || null,
      error: failure,
      ranAt
    });
  }

  destinationAllowed(chatId) {
    if (chatId === 'local-dashboard') return { allowed: true, reason: 'local_dashboard' };
    const ownerNumbers = this.store.getSetting('whatsapp.allowedNumbers') || [];
    const policy = validateChatAccess(this.store.getSetting('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS);
    if (this.store.getChatPriority?.(chatId)?.priority === 'muted') return { allowed: false, reason: 'chat_muted' };
    if (isGroupJid(chatId)) {
      const policyChatId = normalizeGroupJid(chatId) || chatId;
      if (policy.blockedGroupJids.includes(policyChatId)) return { allowed: false, reason: 'group_blocked' };
      if (policy.groupPolicy === 'disabled') return { allowed: false, reason: 'groups_disabled' };
      if (policy.groupPolicy === 'allowlist' && !policy.groupJids.includes(policyChatId)) return { allowed: false, reason: 'group_not_allowed' };
      return { allowed: true, reason: 'group_allowed' };
    }
    const number = phoneNumberFromJid(chatId);
    if (!number) return { allowed: false, reason: 'destination_invalid' };
    if (ownerNumbers.includes(number)) return { allowed: true, reason: 'owner' };
    if (policy.blockedNumbers.includes(number)) return { allowed: false, reason: 'number_blocked' };
    if (policy.dmPolicy === 'owners_only') return { allowed: false, reason: 'owners_only' };
    if (policy.dmPolicy === 'allowlist' && !policy.directNumbers.includes(number)) return { allowed: false, reason: 'dm_not_allowed' };
    return { allowed: true, reason: 'dm_allowed' };
  }

  async close() {
    this.closed = true;
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
    if (this.running) {
      const endAt = Date.now() + 1500;
      while (this.running && Date.now() < endAt) await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
}
