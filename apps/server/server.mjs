import { createServer as httpCreateServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PairingCoordinator } from '../gateway/pairing.mjs';
import { BaileysAdapter } from '../gateway/baileys.mjs';
import { Store } from './lib/store.mjs';
import { redact, safeError, newSessionSecret, cookieValue, constantTimeEqual } from './lib/security.mjs';
import { recoverStoredSettings, validateSettings } from './lib/settings.mjs';
import { SECRET_KEYS, secretStatuses, setSecret, unsetSecret } from './lib/env.mjs';
import { AgentRuntime } from '../agent/engine.mjs';

const TYPES = { '.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml' };
const MAX_BODY = 16 * 1024;
const MAX_ALLOWED_NUMBERS = 50;

function resolveHomePath(value) {
  const home = resolve(process.env.HOME || '.');
  return resolve(String(value).replace(/^\$HOME(?=\/|$)/, home).replace(/^~(?=\/|$)/, home));
}

function phoneNumberFromJid(jid) {
  if (typeof jid !== 'string') return null;
  const [user, domain, ...rest] = jid.split('@');
  if (rest.length || !['s.whatsapp.net', 'c.us'].includes(domain)) return null;
  const number = user.split(':')[0];
  return /^[1-9]\d{7,14}$/.test(number) ? number : null;
}

function isGroupJid(jid) { return typeof jid === 'string' && /^\d+-\d+@g\.us$/.test(jid); }

function chatAccessPolicy(store) {
  const policy = store.getSetting('whatsapp.chatAccess') || {};
  return {
    directNumbers: Array.isArray(policy.directNumbers) ? policy.directNumbers : [],
    groupJids: Array.isArray(policy.groupJids) ? policy.groupJids : []
  };
}

function isAccessPolicyRequest(text) {
  const value = String(text || '');
  return /\b(?:private|allow|enable|add|remove|block|disable|grant|revoke|restrict|authorize|authorized|access|manage|let|talk|chat|reply|respond|join|turn\s+on|switch\s+to|set\s+up)\b/i.test(value)
    && /\b(?:group|groups|number|contact|people|person|chat|chats|privacy|private)\b/i.test(value);
}

function isAuthorizedChat({ senderNumber, chatId, text = '', ownerNumbers, policy, forReply = false }) {
  if (!senderNumber) return false;
  const chatNumber = phoneNumberFromJid(chatId);
  if (chatNumber === senderNumber) return ownerNumbers.includes(senderNumber) || policy.directNumbers.includes(senderNumber);
  if (!isGroupJid(chatId)) return false;
  return policy.groupJids.includes(chatId) || (!forReply && ownerNumbers.includes(senderNumber) && isAccessPolicyRequest(text));
}

function isReplyDestination({ senderNumber, chatId }) {
  if (!senderNumber) return false;
  const chatNumber = phoneNumberFromJid(chatId);
  return chatNumber === senderNumber || isGroupJid(chatId);
}

function validateAllowedNumbers(input) {
  if (!Array.isArray(input) || input.length > MAX_ALLOWED_NUMBERS) throw new TypeError(`Provide up to ${MAX_ALLOWED_NUMBERS} WhatsApp phone numbers.`);
  const numbers = input.map(value => typeof value === 'string' ? value.trim() : '');
  if (numbers.some(value => !/^\+?[1-9]\d{7,14}$/.test(value))) throw new TypeError('Each allowed number must include its country code and contain 8–15 digits.');
  return [...new Set(numbers.map(value => value.replace(/^\+/, '')))];
}

function formatFailureDetails(d = {}) {
  const parts = [];
  if (d.status) parts.push(`HTTP ${d.status}`);
  if (d.tool) parts.push(`tool ${d.tool}`);
  if (d.requiredRole) parts.push(`needs ${d.requiredRole} role (this chat: ${d.actorRole || 'unknown-user'})`);
  if (d.networkError) parts.push(`network error ${d.networkError}`);
  if (d.endpoint) parts.push(`URL ${d.endpoint}`);
  if (d.model) parts.push(`model ${d.model}`);
  if (d.timeoutMs) parts.push(`timeout ${d.timeoutMs} ms`);
  if (d.providerDetail && d.providerDetail !== 'no provider error detail was returned') parts.push(`provider said: ${d.providerDetail}`);
  else if (d.status) parts.push('provider sent no error text');
  return parts.join(' · ').slice(0, 500);
}

function agentFailureReply(errorCode, taskId, failureDetails = {}) {
  const details = {
    PROVIDER_NOT_CONFIGURED: 'No model provider API key is configured. Add the required key in the EMMA dashboard.',
    PROVIDER_ENDPOINT_NOT_CONFIGURED: 'The custom model provider endpoint is missing. Configure the endpoint in the EMMA dashboard.',
    PROVIDER_AUTH_FAILED: 'The model provider rejected the API key. Check the configured key and provider account.',
    PROVIDER_MODEL_UNAVAILABLE: 'The configured model is unavailable for this provider account. Use an ID returned by the provider’s own model list, not only the public catalog.',
    PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND: 'The configured provider route or model ID was not found. Check that the endpoint is the provider’s OpenAI-compatible /v1/chat/completions route and that the model ID exactly matches a model available to this API key.',
    PROVIDER_QUOTA_OR_PAYMENT: 'The model provider reported a quota or payment problem. Check the provider account and billing status.',
    PROVIDER_BAD_REQUEST: 'The model provider rejected the request. Check the selected model and endpoint settings.',
    WORKSPACE_ACCESS_DENIED: 'That path leaves the configured ~/emma project root. Keep file operations inside that root.',
    WORKSPACE_SYMLINK_DENIED: 'That file path uses a symlink, which is not allowed inside the agent root.',
    COMMAND_SANDBOX_UNAVAILABLE: 'The root-confined command sandbox is unavailable. EMMA did not run the command; install bubblewrap and enable Linux user namespaces.',
    COMMAND_INVALID: 'EMMA received an invalid or oversized command request and did not run it.',
    COMMAND_TIMEOUT_INVALID: 'The requested command timeout is outside the supported range.',
    WHATSAPP_ACCESS_INVALID: 'That access-policy change was invalid. Use a country code and 8–15 digits for each direct contact.',
    WHATSAPP_GROUP_CONTEXT_REQUIRED: 'To enable or remove a group, an owner must ask from inside that exact group.',
    OWNER_CONTROL_REQUIRED: 'Only a phone number configured as an agent owner may change WhatsApp access.',
    CAPABILITY_UNSUPPORTED: 'The model asked for a tool EMMA does not have. Try rephrasing the request.',
    MODEL_PROPOSAL_INVALID: 'The model returned a response EMMA could not use. Try again, or choose a different model.',
    STEP_LIMIT_REACHED: 'The task used up its allowed number of steps before finishing. Try a smaller request.',
    PROVIDER_UNREACHABLE: 'EMMA could not connect to the model provider. Check the endpoint host, your internet connection and DNS.',
    PROVIDER_TIMEOUT: 'The model provider did not respond before the timeout. Check connectivity or increase the request timeout.',
    PROVIDER_TRANSIENT: 'The model provider is temporarily unavailable. Check its status and try again shortly.',
    MODEL_RESPONSE_INVALID: 'The model provider returned an unsupported response. Check the selected model and endpoint compatibility.',
    PROVIDER_RESPONSE_INVALID: 'EMMA could not read the model provider response. Check the endpoint and provider compatibility.'
  }[errorCode] || `EMMA stopped because of an internal agent error (${errorCode || 'UNKNOWN_ERROR'}).`;
  const facts = formatFailureDetails(failureDetails);
  return `I could not complete that request. Problem: ${details}${facts ? ` Details: ${facts}.` : ''} Reference: ${String(taskId).slice(0, 8)}.`;
}

function send(res, code, body, headers = {}) {
  const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=(), microphone=(), geolocation=()', ...headers });
  res.end(data);
}

async function bodyJson(req) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Request body is too large.'), { status: 413, code: 'BODY_TOO_LARGE' });
    parts.push(part);
  }
  if (size === 0) return {};
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw Object.assign(new Error('Expected application/json.'), { status: 415, code: 'CONTENT_TYPE_REQUIRED' });
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw Object.assign(new Error('Malformed JSON.'), { status: 400, code: 'INVALID_JSON' }); }
}

function getRequestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${proto}://${host}`;
}

export async function createApp({ home, agentRoot = null, publicDir = resolve('public'), host = '127.0.0.1', port = 3000, allowRemote = false, adapter, agentProvider = null, store: providedStore } = {}) {
  const remote = !['127.0.0.1', '::1', 'localhost'].includes(host);
  if (remote && !allowRemote) throw new Error('Non-loopback bind refused. Set EMMA_ALLOW_REMOTE=1 only behind trusted authentication and TLS.');
  const actualHome = home || process.env.EMMA_HOME || resolve(process.env.HOME || '.', '.emma');
  const actualAgentRoot = agentRoot ? resolveHomePath(agentRoot) : process.env.EMMA_AGENT_ROOT ? resolveHomePath(process.env.EMMA_AGENT_ROOT) : home ? resolve(actualHome, 'workspace') : resolve('/');
  const store = providedStore || await new Store(resolve(actualHome, 'data', 'emma.sqlite')).open();
  let agent;
  const sendSafeReply = async (chatId, text, correlationId) => {
    try {
      if (selectedAdapter.sendTextWithTyping) await selectedAdapter.sendTextWithTyping(chatId, text);
      else await selectedAdapter.sendText(chatId, text);
    } catch (error) {
      store.diagnostic({ level: 'error', code: error.code || 'WHATSAPP_REPLY_FAILED', summary: 'The agent result was ready, but WhatsApp could not send the reply.', correlationId });
    }
  };
  const handleInbound = async message => {
    const senderNumber = phoneNumberFromJid(message?.senderJid);
    if (!agent || !selectedAdapter?.sendText) return;
    const initialOwnerNumbers = store.getSetting('whatsapp.allowedNumbers') || [];
    const mayStartAgentTask = isAuthorizedChat({ senderNumber, chatId: message?.chatId, text: message?.text, ownerNumbers: initialOwnerNumbers, policy: chatAccessPolicy(store) });
    let screening;
    try {
      screening = await agent.screenInboundMessage({ text: message?.text, isGroup: isGroupJid(message?.chatId), mayStartAgentTask });
    } catch (error) {
      store.diagnostic({ level: 'warn', code: error.code || 'WHATSAPP_SCREENING_FAILED', summary: 'The inbound WhatsApp message could not be screened by the model; no reply was sent.', correlationId: message?.messageId, details: { retryable: Boolean(error.retryable) } });
      return;
    }
    if (!screening?.shouldReply) return;
    const ownerNumbers = store.getSetting('whatsapp.allowedNumbers') || [];
    const accessPolicy = chatAccessPolicy(store);
    const authorizedNow = isAuthorizedChat({ senderNumber, chatId: message?.chatId, text: message?.text, ownerNumbers, policy: accessPolicy });
    if (!authorizedNow) {
      if (screening.reply && isReplyDestination({ senderNumber, chatId: message?.chatId })) await sendSafeReply(message.chatId, screening.reply, message.messageId);
      return;
    }
    try { await selectedAdapter.sendTyping?.(message.chatId, 'composing'); }
    catch (error) { store.diagnostic({ level: 'warn', code: error.code || 'WHATSAPP_TYPING_FAILED', summary: 'The agent could not start the WhatsApp typing indicator.', correlationId: message.messageId }); }
    let progressCount = 0;
    let lastProgressAt = 0;
    const task = await agent.createTask({
      goal: message.text,
      actorId: `whatsapp:${senderNumber}`,
      actorRole: ownerNumbers.includes(senderNumber) ? 'owner' : 'unknown-user',
      conversationId: message.chatId,
      initialMessage: { role: 'user', content: message.text },
      onProgress: async (text, taskId) => {
        const now = Date.now();
        if (progressCount >= 3 || now - lastProgressAt < 8_000) return;
        if (!isAuthorizedChat({ senderNumber, chatId: message.chatId, ownerNumbers: store.getSetting('whatsapp.allowedNumbers') || [], policy: chatAccessPolicy(store), forReply: true })) return;
        progressCount += 1;
        lastProgressAt = now;
        await sendSafeReply(message.chatId, `Update: ${text}`, taskId);
      }
    });
    const deadline = Date.now() + 300_000;
    while (Date.now() < deadline) {
      const current = store.getTask(task.id);
      if (current?.status === 'completed') {
        if (isAuthorizedChat({ senderNumber, chatId: message.chatId, ownerNumbers: store.getSetting('whatsapp.allowedNumbers') || [], policy: chatAccessPolicy(store), forReply: true })) await sendSafeReply(message.chatId, current.result, task.id);
        else store.diagnostic({ level: 'warn', code: 'WHATSAPP_REPLY_WITHHELD', summary: 'Agent reply withheld because the sender or chat no longer has access.', correlationId: task.id });
        return;
      }
      if (current?.status === 'failed') {
        const failure = store.getTaskFailure(task.id);
        store.diagnostic({ level: 'error', code: current.errorCode || 'WHATSAPP_AGENT_FAILED', summary: `Agent task failed before a WhatsApp reply could be sent${failure?.message ? `: ${failure.message}` : '.'}`, correlationId: task.id, details: failure?.details || {} });
        const fallbackReply = agentFailureReply(current.errorCode, task.id, failure?.details);
        const reply = await agent.explainFailure(fallbackReply, current.errorCode);
        if (isAuthorizedChat({ senderNumber, chatId: message.chatId, ownerNumbers: store.getSetting('whatsapp.allowedNumbers') || [], policy: chatAccessPolicy(store), forReply: true })) await sendSafeReply(message.chatId, reply, task.id);
        else store.diagnostic({ level: 'warn', code: 'WHATSAPP_REPLY_WITHHELD', summary: 'Agent failure reply withheld because the sender or chat no longer has access.', correlationId: task.id });
        return;
      }
      await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
    }
    store.diagnostic({ level: 'warn', code: 'WHATSAPP_AGENT_TIMEOUT', summary: 'An inbound WhatsApp task exceeded the response wait limit.', correlationId: task.id });
    if (isAuthorizedChat({ senderNumber, chatId: message.chatId, ownerNumbers: store.getSetting('whatsapp.allowedNumbers') || [], policy: chatAccessPolicy(store), forReply: true })) await sendSafeReply(message.chatId, 'I am still working on that request, but it is taking longer than expected. Please try again later.', task.id);
  };
  const onGatewayState = snapshot => {
    if (!snapshot?.state || !['unpaired', 'reconnecting', 'paired', 'logged_out', 'failed'].includes(snapshot.state)) return;
    store.setPairing({ state: snapshot.state, mode: snapshot.adapter, sessionHint: snapshot.state === 'paired' ? 'Live WhatsApp session connected.' : null, lastErrorCode: snapshot.lastErrorCode || null });
  };
  if (process.env.EMMA_WHATSAPP_MODE && process.env.EMMA_WHATSAPP_MODE !== 'live') throw new Error('Unsupported EMMA_WHATSAPP_MODE; remove it and use the live WhatsApp adapter.');
  const selectedAdapter = adapter || new BaileysAdapter({ home: actualHome, onMessage: message => handleInbound(message), onState: onGatewayState });
  if (!selectedAdapter.liveIntegration) throw new Error('A live WhatsApp adapter is required.');
  if (selectedAdapter.liveIntegration && selectedAdapter.onMessage !== undefined) selectedAdapter.onMessage = message => handleInbound(message);
  if (selectedAdapter.liveIntegration && selectedAdapter.onState !== undefined) selectedAdapter.onState = onGatewayState;
  const pairing = new PairingCoordinator({ store, adapter: selectedAdapter });
  if (selectedAdapter.initialize) await selectedAdapter.initialize();
  if (selectedAdapter.state?.().state === 'paired' && store.getPairing().state !== 'paired') store.setPairing({ state: 'paired', mode: selectedAdapter.kind, sessionHint: 'Saved WhatsApp session loaded.' });
  const localSession = newSessionSecret();
  const envFile = resolve(actualHome, '.env');
  const configuredSettings = store.getSettings();
  const recoveredSettings = recoverStoredSettings(configuredSettings.runtime);
  let settings = recoveredSettings.settings;
  if (recoveredSettings.recovered) {
    const updatedAt = new Date().toISOString();
    store.setSetting('runtime', settings);
    store.setSetting('runtimeUpdatedAt', updatedAt);
    store.diagnostic({ level: 'warn', code: 'UNSUPPORTED_PROVIDER_RESET', summary: 'Saved settings selected a provider that is no longer implemented. Runtime settings were reset to the OpenAI default; configure a supported provider to use the agent.' });
    store.audit({ action: 'settings.unsupported-provider-reset', details: { provider: 'unsupported', resetTo: settings.provider } });
  }
  agent = new AgentRuntime({ store, settings, workspace: actualAgentRoot, provider: agentProvider });
  const server = httpCreateServer(async (req, res) => {
    const correlationId = randomUUID();
    try {
      const origin = getRequestOrigin(req);
      const url = new URL(req.url || '/', origin);
      const isApi = url.pathname.startsWith('/api/');
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (req.headers.origin !== origin) return send(res, 403, { error: { code: 'ORIGIN_REJECTED', summary: 'Cross-origin request rejected.' } });
        const cookie = cookieValue(req.headers.cookie, 'emma.local');
        if (!constantTimeEqual(cookie, localSession)) return send(res, 403, { error: { code: 'LOCAL_SESSION_REQUIRED', summary: 'Reload the local dashboard to establish a local session.' } });
      }
      if (isApi && req.method === 'GET' && url.pathname !== '/api/health') {
        const cookie = cookieValue(req.headers.cookie, 'emma.local');
        if (!constantTimeEqual(cookie, localSession)) return send(res, 403, { error: { code: 'LOCAL_SESSION_REQUIRED', summary: 'Open the dashboard first.' } });
      }
      if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, service: 'emma-control-plane', version: '0.1.0', storage: 'sqlite', pairingAdapter: pairing.adapter.kind, liveIntegration: Boolean(pairing.adapter.liveIntegration), host, port, remoteBindWarning: remote });
      if (isApi && req.method === 'GET' && url.pathname === '/api/status') {
        const ownerNumberCount = (store.getSetting('whatsapp.allowedNumbers') || []).length;
        return send(res, 200, { service: 'healthy', pairing: pairing.state(), settingsUpdatedAt: store.getSetting('runtimeUpdatedAt') || null, ownerNumberCount, allowedNumberCount: ownerNumberCount, capabilities: [{ id: 'whatsapp.pair', availability: 'live', effects: ['whatsapp-account-link', 'whatsapp-messaging'] }, { id: 'whatsapp.agent', availability: 'owner-contact-group-policy-gated', effects: ['authorized-direct-and-enabled-group-replies'] }, { id: 'provider.configure', availability: 'settings-only' }], warnings: ['Only owners and their explicitly configured contacts or groups receive replies.', 'WhatsApp auth state stays on this machine and is never returned by the API.', remote ? 'Remote bind is enabled; do not expose this server publicly.' : null].filter(Boolean) });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/whatsapp/allowlist') return send(res, 200, { numbers: store.getSetting('whatsapp.allowedNumbers') || [], maxNumbers: MAX_ALLOWED_NUMBERS });
      if (isApi && req.method === 'PUT' && url.pathname === '/api/whatsapp/allowlist') {
        const body = await bodyJson(req);
        const numbers = validateAllowedNumbers(body.numbers);
        store.setSetting('whatsapp.allowedNumbers', numbers);
        store.audit({ action: 'whatsapp.allowlist.update', correlationId, details: { numberCount: numbers.length } });
        return send(res, 200, { numbers, maxNumbers: MAX_ALLOWED_NUMBERS, saved: true });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/pairing') return send(res, 200, { ...pairing.state(), pairing: pairing.pendingPairingState() });
      if (isApi && req.method === 'POST' && url.pathname === '/api/pairing/start') {
        const body = await bodyJson(req);
        const result = await pairing.startFresh({ phoneNumber: String(body.phoneNumber || '').replace(/\D/g, '') });
        store.audit({ action: 'pairing.live.start', correlationId, details: { mode: pairing.adapter.kind } });
        return send(res, 200, result);
      }
      if (isApi && req.method === 'POST' && url.pathname === '/api/pairing/reconnect') {
        const state = await pairing.reconnect();
        store.audit({ action: 'pairing.reconnect', correlationId, details: { mode: pairing.adapter.kind } });
        return send(res, 200, state);
      }
      if (isApi && req.method === 'DELETE' && url.pathname === '/api/pairing') {
        const body = await bodyJson(req);
        if (body.confirm !== 'RESET SESSION') return send(res, 400, { error: { code: 'RESET_CONFIRMATION_REQUIRED', summary: 'Confirm by sending exactly “RESET SESSION”.' } });
        const state = await pairing.reset();
        store.audit({ action: 'pairing.reset', correlationId, details: { mode: pairing.adapter.kind } });
        return send(res, 200, state);
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/settings') return send(res, 200, settings);
      if (isApi && req.method === 'PUT' && url.pathname === '/api/settings') {
        const next = validateSettings(await bodyJson(req));
        settings = next;
        agent.settings = settings; agent.provider.settings = settings;
        store.setSetting('runtime', next);
        store.setSetting('runtimeUpdatedAt', new Date().toISOString());
        store.audit({ action: 'settings.update', correlationId, details: { provider: next.provider, model: next.model, endpointConfigured: Boolean(next.endpoint) } });
        return send(res, 200, { ...settings, saved: true });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/env') return send(res, 200, { secrets: secretStatuses(), notice: 'Values are never returned by this API.' });
      if (isApi && req.method === 'PUT' && url.pathname.startsWith('/api/env/')) {
        const name = decodeURIComponent(url.pathname.slice('/api/env/'.length));
        if (!SECRET_KEYS.includes(name)) return send(res, 400, { error: { code: 'ENV_KEY_NOT_ALLOWED', summary: 'This variable is not editable from the dashboard.' } });
        const body = await bodyJson(req);
        await setSecret(envFile, name, body.value);
        store.audit({ action: 'environment.secret.set', correlationId, details: { name, value: '[REDACTED]' } });
        return send(res, 200, { name, configured: true, saved: true, value: '[REDACTED]' });
      }
      if (isApi && req.method === 'DELETE' && url.pathname.startsWith('/api/env/')) {
        const name = decodeURIComponent(url.pathname.slice('/api/env/'.length));
        if (!SECRET_KEYS.includes(name)) return send(res, 400, { error: { code: 'ENV_KEY_NOT_ALLOWED', summary: 'This variable is not editable from the dashboard.' } });
        await unsetSecret(envFile, name);
        store.audit({ action: 'environment.secret.remove', correlationId, details: { name, value: '[REDACTED]' } });
        return send(res, 200, { name, configured: false, removed: true });
      }
      if (isApi && req.method === 'GET' && url.pathname === '/api/diagnostics') return send(res, 200, { events: store.listDiagnostics(), audit: store.db.prepare('SELECT created_at AS createdAt,action,outcome,correlation_id AS correlationId,details_json AS detailsJson FROM audit_events ORDER BY created_at DESC LIMIT 100').all().map(row => ({ ...row, details: JSON.parse(row.detailsJson), detailsJson: undefined })) });
      if (isApi) return send(res, 404, { error: { code: 'NOT_FOUND', summary: 'API route not found.' } });

      const pathname = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
      const file = resolve(publicDir, `.${pathname}`);
      if (!file.startsWith(resolve(publicDir) + sep) && file !== resolve(publicDir, 'index.html')) return send(res, 404, 'Not found');
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) return send(res, 404, 'Not found');
      let data = await readFile(file);
      const headers = { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'", 'set-cookie': `emma.local=${encodeURIComponent(localSession)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : ''}` };
      if (req.method === 'HEAD') data = Buffer.alloc(0);
      res.writeHead(200, { ...headers, 'content-length': data.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      return res.end(data);
    } catch (error) {
      const normalized = safeError(error);
      const statusByCode = { PAIRING_STATE_CONFLICT: 409, SESSION_NOT_PAIRED: 409, INVALID_STATE_TRANSITION: 409, PAIRING_EXPIRED: 410, PAIRING_CODE_INVALID: 400, UNSUPPORTED_OPERATION: 400, ENV_KEY_NOT_ALLOWED: 400, ENV_VALUE_INVALID: 400, TASK_INVALID: 400, TASK_NOT_FOUND: 404, PROVIDER_NOT_CONFIGURED: 503 };
      const status = error.status || (error instanceof TypeError ? 400 : statusByCode[error.code] || 500);
      const safeSummary = ({ PAIRING_STATE_CONFLICT: 'A session is already active. Reconnect or reset it explicitly first.', SESSION_NOT_PAIRED: 'There is no connected WhatsApp session to reconnect.', INVALID_STATE_TRANSITION: 'That pairing state change is not allowed.' })[error.code] || normalized.summary;
      store.diagnostic({ level: status >= 500 ? 'error' : 'warn', code: normalized.code, summary: normalized.summary, correlationId, details: { diagnostic: normalized.diagnostic } });
      return send(res, status, { error: { code: normalized.code, summary: safeSummary, retryable: Boolean(error.retryable || normalized.retryable), correlationId } });
    }
  });
  return { server, store, pairing, host, port, remote, agentRoot: actualAgentRoot, close: async () => { await new Promise((resolveClose, rejectClose) => server.close(error => error ? rejectClose(error) : resolveClose())); await selectedAdapter.shutdown?.(); store.close(); } };
}
