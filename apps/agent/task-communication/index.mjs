import {
  DEFAULT_COMM_POLICY,
  TASK_COMM_EVENTS,
  PAUSE_REASONS,
  ERROR_STATES,
  TaskAwarenessState,
  classifyPauseReason,
  classifyTaskError,
  computeDynamicEta,
  evaluateCommPolicy,
  formatEtaRange,
  sanitizeErrorForUser
} from './awareness.mjs';
import {
  buildRecipientContext,
  buildTaskCommBriefing,
  composeTaskUpdate,
  formatTaskCommPromptSection,
  validateModelUpdateHonesty
} from './intelligence.mjs';
import {
  DEFAULT_WHATSAPP_MAX_CHARS,
  TaskCommDeliveryQueue,
  splitMessageForWhatsApp
} from './delivery.mjs';

export {
  DEFAULT_COMM_POLICY,
  DEFAULT_WHATSAPP_MAX_CHARS,
  ERROR_STATES,
  PAUSE_REASONS,
  TASK_COMM_EVENTS,
  TaskAwarenessState,
  TaskCommDeliveryQueue,
  buildRecipientContext,
  buildTaskCommBriefing,
  classifyPauseReason,
  classifyTaskError,
  composeTaskUpdate,
  computeDynamicEta,
  evaluateCommPolicy,
  formatEtaRange,
  formatTaskCommPromptSection,
  sanitizeErrorForUser,
  splitMessageForWhatsApp,
  validateModelUpdateHonesty
};

/**
 * Shared Intelligent Task Communication & Progress Awareness Subsystem.
 * Strictly separates:
 *   1. Execution awareness (TaskAwarenessState, ETA, pause/error classification)
 *   2. EMMA's intelligence (model-mediated composition, recipient adaptation, honesty guards)
 *   3. Reliable delivery (durable TaskCommDeliveryQueue with splitting, dedupe, and retries)
 */
export class TaskCommunicationService {
  constructor({
    store = null,
    provider = null,
    deliverFn = null,
    policy = null,
    logger = null,
    completeFn = null
  } = {}) {
    this.store = store;
    this.provider = provider;
    this.completeFn = completeFn;
    this.logger = logger;
    this.policy = { ...DEFAULT_COMM_POLICY, ...(policy && typeof policy === 'object' ? policy : {}) };
    this.states = new Map();
    this.delivery = new TaskCommDeliveryQueue({
      store,
      deliverFn,
      maxAttempts: this.policy.maxDeliveryAttempts,
      logger
    });
  }

  setProvider(provider) {
    this.provider = provider;
  }

  setDeliverFn(deliverFn) {
    this.delivery.deliverFn = deliverFn;
  }

  setPolicy(patch = {}) {
    if (!patch || typeof patch !== 'object') return this.policy;
    this.policy = { ...this.policy, ...patch };
    this.delivery.maxAttempts = Math.max(1, Number(this.policy.maxDeliveryAttempts) || 4);
    for (const st of this.states.values()) {
      st.policy = { ...this.policy };
    }
    return this.policy;
  }

  getOrCreateState(taskOrId, fallback = {}) {
    const taskObj = taskOrId && typeof taskOrId === 'object' ? taskOrId : null;
    const taskId = taskObj ? taskObj.id : String(taskOrId || '');
    if (!taskId) throw new Error('TaskCommunicationService requires a taskId.');

    const existing = this.states.get(taskId);
    if (existing) {
      if (taskObj?.status && existing.executionStatus !== taskObj.status) {
        existing.executionStatus = taskObj.status;
      }
      if (taskObj?.taskState && existing.taskState !== taskObj.taskState) {
        existing.taskState = taskObj.taskState;
      }
      return existing;
    }

    const storedTask = taskObj || (this.store?.getTask ? this.store.getTask(taskId) : null);
    const savedRaw = storedTask?.checkpoint?.communicationAwareness || fallback?.checkpoint?.communicationAwareness || null;
    const state = TaskAwarenessState.hydrate(savedRaw, {
      taskId,
      conversationId: storedTask?.conversationId || fallback.conversationId || null,
      actorId: storedTask?.actorId || fallback.actorId || null,
      actorRole: storedTask?.actorRole || fallback.actorRole || 'participant',
      originalGoal: storedTask?.goal || fallback.originalGoal || '',
      executionStatus: storedTask?.status || fallback.executionStatus || 'running',
      taskState: storedTask?.taskState || fallback.taskState || null,
      createdAt: storedTask?.createdAt || fallback.createdAt || null,
      policy: this.policy
    });

    if (!state.recipientProfile) {
      state.recipientProfile = buildRecipientContext({
        actorId: state.actorId,
        actorRole: state.actorRole,
        conversationId: state.conversationId,
        store: this.store
      });
    }

    this.states.set(taskId, state);
    return state;
  }

  persistState(taskId) {
    const state = this.states.get(String(taskId));
    if (!state || !this.store?.checkpointTask) return null;
    try {
      return this.store.checkpointTask(state.taskId, {
        communicationAwareness: state.serialize()
      });
    } catch {
      return null;
    }
  }

  forgetState(taskId) {
    this.states.delete(String(taskId));
  }

  getPromptSection(taskId) {
    const state = this.states.get(String(taskId));
    if (!state) return '';
    return formatTaskCommPromptSection(state, state.recipientProfile);
  }

  /**
   * Records a factual execution event and optionally routes it through EMMA's
   * model-mediated intelligence + reliable delivery pipeline.
   */
  async handleEvent({
    taskId,
    task = null,
    eventType,
    summary = '',
    data = {},
    meaningful = false,
    quietAction = false,
    quoteMessageId = null,
    explicitModelUpdate = false,
    deliver = true,
    allowVoice = false,
    channel = 'whatsapp',
    completeFn = null,
    nowMs = Date.now()
  } = {}) {
    const state = this.getOrCreateState(task || taskId);
    const entry = state.recordEvent({ type: eventType, summary, data, meaningful });
    this.persistState(state.taskId);

    const decision = evaluateCommPolicy({
      state,
      eventType,
      nowMs,
      explicitModelUpdate,
      quietAction,
      policyOverride: this.policy
    });

    if (!decision.shouldConsider) {
      return { handled: true, communicated: false, policyReason: decision.reason, event: entry };
    }

    // Refresh recipient context lightly in case memories/conversation changed.
    state.recipientProfile = buildRecipientContext({
      actorId: state.actorId,
      actorRole: state.actorRole,
      conversationId: state.conversationId,
      store: this.store
    });

    const composed = await composeTaskUpdate({
      provider: this.provider,
      completeFn: completeFn || this.completeFn,
      state,
      eventType,
      eventSummary: summary,
      eventData: data,
      recipient: state.recipientProfile,
      allowSuppress: decision.allowSuppress,
      allowVoice
    });

    if (!composed.shouldSend || !composed.text) {
      return { handled: true, communicated: false, policyReason: decision.reason, modelReason: composed.reason, event: entry, composed };
    }

    let deliveryResult = null;
    if (deliver && state.conversationId && typeof this.delivery.deliverFn === 'function') {
      deliveryResult = await this.delivery.deliver({
        taskId: state.taskId,
        conversationId: state.conversationId,
        channel,
        eventType,
        eventId: entry.id,
        text: composed.text,
        quoteMessageId,
        dedupeKey: `taskcomm:${state.taskId}:${eventType}:${entry.id}`,
        metadata: {
          modelMediated: composed.modelMediated,
          recipientAdapted: Boolean(composed.recipientAdapted),
          etaSnapshot: composed.etaSnapshot || null
        }
      });
    }

    state.recordUserFacingUpdate({
      text: composed.text,
      eventType,
      eventId: entry.id,
      delivery: composed.delivery,
      messageId: deliveryResult?.messageIds?.[0] || null
    });
    this.persistState(state.taskId);

    return {
      handled: true,
      communicated: true,
      text: composed.text,
      composed,
      deliveryResult,
      event: entry
    };
  }

  async flushPendingDeliveries(opts = {}) {
    return this.delivery.flushPending(opts);
  }
}
