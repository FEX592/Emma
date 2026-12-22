const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9][a-z0-9-]+\.(?:com|net|org|io|co|me|ly|app|dev)(?:\/\S*)?/i;
export const GLOBAL_TRIGGER_SCOPE = '*';

const COMPILED_CACHE = new WeakMap();

function valueAtParts(event, parts) {
  if (!parts || parts.length === 0) return event;
  let value = event;
  for (let i = 0; i < parts.length; i += 1) {
    if (value == null) return undefined;
    value = value[parts[i]];
  }
  return value;
}

function valueAt(event, path) {
  if (path === '$' || path === '') return event;
  return valueAtParts(event, String(path).split('.'));
}

function compileSingleCondition(condition) {
  if (!condition || typeof condition !== 'object') {
    return () => true;
  }
  const rawPath = condition.path || condition.field || '';
  const pathParts = (rawPath === '$' || rawPath === '') ? [] : String(rawPath).split('.');
  const hasExists = condition.exists !== undefined;
  const expectedExists = Boolean(condition.exists);

  let posRe = null;
  let posInvalid = false;
  if (condition.regex !== undefined) {
    try { posRe = new RegExp(String(condition.regex), condition.flags || 'i'); }
    catch { posInvalid = true; }
  }

  let negRe = null;
  let negInvalid = false;
  if (condition.notRegex !== undefined) {
    try { negRe = new RegExp(String(condition.notRegex), condition.flags || 'i'); }
    catch { negInvalid = true; }
  }

  const containsNeedle = condition.contains !== undefined ? String(condition.contains).toLowerCase() : null;
  const notContainsNeedle = condition.notContains !== undefined ? String(condition.notContains).toLowerCase() : null;
  const inSet = condition.in !== undefined && Array.isArray(condition.in) ? new Set(condition.in.map(String)) : null;
  const notInSet = condition.notIn !== undefined && Array.isArray(condition.notIn) ? new Set(condition.notIn.map(String)) : null;
  const hasEquals = condition.equals !== undefined || condition.value !== undefined;
  const expectedEquals = hasEquals ? String(condition.equals ?? condition.value) : null;
  const hasNotEquals = condition.notEquals !== undefined;
  const expectedNotEquals = hasNotEquals ? String(condition.notEquals) : null;

  return event => {
    if (posInvalid || negInvalid) return false;
    const actual = valueAtParts(event, pathParts);
    if (hasExists && (Boolean(actual !== undefined && actual !== null) !== expectedExists)) return false;
    if (posRe) {
      posRe.lastIndex = 0;
      if (!posRe.test(String(actual ?? ''))) return false;
    }
    if (negRe) {
      negRe.lastIndex = 0;
      if (negRe.test(String(actual ?? ''))) return false;
    }
    if (containsNeedle !== null && !String(actual ?? '').toLowerCase().includes(containsNeedle)) return false;
    if (notContainsNeedle !== null && String(actual ?? '').toLowerCase().includes(notContainsNeedle)) return false;
    if (inSet && !inSet.has(String(actual))) return false;
    if (notInSet && notInSet.has(String(actual))) return false;
    if (hasEquals && String(actual ?? '') !== expectedEquals) return false;
    if (hasNotEquals && String(actual ?? '') === expectedNotEquals) return false;
    return true;
  };
}

export function compileWhatsAppTrigger(trigger) {
  if (!trigger || typeof trigger !== 'object') return null;
  const type = String(trigger.eventType || '*').toLowerCase();
  const isWildcard = type === '*';
  const isPrefixWildcard = !isWildcard && type.endsWith('*');
  const prefix = isPrefixWildcard ? type.slice(0, -1) : '';
  const conditions = Array.isArray(trigger.conditions) ? trigger.conditions : [];
  const compiledPredicates = conditions.map(compileSingleCondition);
  return {
    type,
    isWildcard,
    isPrefixWildcard,
    prefix,
    conditionsRef: trigger.conditions,
    eventTypeRef: trigger.eventType,
    match(event) {
      if (!isWildcard) {
        const e1 = event.eventType ? String(event.eventType).toLowerCase() : '';
        const e2 = event.socketEvent ? String(event.socketEvent).toLowerCase() : '';
        const e3 = event.protocolType ? String(event.protocolType).toLowerCase() : '';
        if (isPrefixWildcard) {
          if (!(e1 && e1.startsWith(prefix)) && !(e2 && e2.startsWith(prefix)) && !(e3 && e3.startsWith(prefix))) {
            return false;
          }
        } else if (e1 !== type && e2 !== type && e3 !== type) {
          return false;
        }
      }
      for (let i = 0; i < compiledPredicates.length; i += 1) {
        if (!compiledPredicates[i](event)) return false;
      }
      return true;
    }
  };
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
  let compiled = COMPILED_CACHE.get(trigger);
  if (!compiled || compiled.conditionsRef !== trigger.conditions || compiled.eventTypeRef !== trigger.eventType) {
    compiled = compileWhatsAppTrigger(trigger);
    if (compiled) COMPILED_CACHE.set(trigger, compiled);
  }
  return compiled ? compiled.match(event) : false;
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
    bypassReadMode: true,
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
