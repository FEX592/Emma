const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9][a-z0-9-]+\.(?:com|net|org|io|co|me|ly|app|dev)(?:\/\S*)?/i;
export const GLOBAL_TRIGGER_SCOPE = '*';

function valueAt(event, path) {
  if (path === '$' || path === '') return event;
  return String(path).split('.').reduce((value, key) => value == null ? undefined : value[key], event);
}

function conditionMatches(condition, event) {
  if (!condition || typeof condition !== 'object') return true;
  const actual = valueAt(event, condition.path || condition.field || '');
  if (condition.exists !== undefined && (Boolean(actual !== undefined && actual !== null) !== Boolean(condition.exists))) return false;
  if (condition.regex !== undefined) {
    try { if (!new RegExp(String(condition.regex), condition.flags || 'i').test(String(actual ?? ''))) return false; } catch { return false; }
  }
  if (condition.notRegex !== undefined) {
    try { if (new RegExp(String(condition.notRegex), condition.flags || 'i').test(String(actual ?? ''))) return false; } catch { return false; }
  }
  if (condition.contains !== undefined && !String(actual ?? '').toLowerCase().includes(String(condition.contains).toLowerCase())) return false;
  if (condition.notContains !== undefined && String(actual ?? '').toLowerCase().includes(String(condition.notContains).toLowerCase())) return false;
  if (condition.in !== undefined && Array.isArray(condition.in) && !condition.in.map(String).includes(String(actual))) return false;
  if (condition.notIn !== undefined && Array.isArray(condition.notIn) && condition.notIn.map(String).includes(String(actual))) return false;
  if ((condition.equals !== undefined || condition.value !== undefined) && String(actual ?? '') !== String(condition.equals ?? condition.value)) return false;
  if (condition.notEquals !== undefined && String(actual ?? '') === String(condition.notEquals)) return false;
  return true;
}

export function normalizeTriggerEvent({ message = null, inboundEvent = null, storedEvent = null } = {}) {
  const source = message || inboundEvent || storedEvent || {};
  const meta = source.meta || {};
  const event = inboundEvent || storedEvent || {};
  const chatId = source.chatId || event.chatId || null;
  const isGroup = Boolean(chatId && String(chatId).endsWith('@g.us'));
  const chatType = event.chatType || (
    isGroup ? 'group'
      : (chatId === 'status@broadcast' ? 'broadcast'
        : (String(chatId || '').endsWith('@newsletter') ? 'newsletter' : (chatId ? 'dm' : 'system')))
  );
  const actorJid = source.senderJid || event.actorJid || null;
  const actorNumber = event.actorNumber || (typeof actorJid === 'string' ? actorJid.split('@')[0].split(':')[0].replace(/^\+/, '') : null);
  const text = String(source.text || event.summary || event.data?.text || '');
  return {
    id: source.messageId || event.eventId || event.id || null,
    eventType: event.event || event.eventType || meta.socketEvent || 'messages.upsert',
    socketEvent: event.socketEvent || meta.socketEvent || 'messages.upsert',
    protocolType: event.protocolType || meta.protocolType || source.rawType || '',
    operation: event.operation || '',
    action: event.action || '',
    subject: event.subject || '',
    chatId,
    chatType,
    isGroup,
    isDm: chatType === 'dm',
    actorJid,
    actorNumber,
    actorName: meta.pushName || event.actorName || '',
    text,
    mediaKind: meta.mediaKind || event.data?.mediaKind || (meta.isMediaOnly ? 'other' : (text ? 'text' : 'other')),
    rawType: source.rawType || event.data?.rawType || '',
    fromSelf: Boolean(source.fromMe || source.key?.fromMe || meta.fromSelf || event.fromSelf),
    data: { ...event, ...(source && typeof source === 'object' ? source : {}) }
  };
}

export function triggerMatches(trigger, event) {
  if (!trigger?.enabled || !event || event.fromSelf) return false;
  const type = String(trigger.eventType || '*').toLowerCase();
  const actualTypes = [event.eventType, event.socketEvent, event.protocolType].filter(Boolean).map(v => String(v).toLowerCase());
  if (type !== '*' && !actualTypes.includes(type) && !(type.endsWith('*') && actualTypes.some(v => v.startsWith(type.slice(0, -1))))) return false;
  const conditions = Array.isArray(trigger.conditions) ? trigger.conditions : [];
  return conditions.every(condition => conditionMatches(condition, event));
}

export function makeAntilinkTrigger() {
  return {
    eventType: 'messages.upsert',
    conditions: [{ path: 'text', regex: URL_RE.source, flags: 'i' }],
    actions: [
      { type: 'operation', operation: 'delete_message', messageId: '{{messageId}}' },
      { type: 'send_text', text: 'Links are not allowed here.', quotedMessageId: '{{messageId}}' }
    ],
    bypassAgent: true,
    description: 'Delete messages containing links and warn the sender.'
  };
}

export function resolveTriggerTemplates(value, event) {
  if (Array.isArray(value)) return value.map(item => resolveTriggerTemplates(item, event));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveTriggerTemplates(item, event)]));
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path) => String(valueAt(event, path) ?? ''));
}

export { URL_RE };
