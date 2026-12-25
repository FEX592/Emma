import { randomUUID } from 'node:crypto';
import { parseBotLaunchCommand, runQuickAction, QuickActionError } from './quick-actions.mjs';
import { isPairingConnectionSocketMethodBlocked } from './outbound-guard.mjs';

export const VALID_SCHEDULE_ACTION_TYPES = new Set(['auto', 'send_text', 'quick_action', 'operation', 'tool', 'agent']);
export const SAFE_DIRECT_TRIGGER_TOOLS = new Set([
  'whatsapp_operation',
  'save_memory',
  'manage_sticker_packs',
  'quick_action',
  'diagnose',
  'repair'
]);

export function isBlockedPairingOp(op) {
  const clean = String(op || '').trim();
  return !clean || isPairingConnectionSocketMethodBlocked(clean);
}

export function formatQuickActionSummary(command, result = {}) {
  const stepCount = Array.isArray(result?.steps) ? result.steps.length : 0;
  const baseText = result?.ok
    ? `Done — ${command} completed${stepCount ? ` (${stepCount} steps)` : ''}.`
    : `I couldn't complete ${command}. The saved action stopped at a safety check or failed step.`;
  let extraSummary = '';
  if (result?.ok && result?.finalResult && typeof result.finalResult === 'object') {
    const fin = result.finalResult;
    const lastOp = result.steps?.at(-1)?.result?.operation || '';
    if (fin.inviteLink) extraSummary = `\nInvite: ${fin.inviteLink}`;
    else if (fin.platform && fin.device) extraSummary = `\nDevice: ${fin.platform} (${fin.device})\nMessage ID: ${fin.messageId || 'unknown'}`;
    else if (fin.onlineCount !== undefined && fin.total !== undefined) {
      extraSummary = `\nOnline: ${fin.onlineCount}/${fin.total}${Array.isArray(fin.online) && fin.online.length ? `\nActive: ${fin.online.slice(0, 20).map(u => u.name || u.jid).join(', ')}` : ''}`;
    } else if (fin.themes && Array.isArray(fin.themes)) extraSummary = `\nAvailable themes: ${fin.themes.join(', ')}`;
    else if (fin.themeId) extraSummary = `\nTheme applied: ${fin.themeId}`;
    else if (fin.solidColor) extraSummary = `\nChat bubble color set: ${fin.solidColor}`;
    else if (fin.stickerMeta) extraSummary = `\nSticker (${fin.stickerType}): mimetype=${fin.mimetype}\n${JSON.stringify(fin.stickerMeta).slice(0, 1200)}`;
    else if (fin.format && fin.name && fin.startDate) extraSummary = `\nEvent (${fin.format}): ${fin.name} @ ${fin.startDate}`;
    else if (fin.action === 'export_group' && fin.count !== undefined) extraSummary = `\nExported ${fin.count} contact(s) to ${fin.fileName || 'contacts.vcf'}`;
    else if (fin.url) extraSummary = `\nLink: ${fin.url}`;
    else if (fin.kind && fin.jid) {
      extraSummary = `\n${fin.kind === 'group' ? 'Group' : 'User'} JID: ${fin.jid}${fin.lid ? `\nLID: ${fin.lid}` : ''}${fin.phoneNumber ? `\nPhone: +${fin.phoneNumber}` : ''}${fin.subject ? `\nSubject: ${fin.subject}` : ''}`;
    } else if (fin.settings && typeof fin.settings === 'object') {
      extraSummary = `\n${Object.entries(fin.settings).map(([k, v]) => `${k}: ${v}`).join('\n')}`;
    } else if (Array.isArray(fin.requests)) {
      extraSummary = fin.requests.length ? `\nPending requests (${fin.requests.length}): ${fin.requests.map(r => r.jid || r.id || JSON.stringify(r)).join(', ')}` : '\nNo pending join requests.';
    } else if (Array.isArray(fin.blocked)) {
      extraSummary = fin.blocked.length ? `\nBlocked (${fin.blocked.length}): ${fin.blocked.map(b => b.name || b.jid).join(', ')}` : '\nBlocklist is empty.';
    } else if (fin.subject && fin.size !== undefined && fin.id) {
      extraSummary = `\n${fin.subject} (${fin.size} members)${fin.announceOnly ? ' [Admins only]' : ''}\n${fin.description ? `Description: ${fin.description}` : ''}`.trimEnd();
    } else if (Array.isArray(fin.statuses)) extraSummary = `\n${JSON.stringify(fin.statuses)}`;
    else if (Array.isArray(fin.bots)) extraSummary = `\nBots (${fin.bots.length}): ${JSON.stringify(fin.bots).slice(0, 1000)}`;
    else if (Array.isArray(fin.communities) || Array.isArray(fin.channels)) extraSummary = `\n${JSON.stringify(fin.communities || fin.channels).slice(0, 1200)}`;
    else if (Array.isArray(fin.memories) || Array.isArray(fin.episodes) || (fin.jid === 'all' && Array.isArray(fin.messages))) {
      const memories = Array.isArray(fin.memories) ? fin.memories : [];
      const messages = Array.isArray(fin.messages) ? fin.messages : [];
      const episodes = Array.isArray(fin.episodes) ? fin.episodes : [];
      const triggers = Array.isArray(fin.triggers) ? fin.triggers : [];
      const totalHits = memories.length + messages.length + episodes.length + triggers.length;
      if (totalHits === 0) {
        const qLabel = String(result?.params?.query || '').trim();
        return qLabel
          ? `No cross-chat matches found for "${qLabel}".`
          : 'No matching memories, messages, episodes, or triggers found.';
      }
      const sections = [];
      if (memories.length) {
        sections.push(
          `Memories (${memories.length}):\n` + memories.slice(0, 8).map(m => {
            const loc = m.chatId ? ` [${m.chatId}]` : (m.scope ? ` [${m.scope}]` : '');
            return `- ${m.key || 'memory'}${loc}: ${String(m.content || '').slice(0, 220)}`;
          }).join('\n')
        );
      }
      if (messages.length) {
        sections.push(
          `Messages (${messages.length}):\n` + messages.slice(0, 8).map(m => {
            const chat = m.chatId ? `[${m.chatId}] ` : '';
            const who = m.senderName || m.senderId || 'user';
            return `- ${chat}${who}: ${String(m.content || '').slice(0, 200)}`;
          }).join('\n')
        );
      }
      if (episodes.length) {
        sections.push(
          `Episodes (${episodes.length}):\n` + episodes.slice(0, 5).map(e => {
            const chat = e.conversationId ? `[${e.conversationId}] ` : '';
            return `- ${chat}${String(e.goal || '').slice(0, 100)} -> ${String(e.outcome || '').slice(0, 160)}`;
          }).join('\n')
        );
      }
      if (triggers.length) {
        sections.push(
          `Triggers (${triggers.length}):\n` + triggers.slice(0, 5).map(tr => {
            const chat = tr.chatId ? `[${tr.chatId}] ` : '';
            return `- ${chat}${tr.name}: ${String(tr.description || tr.eventType || '').slice(0, 140)}`;
          }).join('\n')
        );
      }
      extraSummary = `\n${sections.join('\n\n')}`.slice(0, 2600);
    } else if (fin.code && lastOp !== 'send_text') extraSummary = `\nCode: ${fin.code}`;
    else if (fin.result && typeof fin.result === 'object') extraSummary = `\n${JSON.stringify(fin.result).slice(0, 1200)}`;
  }
  return `${baseText}${extraSummary}`;
}

export function inferScheduleExecution({ goal = '', actionType = 'auto', actionPayload = null, workspace = null } = {}) {
  const rawType = String(actionType || 'auto').trim().toLowerCase();
  const payload = actionPayload && typeof actionPayload === 'object' && !Array.isArray(actionPayload)
    ? actionPayload
    : null;
  if (!VALID_SCHEDULE_ACTION_TYPES.has(rawType)) {
    throw new TypeError(`Unsupported schedule actionType "${actionType}". Use auto, send_text, quick_action, operation, tool, or agent.`);
  }
  if (rawType !== 'auto') {
    return { actionType: rawType, actionPayload: payload };
  }
  const cleanGoal = String(goal || '').trim();
  if (cleanGoal.startsWith('/')) {
    const parsed = parseBotLaunchCommand(cleanGoal, workspace);
    if (parsed?.matched) {
      return {
        actionType: 'quick_action',
        actionPayload: {
          command: parsed.command,
          params: parsed.params || {},
          ...(payload || {})
        }
      };
    }
  }
  if (payload) {
    if (payload.command || payload.name || payload.slug) return { actionType: 'quick_action', actionPayload: payload };
    if (payload.operation) return { actionType: 'operation', actionPayload: payload };
    if (payload.tool) return { actionType: 'tool', actionPayload: payload };
    if (typeof payload.text === 'string' && payload.text.trim()) return { actionType: 'send_text', actionPayload: payload };
  }
  return { actionType: 'agent', actionPayload: payload };
}

export async function executeDirectWhatsAppTriggerAction({
  action,
  trigger,
  normalizedEvent,
  store,
  gateway,
  scheduler = null,
  updater = null,
  settings = null,
  logger = null,
  workspace = null,
  home = null,
  repoRoot = process.cwd(),
  capabilities = [],
  executeTool = null,
  deterministicStepCheck = null
} = {}) {
  if (!action || typeof action !== 'object') return { handled: false };
  const rawType = String(action.type || '').trim().toLowerCase();
  if (rawType === 'agent' || rawType === 'create_task') {
    return { handled: false, needsAgent: true };
  }

  const chatId = normalizedEvent?.chatId;
  const triggerMessageId = normalizedEvent?.id || null;
  if (rawType === 'send_text') {
    if (!gateway?.executeOperation || !chatId) return { handled: false };
    const text = String(action.text || '').trim().slice(0, 4000);
    if (!text) return { handled: false };
    const result = await gateway.executeOperation({
      operation: 'send_text',
      jid: chatId,
      text,
      mentions: Array.isArray(action.mentions) ? action.mentions : undefined,
      quotedMessageId: action.quotedMessageId || undefined,
      hidetag: action.hidetag ? true : undefined
    });
    return { handled: true, mode: 'fast_direct', actionType: 'send_text', result };
  }

  if (rawType === 'send_media') {
    if (!gateway?.executeOperation || !chatId) return { handled: false };
    const opArgs = {
      operation: 'send_media',
      jid: action.jid || chatId,
      ...(action.path ? { path: action.path } : {}),
      ...(action.mediaId ? { mediaId: action.mediaId } : {}),
      ...(action.mediaType ? { mediaType: action.mediaType } : {}),
      ...(action.kind ? { kind: action.kind } : {}),
      ...(action.caption !== undefined ? { caption: String(action.caption).slice(0, 2000) } : {}),
      ...(action.ptt !== undefined ? { ptt: Boolean(action.ptt) } : {}),
      ...(action.viewOnce !== undefined ? { viewOnce: Boolean(action.viewOnce) } : {}),
      ...(action.quotedMessageId ? { quotedMessageId: action.quotedMessageId } : {})
    };
    const result = await gateway.executeOperation(opArgs);
    return { handled: true, mode: 'fast_direct', actionType: 'send_media', result };
  }

  if (rawType === 'operation') {
    if (!gateway?.executeOperation || !chatId) return { handled: false };
    const op = String(action.operation || '').trim();
    if (isBlockedPairingOp(op)) {
      throw Object.assign(new Error(`Trigger operation "${op}" is blocked.`), { code: 'CAPABILITY_UNSUPPORTED' });
    }
    const { type: _omitType, ...rest } = action;
    const isRawStanzaOp = op === 'raw_query' || op === 'raw_node';
    const hasSocketTarget = (op === 'sendMessage' || op === 'relayMessage') && Array.isArray(action.socketArgs) && action.socketArgs[0];
    const opArgs = {
      ...rest,
      operation: op,
      ...(!isRawStanzaOp && !hasSocketTarget ? { jid: action.jid || action.target || action.targetJid || chatId } : {}),
      ...(!isRawStanzaOp && !hasSocketTarget
        ? (action.messageId !== undefined ? { messageId: action.messageId } : (triggerMessageId ? { messageId: triggerMessageId } : {}))
        : {})
    };
    const result = await gateway.executeOperation(opArgs);
    return { handled: true, mode: 'fast_direct', actionType: 'operation', result };
  }

  if (rawType === 'quick_action') {
    if (typeof executeTool !== 'function') {
      throw new Error('executeTool helper is required for quick_action triggers.');
    }
    const nameOrCommand = action.command || action.name || action.slug;
    if (!nameOrCommand) throw new Error('quick_action trigger requires command, name, or slug.');
    const params = action.params && typeof action.params === 'object' && !Array.isArray(action.params)
      ? action.params
      : {};
    const stepRunner = async (stepTool, stepArgs) => {
      if (typeof deterministicStepCheck === 'function') {
        const check = deterministicStepCheck(stepTool, stepArgs, {
          actorId: trigger.ownerActorId || 'local-owner',
          actorRole: 'owner',
          conversationId: chatId,
          goal: `Trigger ${trigger.name}: ${nameOrCommand}`
        });
        if (check && check.action !== 'proceed') {
          throw Object.assign(new Error(check.feedback || check.reason || 'Blocked by deterministic policy check.'), {
            code: check.code || 'ACTION_RETHINK_BLOCKED'
          });
        }
      }
      return executeTool(stepTool, stepArgs, {
        workspace,
        store,
        taskId: `trigger:${trigger.id}`,
        actorId: trigger.ownerActorId || 'local-owner',
        actorRole: 'owner',
        conversationId: chatId,
        gateway,
        scheduler,
        updater,
        settings,
        logger,
        home,
        repoRoot,
        capabilities,
        triggerMessageId
      });
    };
    const result = await runQuickAction({
      nameOrCommand,
      params,
      rawInput: action.command || undefined,
      workspace,
      store,
      taskId: `trigger:${trigger.id}:${triggerMessageId || randomUUID().slice(0, 8)}`,
      actorId: trigger.ownerActorId || 'local-owner',
      actorRole: 'owner',
      runtimeContext: {
        chatId,
        actorId: trigger.ownerActorId || 'local-owner',
        actorRole: 'owner',
        triggerMessageId,
        senderJid: normalizedEvent?.actorJid || undefined,
        senderNumber: normalizedEvent?.actorNumber || undefined,
        actorJid: normalizedEvent?.actorJid || undefined,
        actorNumber: normalizedEvent?.actorNumber || undefined,
        actorName: normalizedEvent?.actorName || undefined,
        action: normalizedEvent?.action || undefined,
        subject: normalizedEvent?.subject || undefined,
        eventType: normalizedEvent?.eventType || undefined,
        mediaKind: normalizedEvent?.mediaKind || undefined,
        text: normalizedEvent?.text || undefined
      },
      executeStep: stepRunner
    });
    if (action.replyResult && gateway?.executeOperation && chatId) {
      const summaryText = formatQuickActionSummary(result.command || String(nameOrCommand), result);
      await gateway.executeOperation({
        operation: 'send_text',
        jid: chatId,
        text: summaryText,
        ...(triggerMessageId ? { quotedMessageId: triggerMessageId } : {})
      });
    }
    logger?.route?.('Executed fast direct trigger quick action', {
      trigger: trigger.name,
      command: result.command,
      chat: chatId,
      ms: result.durationMs
    });
    return { handled: true, mode: 'fast_direct', actionType: 'quick_action', result };
  }

  if (rawType === 'tool') {
    if (typeof executeTool !== 'function') {
      throw new Error('executeTool helper is required for tool triggers.');
    }
    const toolName = String(action.tool || '').trim();
    if (!SAFE_DIRECT_TRIGGER_TOOLS.has(toolName)) {
      throw Object.assign(new Error(`Trigger tool "${toolName}" is not allowed in direct trigger execution.`), {
        code: 'CAPABILITY_UNSUPPORTED'
      });
    }
    const toolArgs = action.arguments && typeof action.arguments === 'object' && !Array.isArray(action.arguments)
      ? { ...action.arguments }
      : {};
    if (typeof deterministicStepCheck === 'function') {
      const check = deterministicStepCheck(toolName, toolArgs, {
        actorId: trigger.ownerActorId || 'local-owner',
        actorRole: 'owner',
        conversationId: chatId,
        goal: `Trigger ${trigger.name}: ${toolName}`
      });
      if (check && check.action !== 'proceed') {
        throw Object.assign(new Error(check.feedback || check.reason || 'Blocked by deterministic policy check.'), {
          code: check.code || 'ACTION_RETHINK_BLOCKED'
        });
      }
    }
    const result = await executeTool(toolName, toolArgs, {
      workspace,
      store,
      taskId: `trigger:${trigger.id}`,
      actorId: trigger.ownerActorId || 'local-owner',
      actorRole: 'owner',
      conversationId: chatId,
      gateway,
      scheduler,
      updater,
      settings,
      logger,
      home,
      repoRoot,
      capabilities,
      triggerMessageId
    });
    return { handled: true, mode: 'fast_direct', actionType: 'tool', result };
  }

  return { handled: false };
}

export async function executeFastQuickActionTask({
  taskId,
  task,
  directQuickAction,
  store,
  gateway = null,
  scheduler = null,
  updater = null,
  settings = null,
  logger = null,
  workspace,
  home = null,
  repoRoot = process.cwd(),
  capabilities = [],
  activeChildren = null,
  screeningContext = null,
  triggerMessageId = null,
  quotedMessageId = null,
  participants = null,
  onOutboundAction = null,
  enforceCurrentGroupPolicy = null,
  deterministicToolCheck = null,
  executeTool,
  toolsForRole,
  normalizeError,
  recordTaskMentions = null,
  recordTaskReplyOptions = null
} = {}) {
  const startedAt = Date.now();
  const isOwnerRole = ['owner', 'local-owner'].includes(task.actorRole);
  const roleTools = toolsForRole(task.actorRole);
  const allowedNames = new Set(roleTools.map(t => t.name));
  if (!allowedNames.has('quick_action')) {
    const err = Object.assign(new Error('Quick actions are not enabled for this sender.'), { code: 'ACCESS_DENIED' });
    store.failTask(taskId, err);
    return store.getTask(taskId);
  }

  store.updateTask(taskId, { status: 'running', controlSignal: 'none' });
  const stepId = randomUUID();
  const command = String(directQuickAction?.command || '').trim();
  if (!command.startsWith('/')) {
    const err = Object.assign(new Error('The configured quick-action command is invalid.'), { code: 'QUICK_ACTION_COMMAND_INVALID' });
    store.failTask(taskId, err);
    throw err;
  }

  const baseExecOpts = {
    workspace,
    store,
    taskId,
    actorId: task.actorId,
    actorRole: task.actorRole,
    conversationId: task.conversationId,
    memoryLinkOwnerActorId: isOwnerRole ? task.actorId : `whatsapp:${(store.getSetting?.('whatsapp.allowedNumbers') || [])[0] || ''}`,
    gateway,
    scheduler,
    updater,
    settings,
    logger,
    activeChildren,
    triggerMessageId,
    quotedMessageId,
    repoRoot,
    home,
    capabilities
  };

  const trackedMentions = new Set();
  const applyQuickActionStepSideEffects = (stepTool, stepArgs, stepRes) => {
    if (stepTool !== 'whatsapp_operation') return;
    if (['send_text', 'send_media', 'send_file', 'send_poll', 'send_location', 'forward_message', 'send_vcard', 'send_event', 'send_link_preview', 'send_call_button'].includes(stepArgs?.operation) && stepRes?.ok !== false) {
      const target = stepArgs?.jid || stepArgs?.target || stepArgs?.targetJid || stepRes?.jid || stepRes?.chatId || task.conversationId;
      onOutboundAction?.(target, { ...stepRes, operation: stepArgs?.operation, text: stepArgs?.text || stepArgs?.caption || '' });
    }
    if (Array.isArray(stepArgs?.mentions)) {
      stepArgs.mentions.forEach(m => trackedMentions.add(m));
    }
  };

  const quickActionStepRunner = async (stepTool, stepArgs, stepMeta = {}) => {
    enforceCurrentGroupPolicy?.();
    if (!allowedNames.has(stepTool)) {
      throw Object.assign(new Error(`Tool "${stepTool}" is not allowed for this sender role (${task.actorRole}).`), {
        code: 'CAPABILITY_UNSUPPORTED'
      });
    }
    if (typeof deterministicToolCheck === 'function') {
      const check = deterministicToolCheck(stepTool, stepArgs, {
        actorId: task.actorId,
        actorRole: task.actorRole,
        conversationId: task.conversationId,
        goal: task.goal,
        screeningContext
      });
      if (check && check.action !== 'proceed') {
        store.addTaskTrace({
          taskId,
          stepId,
          event: 'tool.rethink_blocked',
          details: { tool: stepTool, code: check.code || 'ACTION_RETHINK_BLOCKED', reason: check.reason, deterministic: true }
        });
        throw Object.assign(new Error(check.feedback || check.reason || 'Blocked by deterministic safety check.'), {
          code: check.code || 'ACTION_RETHINK_BLOCKED'
        });
      }
    }
    const stepRes = await executeTool(stepTool, stepArgs, {
      ...baseExecOpts,
      env: stepMeta?.env || process.env
    });
    applyQuickActionStepSideEffects(stepTool, stepArgs, stepRes);
    return stepRes;
  };

  try {
    enforceCurrentGroupPolicy?.();
    const qaArgs = { action: 'run', command, params: directQuickAction.params || {} };
    const qaResult = await executeTool('quick_action', qaArgs, {
      ...baseExecOpts,
      quickActionStepRunner
    });

    const summary = formatQuickActionSummary(command, qaResult);
    const mentionsList = [...trackedMentions];
    recordTaskMentions?.(taskId, mentionsList);
    recordTaskReplyOptions?.(taskId, { mentions: mentionsList, quotedMessageId: null });

    store.addTaskTrace({
      taskId,
      stepId,
      event: 'fast_dispatch.quick_action',
      details: {
        command,
        ok: Boolean(qaResult?.ok),
        steps: Array.isArray(qaResult?.steps) ? qaResult.steps.length : 0,
        durationMs: Date.now() - startedAt
      }
    });
    store.addTaskMessage({ taskId, role: 'assistant', content: summary });
    store.completeTask(taskId, summary, 'final');
    logger?.task?.(`Fast quick-action ${taskId.slice(0, 8)} completed`, {
      command,
      durationMs: Date.now() - startedAt
    });
    return store.getTask(taskId);
  } catch (rawError) {
    const error = rawError instanceof QuickActionError
      ? Object.assign(new Error(rawError.message), { code: rawError.code, details: rawError.details })
      : (typeof normalizeError === 'function' ? normalizeError(rawError) : rawError);
    logger?.error?.('TASK', `Fast quick-action ${taskId.slice(0, 8)} failed`, {
      command,
      code: error?.code || 'TASK_FAILED',
      message: error?.message
    });
    store.failTask(taskId, error);
    throw error;
  }
}

export async function executeFastScheduledAction({
  schedule,
  workspace = null,
  store = null,
  gateway = null,
  scheduler = null,
  updater = null,
  settings = null,
  logger = null,
  home = null,
  repoRoot = process.cwd(),
  capabilities = [],
  sendReply = null,
  executeTool = null,
  deterministicToolCheck = null
} = {}) {
  const { actionType, actionPayload } = inferScheduleExecution({
    goal: schedule.goal,
    actionType: schedule.actionType || 'auto',
    actionPayload: schedule.actionPayload || null,
    workspace
  });
  if (actionType === 'agent') return { handled: false, actionType: 'agent' };

  const chatId = schedule.conversationId;
  const actorId = schedule.ownerActorId || 'local-owner';
  const payload = actionPayload || {};

  if (actionType === 'send_text') {
    const text = String(payload.text || schedule.goal || '').trim();
    if (!text) throw new Error('Scheduled send_text task has empty message text.');
    if (chatId !== 'local-dashboard' && typeof sendReply === 'function') {
      const delivery = await sendReply(chatId, text, {
        dedupeKey: `scheduled:${schedule.id}:${schedule.nextRunAt}`,
        kind: 'scheduled'
      });
      if (delivery?.ok === false) throw new Error('The scheduled text could not be delivered to WhatsApp.');
    }
    return { handled: true, mode: 'fast_direct', actionType: 'send_text', text };
  }

  if (actionType === 'quick_action') {
    if (typeof executeTool !== 'function') throw new Error('executeTool is required for fast scheduled quick_action.');
    const targetCmd = payload.command || payload.name || payload.slug || schedule.goal;
    const stepRunner = async (stepTool, stepArgs) => {
      if (typeof deterministicToolCheck === 'function') {
        const check = deterministicToolCheck(stepTool, stepArgs, {
          actorId,
          actorRole: 'owner',
          conversationId: chatId,
          goal: schedule.goal
        });
        if (check && check.action !== 'proceed') {
          throw Object.assign(new Error(check.feedback || check.reason || 'Blocked by deterministic safety check.'), {
            code: check.code || 'ACTION_RETHINK_BLOCKED'
          });
        }
      }
      return executeTool(stepTool, stepArgs, {
        workspace,
        store,
        taskId: `schedule:${schedule.id}`,
        actorId,
        actorRole: 'owner',
        conversationId: chatId,
        gateway,
        scheduler,
        updater,
        settings,
        logger,
        home,
        repoRoot,
        capabilities
      });
    };
    const result = await runQuickAction({
      nameOrCommand: targetCmd,
      params: payload.params && typeof payload.params === 'object' ? payload.params : {},
      rawInput: typeof targetCmd === 'string' && targetCmd.startsWith('/') ? targetCmd : undefined,
      workspace,
      store,
      taskId: `schedule:${schedule.id}:${Date.now()}`,
      actorId,
      actorRole: 'owner',
      runtimeContext: { chatId, actorId, actorRole: 'owner' },
      executeStep: stepRunner
    });
    const summaryText = formatQuickActionSummary(result.command || String(targetCmd), result);
    if (!payload.silent && summaryText && chatId !== 'local-dashboard' && typeof sendReply === 'function') {
      await sendReply(chatId, summaryText, {
        dedupeKey: `scheduled:${schedule.id}:${schedule.nextRunAt}`,
        kind: 'scheduled'
      });
    }
    return { handled: true, mode: 'fast_direct', actionType: 'quick_action', result, text: summaryText };
  }

  if (actionType === 'operation') {
    if (typeof executeTool !== 'function') throw new Error('executeTool is required for fast scheduled operation.');
    const op = String(payload.operation || '').trim();
    if (isBlockedPairingOp(op)) {
      throw Object.assign(new Error(`Scheduled operation "${op}" is blocked.`), { code: 'CAPABILITY_UNSUPPORTED' });
    }
    const opArgs = { ...payload, operation: op, ...(payload.jid ? {} : (chatId && chatId !== 'local-dashboard' ? { jid: chatId } : {})) };
    if (typeof deterministicToolCheck === 'function') {
      const check = deterministicToolCheck('whatsapp_operation', opArgs, {
        actorId,
        actorRole: 'owner',
        conversationId: chatId,
        goal: schedule.goal
      });
      if (check && check.action !== 'proceed') {
        throw Object.assign(new Error(check.feedback || check.reason || 'Blocked by deterministic safety check.'), {
          code: check.code || 'ACTION_RETHINK_BLOCKED'
        });
      }
    }
    const result = await executeTool('whatsapp_operation', opArgs, {
      workspace,
      store,
      taskId: `schedule:${schedule.id}`,
      actorId,
      actorRole: 'owner',
      conversationId: chatId,
      gateway,
      scheduler,
      updater,
      settings,
      logger,
      home,
      repoRoot,
      capabilities
    });
    return { handled: true, mode: 'fast_direct', actionType: 'operation', result };
  }

  if (actionType === 'tool') {
    if (typeof executeTool !== 'function') throw new Error('executeTool is required for fast scheduled tool.');
    const toolName = String(payload.tool || '').trim();
    if (!toolName) throw new Error('Scheduled tool task requires actionPayload.tool.');
    const toolArgs = payload.arguments && typeof payload.arguments === 'object' ? { ...payload.arguments } : {};
    if (typeof deterministicToolCheck === 'function') {
      const check = deterministicToolCheck(toolName, toolArgs, {
        actorId,
        actorRole: 'owner',
        conversationId: chatId,
        goal: schedule.goal
      });
      if (check && check.action !== 'proceed') {
        throw Object.assign(new Error(check.feedback || check.reason || 'Blocked by deterministic safety check.'), {
          code: check.code || 'ACTION_RETHINK_BLOCKED'
        });
      }
    }
    const result = await executeTool(toolName, toolArgs, {
      workspace,
      store,
      taskId: `schedule:${schedule.id}`,
      actorId,
      actorRole: 'owner',
      conversationId: chatId,
      gateway,
      scheduler,
      updater,
      settings,
      logger,
      home,
      repoRoot,
      capabilities
    });
    return { handled: true, mode: 'fast_direct', actionType: 'tool', result };
  }

  return { handled: false, actionType: 'agent' };
}
