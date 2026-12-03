import { randomUUID, createHash } from 'node:crypto';
import { readdir, readFile, stat, lstat, realpath, mkdir, writeFile, rename } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const MAX_OUTPUT = 24_000;
const EMMA_SYSTEM_PROMPT = readFileSync(new URL('../../config/emma-system-prompt.md', import.meta.url), 'utf8');
const TOOL_DEFINITIONS = [
  { name: 'list_files', description: 'List files under the EMMA workspace. Read-only.', permission: 'workspace.read', risk: 'read-only', arguments: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'read_file', description: 'Read a UTF-8 text file under the EMMA workspace. Read-only.', permission: 'workspace.read', risk: 'read-only', arguments: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } },
  { name: 'write_file', description: 'Create or replace a UTF-8 text file inside this actor’s private workspace. Local-owner writes require approval.', permission: 'workspace.write', risk: 'reversible-workspace-change', arguments: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } } }
];

export class AgentError extends Error {
  constructor(code, message, retryable = false, details = {}) { super(message); this.name = 'AgentError'; this.code = code; this.retryable = retryable; this.details = details; }
}

// Every actor can use workspace tools, but each actor is confined to a private directory.
export function toolsFor(role) {
  return TOOL_DEFINITIONS;
}

export function workspaceForActor(root, actorId) {
  const scope = createHash('sha256').update(String(actorId)).digest('hex').slice(0, 24);
  return join(root, 'agents', scope);
}

function safeJson(value) { try { return JSON.stringify(value); } catch { return '{}'; } }
function hashPlan(plan) { return createHash('sha256').update(safeJson(plan)).digest('hex'); }

function proposalText(value) {
  for (const key of ['text', 'answer', 'content', 'response', 'output_text']) {
    const candidate = value?.[key];
    const text = typeof candidate === 'string' ? candidate : Array.isArray(candidate) ? normalizeContent(candidate) : normalizeContent(candidate?.text ?? candidate?.content);
    if (text.trim()) return text.trim();
  }
  return '';
}

export function validateProposal(value, taskId, stepId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AgentError('MODEL_PROPOSAL_INVALID', 'Model returned an invalid proposal.');
  const rawType = typeof value.type === 'string' ? value.type.toLowerCase() : '';
  const typeAliases = { answer: 'final', final_answer: 'final', response: 'final', complete: 'final', completed: 'final', question: 'clarification' };
  const type = typeAliases[rawType] || rawType || (Array.isArray(value.steps) ? 'plan_review' : value.tool && value.arguments ? 'tool_call' : proposalText(value) ? 'final' : '');
  if (!['final', 'clarification', 'tool_call', 'plan_review'].includes(type)) throw new AgentError('MODEL_PROPOSAL_INVALID', 'Model proposal type is not supported.');
  const proposal = { taskId, stepId, type, intent: typeof value.intent === 'string' ? value.intent.slice(0, 500) : '' };
  if (type === 'final' || type === 'clarification') {
    const text = proposalText(value);
    if (!text) throw new AgentError('MODEL_PROPOSAL_INVALID', 'Response text is required.');
    proposal.text = text.slice(0, MAX_OUTPUT);
  }
  if (type === 'tool_call') {
    if (!TOOL_DEFINITIONS.some(tool => tool.name === value.tool)) throw new AgentError('CAPABILITY_UNSUPPORTED', 'The requested tool is not available.');
    if (!value.arguments || typeof value.arguments !== 'object' || Array.isArray(value.arguments)) throw new AgentError('MODEL_PROPOSAL_INVALID', 'Tool arguments must be an object.');
    proposal.tool = value.tool; proposal.arguments = value.arguments;
  }
  if (type === 'plan_review') {
    if (!Array.isArray(value.steps) || value.steps.length < 1) throw new AgentError('MODEL_PROPOSAL_INVALID', 'A plan must contain at least one step.');
    proposal.steps = value.steps.map((step, index) => ({ order: index + 1, description: String(step.description || '').slice(0, 500), tool: step.tool ? String(step.tool) : null, sideEffects: Array.isArray(step.sideEffects) ? step.sideEffects.map(String).slice(0, 8) : [] }));
    proposal.planHash = hashPlan(proposal.steps);
  }
  return proposal;
}

function workspacePath(root, requested) {
  if (typeof requested !== 'string' || !requested.trim()) throw new AgentError('WORKSPACE_PATH_INVALID', 'A workspace path is required.');
  const base = resolve(root); const target = resolve(base, requested);
  if (target !== base && !target.startsWith(base + sep)) throw new AgentError('WORKSPACE_ACCESS_DENIED', 'The path must stay inside the EMMA workspace.');
  return { base, target, relative: relative(base, target) || '.' };
}

async function assertNoSymlink(target, base) {
  const parts = relative(base, target).split(sep).filter(Boolean); let current = base;
  for (const part of parts) { current = join(current, part); const info = await lstat(current).catch(() => null); if (info?.isSymbolicLink?.()) throw new AgentError('WORKSPACE_SYMLINK_DENIED', 'Symlinked workspace paths are not allowed.'); }
}

export async function executeTool(name, args, { workspace, actor, store, taskId, approved = false }) {
  const definition = TOOL_DEFINITIONS.find(tool => tool.name === name);
  if (!definition) throw new AgentError('CAPABILITY_UNSUPPORTED', `Tool ${name} is not available.`);
  if (definition.permission === 'workspace.write' && actor.role === 'owner' && !approved) throw new AgentError('APPROVAL_REQUIRED', 'Workspace writes require approval.', false, { tool: name });
  const location = workspacePath(workspace, args.path || '.'); await assertNoSymlink(location.target, location.base);
  if (name === 'list_files') {
    const entries = await readdir(location.target, { withFileTypes: true }).catch(() => { throw new AgentError('WORKSPACE_NOT_FOUND', 'Workspace directory was not found.'); });
    return { path: location.relative, entries: entries.slice(0, 200).map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' })) };
  }
  if (name === 'read_file') {
    const info = await stat(location.target).catch(() => null); if (!info?.isFile()) throw new AgentError('WORKSPACE_NOT_FOUND', 'Workspace file was not found.');
    if (info.size > 256_000) throw new AgentError('OUTPUT_LIMIT', 'The requested file is too large to read.');
    return { path: location.relative, content: (await readFile(location.target, 'utf8')).slice(0, MAX_OUTPUT) };
  }
  if (name === 'write_file') {
    if (typeof args.content !== 'string' || args.content.length > 128_000) throw new AgentError('INPUT_LIMIT', 'File content is empty or too large.');
    await mkdir(resolve(location.target, '..'), { recursive: true, mode: 0o700 });
    const temp = `${location.target}.emma-${process.pid}-${randomUUID()}.tmp`;
    await writeFile(temp, args.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); await rename(temp, location.target);
    store.audit({ action: 'agent.workspace.write', correlationId: taskId, details: { path: location.relative, bytes: args.content.length } });
    return { path: location.relative, bytes: args.content.length, written: true };
  }
}

export class OpenAIProvider {
  constructor({ settings, env = process.env, fetchImpl = fetch } = {}) { this.settings = settings; this.env = env; this.fetch = fetchImpl; }
  async complete(messages, tools) {
    const provider = this.settings.provider; const keyName = provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : provider === 'custom' ? 'CUSTOM_API_KEY' : 'OPENAI_API_KEY';
    if (!['openai', 'anthropic', 'custom'].includes(provider)) throw new AgentError('PROVIDER_UNSUPPORTED', `The ${provider} adapter is not implemented yet.`);
    const key = this.env[keyName]; if (!key) throw new AgentError('PROVIDER_NOT_CONFIGURED', `No ${keyName} is configured.`, false);
    if (provider === 'custom' && !this.settings.endpoint) throw new AgentError('PROVIDER_ENDPOINT_NOT_CONFIGURED', 'A custom API endpoint is required for the custom provider.');
    const endpoint = resolveProviderEndpoint(provider, this.settings.endpoint);
    const base = { provider, endpoint: safeEndpoint(endpoint), model: this.settings.model };
    const target = `${provider} provider at ${base.endpoint} using model ${base.model}`;
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.settings.requestTimeoutMs);
    try {
      const body = provider === 'anthropic' ? { model: this.settings.model, max_tokens: 1800, system: messages.find(m => m.role === 'system')?.content || '', messages: messages.filter(m => m.role !== 'system'), temperature: 0.2 } : openAIRequestBody(this.settings.model, messages, tools, true);
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` }; if (provider === 'anthropic') { headers['x-api-key'] = key; headers['anthropic-version'] = '2023-06-01'; delete headers.authorization; }
      let response = await this.fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
      let payload = await response.json().catch(() => ({}));
      if (provider === 'custom' && !response.ok && (response.status === 400 || response.status === 404 || response.status === 422)) {
        response = await this.fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(openAIRequestBody(this.settings.model, messages, tools, false)), signal: controller.signal });
        payload = await response.json().catch(() => ({}));
      }
      if (!response.ok) {
        const status = response.status;
        const transient = status === 408 || status === 425 || status === 429 || status >= 500;
        const providerDetail = providerErrorDetail(payload);
        const modelUnavailable = (status === 404 || status === 410) && /model|not found|does not exist|unavailable|end of life|retired/i.test(providerDetail);
        const code = status === 401 || status === 403 ? 'PROVIDER_AUTH_FAILED'
          : modelUnavailable ? 'PROVIDER_MODEL_UNAVAILABLE'
          : status === 404 || status === 410 ? 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND'
          : status === 402 ? 'PROVIDER_QUOTA_OR_PAYMENT'
          : status === 400 || status === 422 ? 'PROVIDER_BAD_REQUEST'
          : transient ? 'PROVIDER_TRANSIENT' : 'PROVIDER_REQUEST_FAILED';
        // Auth failures can echo key fragments, so the provider's text is never kept for them.
        const shownDetail = code === 'PROVIDER_AUTH_FAILED' ? '' : providerDetail;
        const details = failureDetails({ ...base, status, providerDetail: shownDetail, contentType: response.headers?.get?.('content-type') });
        const message = code === 'PROVIDER_AUTH_FAILED' ? `The ${target} returned HTTP ${status}.`
          : code === 'PROVIDER_ENDPOINT_OR_MODEL_NOT_FOUND'
          ? `The ${target} returned HTTP ${status} (${providerDetail}). Verify the endpoint route and the exact currently supported model ID.`
          : `The ${target} returned HTTP ${status}: ${providerDetail}.`;
        throw new AgentError(code, message, transient, details);
      }
      if (provider === 'anthropic') { const text = payload.content?.find(x => x.type === 'text')?.text || ''; return parseProposalText(text); }
      return parseOpenAIProposal(payload);
    } catch (error) {
      if (error.name === 'AbortError') throw new AgentError('PROVIDER_TIMEOUT', `The ${target} did not respond within ${this.settings.requestTimeoutMs} ms.`, true, failureDetails({ ...base, timeoutMs: this.settings.requestTimeoutMs }));
      if (error instanceof AgentError) { if (!error.details || !Object.keys(error.details).length) error.details = failureDetails(base); throw error; }
      const networkCode = error?.cause?.code || error?.code;
      if (error instanceof TypeError && (networkCode || /fetch failed/i.test(error.message))) throw new AgentError('PROVIDER_UNREACHABLE', `Could not connect to the ${target} (${networkCode || 'fetch failed'}).`, true, failureDetails({ ...base, networkError: networkCode || 'fetch failed' }));
      throw new AgentError('PROVIDER_RESPONSE_INVALID', `The response from the ${target} could not be used.`, false, failureDetails({ ...base, reason: String(error?.message || error).slice(0, 200) }));
    }
    finally { clearTimeout(timer); }
  }
}

function safeEndpoint(endpoint) {
  try { const url = new URL(endpoint); return `${url.origin}${url.pathname}`; } catch { return 'invalid-endpoint'; }
}

// Flat, primitive-only, secret-free facts about a provider failure (safe to store, log and show to the owner).
function failureDetails(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== '').map(([key, value]) => [key, typeof value === 'number' ? value : String(value).slice(0, 240)]));
}

function providerErrorDetail(payload) {
  const raw = payload?.error?.message || payload?.detail || payload?.message || payload?.title || '';
  return String(raw).replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]').replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 240) || 'no provider error detail was returned';
}

function openAIRequestBody(model, messages, tools, includeTools) {
  const body = { model, messages, temperature: 0.2 };
  if (includeTools && tools.length) {
    body.tools = tools.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.arguments } }));
    body.tool_choice = 'auto';
  } else {
    body.messages = messages.map(message => message.role === 'system'
      ? { ...message, content: `${message.content}\nReturn exactly one JSON proposal object. Do not use markdown fences or citations outside the JSON.` }
      : message);
  }
  return body;
}

function parseOpenAIProposal(payload) {
  const message = payload?.choices?.[0]?.message || {};
  const call = message.tool_calls?.[0];
  const argumentsValue = call?.function?.arguments ?? message.function_call?.arguments;
  if (argumentsValue !== undefined) {
    const parsed = parseProposalText(argumentsValue);
    const name = call?.function?.name || message.function_call?.name;
    if (name && name !== 'emit_proposal' && TOOL_DEFINITIONS.some(tool => tool.name === name)) return { type: 'tool_call', tool: name, arguments: parsed };
    return parsed;
  }
  const content = normalizeContent(message.content ?? payload?.choices?.[0]?.text);
  if (!content) throw new AgentError('MODEL_RESPONSE_INVALID', 'The provider returned neither a tool call nor message content.');
  const parsed = tryParseJson(content);
  return parsed || { type: 'final', text: cleanModelText(content).slice(0, MAX_OUTPUT) };
}

function parseProposalText(value) {
  if (value && typeof value === 'object') return value;
  const text = normalizeContent(value);
  const parsed = tryParseJson(text);
  if (parsed) return parsed;
  if (text) return { type: 'final', text: cleanModelText(text).slice(0, MAX_OUTPUT) };
  throw new AgentError('MODEL_RESPONSE_INVALID', 'The provider returned an empty response.');
}

function normalizeContent(value) {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) return value.map(part => typeof part === 'string' ? part : part?.text || '').join('').trim();
  return '';
}

function cleanModelText(value) {
  return String(value).replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
}

function tryParseJson(value) {
  const text = cleanModelText(normalizeContent(value));
  if (!text) return null;
  try { return JSON.parse(text); } catch {}
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0; let quoted = false; let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) { if (escaped) escaped = false; else if (character === '\\') escaped = true; else if (character === '"') quoted = false; continue; }
    if (character === '"') quoted = true;
    else if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) { try { return JSON.parse(text.slice(start, index + 1)); } catch { return null; } }
  }
  return null;
}

function resolveProviderEndpoint(provider, configuredEndpoint) {
  if (!configuredEndpoint) return provider === 'anthropic' ? 'https://api.anthropic.com/v1/messages' : 'https://api.openai.com/v1/chat/completions';
  const url = new URL(configuredEndpoint);
  const path = url.pathname.replace(/\/+$/, '');
  if (provider === 'anthropic') {
    if (!path.endsWith('/messages')) url.pathname = `${path || '/v1'}/messages`;
  } else if (!path.endsWith('/chat/completions')) {
    url.pathname = path ? `${path}/chat/completions` : '/v1/chat/completions';
  }
  return url.toString();
}

function promptForTask(task, context, tools) {
  return `${EMMA_SYSTEM_PROMPT}

Runtime proposal contract: return exactly one JSON proposal object: {"type":"final|clarification|tool_call|plan_review", ...}. For tool_call use {"tool":"...","arguments":{...}}. For plan_review use {"steps":[{"description":"...","tool":"...","sideEffects":[]}]}.
Task goal: ${task.goal}
Actor: ${task.actorId} (${task.actorRole})
Available tools: ${tools.map(x => `${x.name}: ${x.description}`).join('; ')}
Observed context: ${JSON.stringify(context).slice(0, 16_000)}
If the goal is already answered, emit final. ${task.actorRole === 'owner' ? 'If a workspace write is needed, first emit plan_review.' : 'You may create or modify files only inside this actor’s private workspace; perform requested workspace writes directly and never claim access to another actor’s files.'} Keep responses concise and do not reveal secrets.`;
}

export class AgentRuntime {
  constructor({ store, settings, workspace, provider = null, maxSteps = Infinity } = {}) { this.store = store; this.settings = settings; this.workspace = workspace; this.provider = provider || new OpenAIProvider({ settings }); this.maxSteps = Number.isFinite(maxSteps) ? Math.max(1, Math.floor(maxSteps)) : Infinity; this.running = new Map(); }
  async createTask({ goal, actorId = 'local-owner', actorRole = 'owner', conversationId = 'local-dashboard', initialMessage = null }) {
    if (typeof goal !== 'string' || goal.trim().length < 2 || goal.length > 4000) throw new AgentError('TASK_INVALID', 'Goal must be between 2 and 4,000 characters.');
    await mkdir(workspaceForActor(this.workspace, actorId), { recursive: true, mode: 0o700 });
    const task = this.store.createTask({ goal: goal.trim(), actorId, actorRole, conversationId });
    if (initialMessage?.role && typeof initialMessage.content === 'string') this.store.addTaskMessage({ taskId: task.id, role: initialMessage.role, content: initialMessage.content });
    this.run(task.id).catch(() => {}); return task;
  }
  async run(taskId, { approvedPlanHash = null } = {}) {
    if (this.running.has(taskId)) return this.running.get(taskId);
    const promise = this._run(taskId, approvedPlanHash).finally(() => this.running.delete(taskId)); this.running.set(taskId, promise); return promise;
  }
  async _run(taskId, approvedPlanHash) {
    const task = this.store.getTask(taskId); if (!task) throw new AgentError('TASK_NOT_FOUND', 'Task not found.');
    const workspace = workspaceForActor(this.workspace, task.actorId);
    const tools = toolsFor(task.actorRole);
    this.store.updateTask(taskId, { status: 'running' }); let context = { messages: this.store.listTaskMessages(taskId), toolResults: [] };
    for (let step = 1; step <= this.maxSteps; step += 1) {
      const stepId = randomUUID(); this.store.addTaskTrace({ taskId, stepId, event: 'model.request', details: { step } });
      const messages = [{ role: 'system', content: 'You are a safe task executor.' }, { role: 'user', content: promptForTask(task, context, tools) }];
      let raw; let repairCause = null;
      try { raw = await this.provider.complete(messages, tools); }
      catch (error) {
        if (error.code === 'MODEL_RESPONSE_INVALID') repairCause = error;
        else { this.store.failTask(taskId, error); throw error; }
      }
      let proposal;
      if (!repairCause) {
        try { proposal = validateProposal(raw, taskId, stepId); }
        catch (error) {
          if (error.code === 'MODEL_PROPOSAL_INVALID') repairCause = error;
          else { this.store.failTask(taskId, error); throw error; }
        }
      }
      if (repairCause) {
        this.store.addTaskTrace({ taskId, stepId, event: 'proposal.repair', details: { code: repairCause.code, reason: repairCause.message } });
        const correction = `${messages[1].content}\n\nYour previous response was unusable (${repairCause.message}). Try once more. Return exactly one proposal. A final or clarification MUST include a non-empty string in text; use {"type":"final","text":"..."} for an answer. Use a supported tool call only when an action is needed.`;
        try {
          raw = await this.provider.complete([messages[0], { role: 'user', content: correction }], tools);
          proposal = validateProposal(raw, taskId, stepId);
        } catch (error) { this.store.failTask(taskId, error); throw error; }
      }
      this.store.addTaskTrace({ taskId, stepId, event: `proposal.${proposal.type}`, details: { intent: proposal.intent, tool: proposal.tool, planHash: proposal.planHash } });
      if (proposal.type === 'final' || proposal.type === 'clarification') { this.store.addTaskMessage({ taskId, role: 'assistant', content: proposal.text }); this.store.completeTask(taskId, proposal.text, proposal.type); return this.store.getTask(taskId); }
      if (proposal.type === 'plan_review') {
        if (task.actorRole !== 'owner') {
          context.messages.push({ role: 'assistant', content: 'Plan acknowledged. Continue using tools only inside your private workspace.' });
          continue;
        }
        this.store.updateTask(taskId, { status: 'waiting_for_approval', checkpoint: { planHash: proposal.planHash, steps: proposal.steps } }); return this.store.getTask(taskId);
      }
      try {
        const definition = TOOL_DEFINITIONS.find(x => x.name === proposal.tool); const approved = task.actorRole !== 'owner' || (approvedPlanHash && approvedPlanHash === task.approvedPlanHash);
        const result = await executeTool(proposal.tool, proposal.arguments, { workspace, actor: { id: task.actorId, role: task.actorRole }, store: this.store, taskId, approved });
        context.toolResults.push({ tool: proposal.tool, result }); this.store.addTaskTrace({ taskId, stepId, event: 'tool.result', details: { tool: proposal.tool, result: { ...result, content: result.content ? '[REDACTED]' : undefined } } });
      } catch (error) { this.store.addTaskTrace({ taskId, stepId, event: 'tool.error', details: { code: error.code || 'TOOL_FAILED' } }); this.store.failTask(taskId, error); throw error; }
    }
    if (Number.isFinite(this.maxSteps)) {
      const error = new AgentError('STEP_LIMIT_REACHED', 'The task reached its configured action-step limit.'); this.store.failTask(taskId, error); throw error;
    }
    throw new AgentError('AGENT_LOOP_TERMINATED', 'The agent loop terminated unexpectedly.');
  }
  async approve(taskId, planHash) { const task = this.store.getTask(taskId); if (!task || task.status !== 'waiting_for_approval') throw new AgentError('TASK_NOT_APPROVABLE', 'Task is not waiting for approval.'); if (task.checkpoint?.planHash !== planHash) throw new AgentError('APPROVAL_MISMATCH', 'Approval does not match the current plan.'); this.store.updateTask(taskId, { status: 'running', approvedPlanHash: planHash }); return this.run(taskId, { approvedPlanHash: planHash }); }
}

export { TOOL_DEFINITIONS };
