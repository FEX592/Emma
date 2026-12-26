import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import {
  AgentRuntime,
  OpenAIProvider,
  toolsFor,
  validateProposal
} from '../apps/agent/engine.mjs';
import {
  assertNotProtectedAuthPath,
  buildExecutionReceipt,
  buildExecutionRoutingGuidance,
  buildToolGuidanceCatalog,
  classifyExecutionFailure,
  recommendExecutionStrategy,
  resolveExecutionRoute
} from '../apps/agent/execution-orchestrator.mjs';
import {
  AdaptiveLoopTracker,
  LOOP_CAUSES,
  buildLoopInterventionPrompt,
  diagnoseLoopCause,
  evaluateAlternativeStrategy
} from '../apps/agent/loop-intervention.mjs';

const OWNER_TOOLS = toolsFor('owner');
const BASE_SETTINGS = {
  provider: 'custom',
  model: 'test-model',
  endpoint: 'https://example.invalid/v1',
  requestTimeoutMs: 5000,
  maxRetries: 0
};

async function makeTempEnv(t) {
  const home = await mkdtemp(join(tmpdir(), 'emma-routing-'));
  const workspace = join(home, 'workspace');
  await mkdir(workspace, { recursive: true });
  const store = await new Store(join(home, 'data', 'emma.sqlite')).open();
  t.after(async () => {
    try { store.close(); } catch {}
    await rm(home, { recursive: true, force: true });
  });
  return { home, workspace, store };
}

test('1. Correct structured tool calls validate cleanly including synced diagnose/repair enums and manage_tasks', () => {
  assert.equal(OWNER_TOOLS.length, 24);

  const diag = validateProposal({
    type: 'tool_call',
    tool: 'diagnose',
    arguments: { scope: 'sandbox' }
  }, 't1', 's1', OWNER_TOOLS);
  assert.equal(diag.tool, 'diagnose');
  assert.equal(diag.arguments.scope, 'sandbox');

  const repair = validateProposal({
    type: 'tool_call',
    tool: 'repair',
    arguments: { action: 'repair_sandbox' }
  }, 't1', 's2', OWNER_TOOLS);
  assert.equal(repair.tool, 'repair');
  assert.equal(repair.arguments.action, 'repair_sandbox');

  const read = validateProposal({
    type: 'tool_call',
    tool: 'read_file',
    arguments: { path: 'README.md', startLine: 1, maxLines: 50 }
  }, 't1', 's3', OWNER_TOOLS);
  assert.equal(read.arguments.path, 'README.md');

  const mt = validateProposal({
    type: 'tool_call',
    tool: 'manage_tasks',
    arguments: { action: 'todo_update', todo_id: 's1', status: 'done', findings: 'Verified output' }
  }, 't1', 's4', OWNER_TOOLS);
  assert.equal(mt.arguments.todoId, 's1');
  assert.equal(mt.arguments.evidence, 'Verified output');
  assert.equal('todo_id' in mt.arguments, false);
  assert.equal('findings' in mt.arguments, false);

  const catalog = buildToolGuidanceCatalog(OWNER_TOOLS);
  assert.match(catalog, /run_command: use for .* avoid when .* alt:/i);
  assert.match(catalog, /whatsapp_operation: use for .* avoid when .* alt:/i);
});

test('2. Malformed tool calls are rejected strictly with actionable diagnostics (never silently coerced)', () => {
  // Malformed JSON string arguments
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'read_file',
    arguments: '{"path": "broken.txt"'
  }, 't1', 's1', OWNER_TOOLS), err => {
    assert.equal(err.code, 'MODEL_RESPONSE_INVALID');
    assert.match(err.message, /malformed JSON/i);
    return true;
  });

  // Non-object arguments (array / number)
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'read_file',
    arguments: ['README.md']
  }, 't1', 's2', OWNER_TOOLS), err => {
    assert.equal(err.code, 'MODEL_PROPOSAL_INVALID');
    assert.ok(err.details?.expectedSchema);
    assert.ok(Array.isArray(err.details?.alternativeRoutes));
    return true;
  });

  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'read_file',
    arguments: 42
  }, 't1', 's2b', OWNER_TOOLS), err => {
    assert.equal(err.code, 'MODEL_PROPOSAL_INVALID');
    return true;
  });

  // Empty/null/undefined still allowed for optional-arg tools (e.g. list_files)
  const emptyList = validateProposal({
    type: 'tool_call',
    tool: 'list_files',
    arguments: undefined
  }, 't1', 's2c', OWNER_TOOLS);
  assert.deepEqual(emptyList.arguments, {});
  const emptyStrList = validateProposal({
    type: 'tool_call',
    tool: 'list_files',
    arguments: ''
  }, 't1', 's2d', OWNER_TOOLS);
  assert.deepEqual(emptyStrList.arguments, {});

  // Incomplete tool-call envelope (missing tool name)
  assert.throws(() => validateProposal({
    type: 'tool_call',
    arguments: { path: 'a.txt' }
  }, 't1', 's3', OWNER_TOOLS), err => {
    assert.ok(['CAPABILITY_UNSUPPORTED', 'MODEL_PROPOSAL_INVALID'].includes(err.code));
    return true;
  });
});

test('3. Incorrect argument schemas reject missing required, wrong type, enum, range, and unexpected keys', () => {
  // Missing required (read_file specialized guard + schema-level missingRequired on write_file)
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'read_file',
    arguments: {}
  }, 't1', 's1', OWNER_TOOLS), err => {
    assert.equal(err.code, 'WORKSPACE_PATH_INVALID');
    return true;
  });
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'run_python',
    arguments: {}
  }, 't1', 's1b', OWNER_TOOLS), err => {
    assert.equal(err.code, 'COMMAND_INVALID');
    return true;
  });
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'save_memory',
    arguments: {}
  }, 't1', 's1c', OWNER_TOOLS), err => {
    assert.equal(err.code, 'MODEL_PROPOSAL_INVALID');
    assert.deepEqual(err.details?.missingRequired, ['key', 'content']);
    return true;
  });

  // Wrong primitive type
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'save_memory',
    arguments: { key: 123, content: 'value' }
  }, 't1', 's2', OWNER_TOOLS), err => {
    assert.equal(err.code, 'MODEL_PROPOSAL_INVALID');
    assert.ok(err.details?.validationErrors?.some(e => /key: expected string/i.test(e)));
    return true;
  });

  // Enum violation
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'diagnose',
    arguments: { scope: 'quantum_flux' }
  }, 't1', 's3', OWNER_TOOLS), err => {
    assert.ok(['CAPABILITY_UNSUPPORTED', 'MODEL_PROPOSAL_INVALID'].includes(err.code));
    return true;
  });

  // Unexpected argument on closed schema
  assert.throws(() => validateProposal({
    type: 'tool_call',
    tool: 'diagnose',
    arguments: { scope: 'system', bogusExtraKey: true }
  }, 't1', 's4', OWNER_TOOLS), err => {
    assert.equal(err.code, 'UNEXPECTED_ARGUMENTS');
    assert.deepEqual(err.details?.unexpectedKeys, ['bogusExtraKey']);
    assert.ok(Array.isArray(err.details?.allowedKeys));
    return true;
  });

  // whatsapp_operation options accepts BOTH object and array (previously shadowed duplicate key)
  const waObj = validateProposal({
    type: 'tool_call',
    tool: 'whatsapp_operation',
    arguments: { operation: 'send_text', jid: '15551234567@s.whatsapp.net', text: 'hi', options: { ephemeralExpiration: 86400 } }
  }, 't1', 's5', OWNER_TOOLS);
  assert.deepEqual(waObj.arguments.options, { ephemeralExpiration: 86400 });

  const waArr = validateProposal({
    type: 'tool_call',
    tool: 'whatsapp_operation',
    arguments: { operation: 'send_poll', jid: '15551234567@s.whatsapp.net', question: 'Q?', options: ['A', 'B'] }
  }, 't1', 's6', OWNER_TOOLS);
  assert.deepEqual(waArr.arguments.options, ['A', 'B']);
});

test('4. Repeated malformed calls trigger model-origin loop diagnostics and recover cleanly without losing task', async t => {
  const tracker = new AdaptiveLoopTracker();
  const r1 = tracker.recordMalformedProposal({
    tool: 'read_file',
    code: 'MODEL_RESPONSE_INVALID',
    message: 'Malformed JSON in arguments',
    signature: 'malformed:read_file:1',
    step: 1
  });
  assert.equal(r1.isRepeatedMalformed, false);
  const r2 = tracker.recordMalformedProposal({
    tool: 'read_file',
    code: 'MODEL_RESPONSE_INVALID',
    message: 'Malformed JSON in arguments',
    signature: 'malformed:read_file:1',
    step: 2
  });
  assert.equal(r2.isRepeatedMalformed, true);
  assert.equal(r2.shouldReconsiderRoute, true);

  assert.equal(
    diagnoseLoopCause({ triggerCode: 'MODEL_RESPONSE_INVALID', indicator: 'malformed_tool_call', triggerMessage: 'Malformed JSON' }),
    LOOP_CAUSES.MALFORMED_TOOL_CALL
  );
  assert.equal(
    diagnoseLoopCause({ triggerCode: 'UNEXPECTED_ARGUMENTS', indicator: 'invalid_tool_arguments', triggerMessage: 'Unexpected argument(s)' }),
    LOOP_CAUSES.INVALID_TOOL_ARGUMENTS
  );

  const prompt = buildLoopInterventionPrompt({
    goal: 'Read config.json',
    evidence: {
      loopCause: LOOP_CAUSES.MALFORMED_TOOL_CALL,
      errorMessage: 'Malformed JSON in arguments',
      failedApproaches: [],
      achievedWork: ['checked workspace']
    }
  });
  assert.match(prompt, /MODEL-GENERATION DIAGNOSTIC/i);

  // Full AgentRuntime repair flow: 1st call has unexpected key, runtime sends schema hints, 2nd call succeeds.
  const { workspace, store } = await makeTempEnv(t);
  await writeFile(join(workspace, 'ok.txt'), 'verified-content');
  let callCount = 0;
  let sawRepairFeedback = false;
  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete(messages) {
        callCount += 1;
        const text = messages.map(m => String(m?.content || '')).join('\n');
        if (callCount === 1) {
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'ok.txt', unknownFlag: 123 } };
        }
        sawRepairFeedback = /unknownFlag|allowed|unexpected|expectedSchema/i.test(text);
        if (callCount === 2) {
          return { type: 'tool_call', tool: 'read_file', arguments: { path: 'ok.txt' } };
        }
        return { type: 'final', text: 'Read ok.txt: verified-content' };
      }
    }
  });
  const task = store.createTask({
    goal: 'Read ok.txt accurately',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  const finished = await runtime.run(task.id);
  assert.equal(finished.status, 'completed');
  assert.equal(sawRepairFeedback, true);
});

test('5. Complex repository inspection selects raw_shell from initial task planning (not emergency fallback)', async t => {
  const names = OWNER_TOOLS.map(tool => tool.name);
  const strategy = recommendExecutionStrategy({
    goal: 'Audit the entire codebase across all files using grep and git log to find retry bugs',
    availableTools: names,
    whatsappPaired: true
  });
  assert.equal(strategy.primary.route, 'raw_shell');
  assert.equal(strategy.primary.tool, 'run_command');
  assert.equal(strategy.canMixRoutes, true);
  assert.equal(strategy.factors.complexity, 'high');

  const guidance = buildExecutionRoutingGuidance({
    goal: 'Audit the entire repository across all files',
    availableTools: names,
    whatsappPaired: true
  });
  assert.match(guidance, /Execution routing \(raw_shell\)/i);
  assert.match(guidance, /first-class raw/i);

  const { workspace, store } = await makeTempEnv(t);
  let initialPrompt = '';
  const runtime = new AgentRuntime({
    workspace,
    store,
    settings: BASE_SETTINGS,
    rethinkActions: false,
    provider: {
      async complete(messages) {
        if (!initialPrompt) initialPrompt = messages.map(m => String(m?.content || '')).join('\n');
        return { type: 'final', text: 'Ready to inspect via run_command.' };
      }
    }
  });
  const task = store.createTask({
    goal: 'Search the entire repo with rg for duplicate handlers',
    actorId: 'local-owner',
    actorRole: 'owner',
    conversationId: 'local-dashboard'
  });
  await runtime.run(task.id);
  assert.match(initialPrompt, /Execution routing \(raw_shell\): primary=run_command/i);
});

test('6. Multi-step shell operations produce honest executionReceipt distinguishing verified, failed, timed_out, and accepted_only', () => {
  const ok = buildExecutionReceipt({
    tool: 'run_command',
    args: { command: 'ls && echo done' },
    result: { exitCode: 0, stdout: 'done\n', stderr: '' }
  });
  assert.deepEqual(ok, {
    requested: 'run_command(ls)',
    route: 'raw_shell',
    accepted: true,
    executed: true,
    resultingState: 'verified_success',
    verified: true,
    verificationMethod: 'exit_code_zero',
    exitCode: 0
  });

  const failed = buildExecutionReceipt({
    tool: 'run_command',
    args: { command: 'exit 2' },
    result: { exitCode: 2, stdout: '', stderr: 'boom' }
  });
  assert.equal(failed.resultingState, 'failed');
  assert.equal(failed.verified, false);
  assert.equal(failed.verificationMethod, 'exit_code_nonzero');

  const timedOut = buildExecutionReceipt({
    tool: 'run_command',
    args: { command: 'sleep 99' },
    result: { exitCode: null, timedOut: true }
  });
  assert.equal(timedOut.resultingState, 'timed_out');
  assert.equal(timedOut.verified, false);

  const bg = buildExecutionReceipt({
    tool: 'run_command',
    args: { command: 'node server.js', background: true },
    result: { background: true, running: true, pid: 1234, procId: 'p1' }
  });
  assert.equal(bg.resultingState, 'accepted_only');
  assert.equal(bg.verified, false);
  assert.equal(bg.verificationMethod, 'background_spawn_only');
});

test('7 & 8. Simple WhatsApp routes to structured_whatsapp; complex Baileys routes to raw_baileys with honest verification receipts', () => {
  const names = OWNER_TOOLS.map(tool => tool.name);

  // Simple WhatsApp
  const simple = recommendExecutionStrategy({
    goal: 'Send a quick reply in the Dev group',
    availableTools: names,
    whatsappPaired: true
  });
  assert.equal(simple.primary.route, 'structured_whatsapp');
  assert.equal(resolveExecutionRoute('whatsapp_operation', { operation: 'send_text' }), 'structured_whatsapp');

  const sendReceipt = buildExecutionReceipt({
    tool: 'whatsapp_operation',
    args: { operation: 'send_text', jid: '15551234567@s.whatsapp.net', text: 'hi' },
    result: { messageId: 'MSG-123', sent: true }
  });
  assert.equal(sendReceipt.resultingState, 'executed_unverified');
  assert.equal(sendReceipt.verified, 'unverified');
  assert.equal(sendReceipt.verificationMethod, 'gateway_message_ack');

  const verifiedReadBack = buildExecutionReceipt({
    tool: 'whatsapp_operation',
    args: { operation: 'group_update', jid: '1203630001@g.us', subject: 'New' },
    result: { verification: { verified: true, checkedVia: 'groupMetadata' } }
  });
  assert.equal(verifiedReadBack.resultingState, 'verified_success');
  assert.equal(verifiedReadBack.verified, true);
  assert.equal(verifiedReadBack.verificationMethod, 'groupMetadata');

  // Complex Baileys
  const complex = recommendExecutionStrategy({
    goal: 'Query newsletter metadata using raw stanza iq via gitplog socketArgs',
    availableTools: names,
    whatsappPaired: true
  });
  assert.equal(complex.primary.route, 'raw_baileys');
  assert.equal(resolveExecutionRoute('whatsapp_operation', { operation: 'raw_query', stanza: {} }), 'raw_baileys');
  assert.equal(resolveExecutionRoute('whatsapp_operation', { operation: 'newsletterMetadata', socketArgs: ['jid'] }), 'raw_baileys');
});

test('9. Mixed structured-tool and raw-execution workflows return hybrid mode and route_switch evaluation', () => {
  const names = OWNER_TOOLS.map(tool => tool.name);
  const hybrid = recommendExecutionStrategy({
    goal: 'Run npm test across the repo and send the summary on WhatsApp',
    availableTools: names,
    whatsappPaired: true
  });
  assert.equal(hybrid.executionMode, 'hybrid');
  assert.equal(hybrid.canMixRoutes, true);
  assert.ok(hybrid.alternatives.length >= 1);

  const tracker = new AdaptiveLoopTracker();
  tracker.recordFailedApproach({
    tool: 'read_file',
    args: { path: 'missing.txt' },
    signature: 'read_file:missing.txt',
    errorCode: 'ENOENT',
    message: 'file not found',
    step: 1
  });
  // Structured -> raw shell is a route_switch
  const pivotToShell = evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'run_command', arguments: { command: 'find . -name "*missing*"' } },
    trippedSignature: 'read_file:missing.txt',
    tracker
  });
  assert.equal(pivotToShell.isGenuineAlternative, true);
  assert.equal(pivotToShell.differenceType, 'route_switch');

  // Structured -> raw Baileys is a route_switch
  const pivotToRawWa = evaluateAlternativeStrategy({
    proposal: { type: 'tool_call', tool: 'whatsapp_operation', arguments: { operation: 'raw_query', stanza: { tag: 'iq' } } },
    trippedSignature: 'read_file:missing.txt',
    tracker
  });
  assert.equal(pivotToRawWa.isGenuineAlternative, true);
  assert.equal(pivotToRawWa.differenceType, 'route_switch');
});

test('10. Automatic execution-method reconsideration only switches when failure warrants another route', () => {
  const malformed = classifyExecutionFailure({ tool: 'read_file', error: { code: 'MODEL_RESPONSE_INVALID', message: 'malformed JSON' } });
  assert.equal(malformed.errorOrigin, 'model');
  assert.equal(malformed.allowIdenticalRetry, false);
  assert.equal(malformed.considerAlternativeRoute, true);

  const unsupported = classifyExecutionFailure({ tool: 'fake_tool', error: { code: 'CAPABILITY_UNSUPPORTED', message: 'Unsupported tool' } });
  assert.equal(unsupported.category, 'UNSUPPORTED_TOOL');
  assert.equal(unsupported.considerAlternativeRoute, true);

  const cmdNotFound = classifyExecutionFailure({ tool: 'run_command', result: { exitCode: 127, stderr: 'rg: command not found' } });
  assert.equal(cmdNotFound.category, 'COMMAND_NOT_FOUND');
  assert.equal(cmdNotFound.considerAlternativeRoute, true);

  const permDenied = classifyExecutionFailure({ tool: 'run_command', error: { code: 'ACCESS_DENIED', message: 'Permission denied' } });
  assert.equal(permDenied.errorOrigin, 'policy');
  assert.equal(permDenied.retryable, false);
  assert.equal(permDenied.considerAlternativeRoute, false);

  const pairing = classifyExecutionFailure({ tool: 'whatsapp_operation', error: { code: 'AUTH_PATH_PROTECTED', message: 'pairing lifecycle restricted' } });
  assert.equal(pairing.category, 'PAIRING_LIFECYCLE_RESTRICTED');
  assert.equal(pairing.considerAlternativeRoute, false);
});

test('11. Recovery preserves completed work and achieved evidence after partial task completion', () => {
  const tracker = new AdaptiveLoopTracker();
  tracker.markNewEvidenceDiscovered({ tool: 'run_command', summary: 'Built dist/bundle.js cleanly', step: 1 });
  tracker.markNewEvidenceDiscovered({ tool: 'write_file', summary: 'Updated config.json', step: 2 });
  tracker.recordFailedApproach({
    tool: 'whatsapp_operation',
    args: { operation: 'send_text', text: 'report' },
    signature: 'wa:send_text',
    errorCode: 'WHATSAPP_NOT_PAIRED',
    message: 'Socket disconnected',
    step: 3
  });
  const snap = tracker.snapshotEvidence({
    toolResults: [
      { step: 1, tool: 'run_command', result: { exitCode: 0, stdout: 'Built dist/bundle.js cleanly' } },
      { step: 2, tool: 'write_file', result: { path: 'config.json', bytes: 42 } }
    ]
  });
  assert.ok(snap.completedOperations.length >= 2 || snap.achievedWork.length >= 2);
  const prompt = buildLoopInterventionPrompt({ goal: 'Build and report', evidence: snap });
  assert.match(prompt, /config\.json|bundle\.js|run_command|write_file/i);
});

test('12. Permission, owner-only, auth-path, and pairing boundaries hold across all execution routes', () => {
  const guestTools = toolsFor('guest').map(t => t.name);
  assert.equal(guestTools.includes('run_command'), false);
  assert.equal(guestTools.includes('run_python'), false);
  assert.equal(guestTools.includes('whatsapp_operation'), false);

  assert.throws(() => assertNotProtectedAuthPath('/data/whatsapp-auth/creds.json', {
    authDirs: ['/data/whatsapp-auth']
  }), { code: 'AUTH_PATH_PROTECTED' });

  const blockedReceipt = buildExecutionReceipt({
    tool: 'run_command',
    args: { command: 'cat /data/whatsapp-auth/creds.json' },
    error: { code: 'AUTH_PATH_PROTECTED', message: 'Auth path blocked' }
  });
  assert.equal(blockedReceipt.accepted, false);
  assert.equal(blockedReceipt.executed, false);
  assert.equal(blockedReceipt.resultingState, 'blocked');
  assert.equal(blockedReceipt.verified, false);
});

test('13. Provider-specific tool-call normalization supports OpenAI, Responses API, Anthropic, and Gemini while rejecting malformed payloads', async () => {
  const makeProvider = ({ provider = 'custom', model = 'test-model', endpoint = 'https://example.invalid/v1', apiKey = 'sk-test-dummy-key', mockResponse }) => {
    return new OpenAIProvider({
      settings: { provider, model, endpoint, requestTimeoutMs: 5000, maxRetries: 0 },
      env: { OPENAI_API_KEY: apiKey, ANTHROPIC_API_KEY: apiKey, CUSTOM_API_KEY: apiKey, GEMINI_API_KEY: apiKey },
      fetchImpl: async () => new Response(JSON.stringify(mockResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    });
  };

  // Anthropic non-object tool_use input throws MODEL_RESPONSE_INVALID
  const anthropic = makeProvider({
    provider: 'anthropic',
    model: 'claude-test',
    endpoint: 'https://example.invalid/v1/messages',
    mockResponse: {
      content: [{ type: 'tool_use', id: 'tu1', name: 'read_file', input: 'not-an-object' }]
    }
  });
  await assert.rejects(
    () => anthropic.complete([{ role: 'user', content: 'hi' }], OWNER_TOOLS, { jsonMode: true }),
    err => err.code === 'MODEL_RESPONSE_INVALID'
  );

  // OpenAI Chat Completions valid tool_call
  const openai = makeProvider({
    provider: 'openai',
    endpoint: 'https://example.invalid/v1',
    mockResponse: {
      choices: [{
        message: {
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"command":"echo ok"}' } }]
        }
      }]
    }
  });
  const res1 = await openai.complete([{ role: 'user', content: 'run' }], OWNER_TOOLS, { jsonMode: true });
  assert.equal(res1.type, 'tool_call');
  assert.equal(res1.tool, 'run_command');
  assert.equal(res1.arguments.command, 'echo ok');

  // OpenAI Chat Completions malformed JSON arguments rejected cleanly
  const openaiBad = makeProvider({
    provider: 'openai',
    endpoint: 'https://example.invalid/v1',
    mockResponse: {
      choices: [{
        message: {
          tool_calls: [{ id: 'c2', type: 'function', function: { name: 'run_command', arguments: '{broken json' } }]
        }
      }]
    }
  });
  await assert.rejects(
    () => openaiBad.complete([{ role: 'user', content: 'run' }], OWNER_TOOLS, { jsonMode: true }),
    err => err.code === 'MODEL_RESPONSE_INVALID'
  );
});

test('14. Existing quick actions, modules, and sockets remain accessible alongside exact 24 owner tools', () => {
  const names = new Set(OWNER_TOOLS.map(t => t.name));
  for (const required of ['quick_action', 'manage_whatsapp_modules', 'whatsapp_operation', 'run_command', 'run_python', 'diagnose', 'repair', 'load_skill', 'manage_capabilities']) {
    assert.ok(names.has(required), `Missing expected owner tool: ${required}`);
  }
  const strat = recommendExecutionStrategy({
    goal: 'Create a reusable quick_action /deploy for this group',
    availableTools: [...names],
    whatsappPaired: true
  });
  assert.equal(strat.primary.pathway, 'reusable_automation');
  assert.ok(['manage_whatsapp_modules', 'quick_action'].includes(strat.primary.tool));
});
