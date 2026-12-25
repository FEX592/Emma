import { ContextIntelligenceEngine } from '../apps/agent/context-intelligence.mjs';
import { COMPRESSION_INTENSITY } from '../apps/agent/context-compression.mjs';
import { verifyContextIntegrity } from '../apps/agent/context-integrity.mjs';
import { getProviderCacheSpec } from '../apps/agent/context-cache.mjs';
import { estimateMessageTokens } from '../apps/agent/context-budget.mjs';

/**
 * Reproducible comparative benchmark for EMMA's Context Intelligence subsystem.
 *
 * NOTE: Token counts are computed with EMMA's calibrated estimator, and prompt
 * cache dollar/token savings are MODELED using official published provider
 * multipliers (Anthropic read=0.1x/write=1.25x, OpenAI read=0.1x, Gemini
 * implicit read=0.1x/0.05x) — NOT live billed API invoices.
 */

const SYSTEM_PROMPT = [
  'You are EMMA (she/her), an autonomous software engineer and WhatsApp agent.',
  'Security policy: Never expose API keys, tokens, credentials, or internal errors.',
  'Never cold-DM group members. Obey owner limits and chat access boundaries strictly.',
  'Return exactly one valid JSON proposal object when no native tool call is emitted.',
  ...Array.from({ length: 45 }, (_, i) => `Core operating standard #${i + 1}: verify state changes before claiming completion and preserve exact identifiers across tool calls.`),
  '\n## Host hardware\nCPU=4 RAM=8GB DISK=50GB'
].join('\n');

const TOOLS = [
  { name: 'read_file', description: 'Read a workspace file slice', arguments: { type: 'object', properties: { path: { type: 'string' }, startLine: { type: 'integer' } } } },
  { name: 'write_file', description: 'Write a workspace file safely', arguments: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'run_command', description: 'Execute a bounded shell command', arguments: { type: 'object', properties: { command: { type: 'string' } } } },
  { name: 'whatsapp_operation', description: 'Execute WhatsApp gateway operations', arguments: { type: 'object', properties: { operation: { type: 'string' }, jid: { type: 'string' } } } }
];

const SCENARIOS = [
  {
    name: 'simple_chat',
    purpose: 'task',
    goal: 'Hey Emma, are you online?',
    intensity: COMPRESSION_INTENSITY.LIGHT,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: 'Task goal: Hey Emma, are you online?\nNow: 2026-12-25T10:00:00Z | Actor: owner\nChat access policy: {"dmPolicy":"owners_only"}' }
    ]
  },
  {
    name: 'complex_multi_step',
    purpose: 'task',
    goal: 'Audit authentication flow, run tests, and summarize findings',
    intensity: COMPRESSION_INTENSITY.MODERATE,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          'Task goal: Audit authentication flow, run tests, and summarize findings',
          'Chat access policy: {"dmPolicy":"owners_only","groupPolicy":"allowlist"}',
          'Persistent TODO list (2/4 done): ' + JSON.stringify([{ id: 't1', title: 'Read server.mjs', status: 'completed' }, { id: 't2', title: 'Check security.mjs', status: 'in_progress' }, { id: 't3', title: 'Run tests', status: 'pending' }], null, 2),
          'Observed context and prior tool results:\n' + [
            ...Array.from({ length: 28 }, (_, i) => `info audit step trace line ${i} file scanned clean no secrets detected`),
            'WARN: Session cookie check in apps/server/server.mjs:214 requires SameSite=Lax',
            'ERROR: AUTH_HEADER_MISSING returned during unauthenticated POST /api/tasks',
            ...Array.from({ length: 18 }, (_, i) => `info routine middleware registration entry ${i} ok`)
          ].join('\n')
        ].join('\n')
      }
    ]
  },
  {
    name: 'coding_debugging',
    purpose: 'task',
    goal: 'Fix ECONNRESET and HTTP 502 error in apps/gateway/baileys.mjs',
    intensity: COMPRESSION_INTENSITY.AGGRESSIVE,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          'Task goal: Fix ECONNRESET and HTTP 502 error in apps/gateway/baileys.mjs',
          'Observed context and prior tool results:\n' + [
            '\u001b[33mWARN retry loop started\u001b[0m',
            ...Array.from({ length: 50 }, () => 'INFO keepalive socket ping acknowledged cleanly ok'),
            'ERROR ECONNRESET at apps/gateway/baileys.mjs:445 during groupMetadata fetch',
            'ERROR HTTP 502 upstream gateway closed socket unexpectedly',
            'CRITICAL: Never silently swallow errors or fall back to fake delivery receipts.',
            ...Array.from({ length: 24 }, (_, i) => `DEBUG frame trace heartbeat payload chunk ${i} nominal`)
          ].join('\n')
        ].join('\n')
      }
    ]
  },
  {
    name: 'research_docs',
    purpose: 'task',
    goal: 'Compare prompt caching minimum token thresholds across OpenAI and Anthropic',
    intensity: COMPRESSION_INTENSITY.AGGRESSIVE,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          'Task goal: Compare prompt caching minimum token thresholds across OpenAI and Anthropic',
          'Documentation extract:\n' + [
            ...Array.from({ length: 24 }, (_, i) => `Overview paragraph ${i}: prompt caching improves repeated workflow latency and reduces repetitive boilerplate processing for enterprise teams.`),
            'Anthropic docs https://platform.claude.com/docs/en/build-with-claude/prompt-caching specify cache_control ephemeral breakpoints (max 4), read 0.1x, write 1.25x (5m) or 2.0x (1h), min 512-4096 tokens.',
            'OpenAI docs https://developers.openai.com/api/docs/guides/prompt-caching specify min 1024 tokens, 30m default / 12h TTL, read 0.1x.',
            ...Array.from({ length: 20 }, (_, i) => `Additional marketing guidance note ${i}: teams should monitor observability dashboards regularly for continuous improvement.`)
          ].join('\n')
        ].join('\n')
      }
    ]
  },
  {
    name: 'whatsapp_group_ops',
    purpose: 'task',
    goal: 'Check group metadata and mention Lily politely',
    intensity: COMPRESSION_INTENSITY.MODERATE,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          'Task goal: Check group metadata and mention Lily politely',
          'Chat access policy: {"groupPolicy":"allowlist","blockedGroupJids":[]}',
          JSON.stringify({
            groupJid: '120363000011223344@g.us',
            subject: 'Engineering Ops',
            participants: Array.from({ length: 25 }, (_, i) => ({
              id: `234800000${String(i).padStart(4, '0')}@s.whatsapp.net`,
              name: i === 4 ? 'Lily' : `Member_${i}`,
              admin: i === 0 ? 'superadmin' : null
            }))
          }, null, 2)
        ].join('\n')
      }
    ]
  }
];

function runBenchmark() {
  const engine = new ContextIntelligenceEngine();
  const rows = [];

  for (const sc of SCENARIOS) {
    const out = engine.optimizeRequest({
      messages: sc.messages,
      tools: TOOLS,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      purpose: sc.purpose,
      taskGoal: sc.goal,
      forceIntensity: sc.intensity
    });

    const sysPreserved = out.messages[0].content === sc.messages[0].content;
    const integrity = verifyContextIntegrity(
      sc.messages[1].content,
      out.messages[1].content,
      { category: 'tool_output' }
    );
    const savedPct = out.report.inputTokensBefore > 0
      ? Number(((out.report.tokensSaved / out.report.inputTokensBefore) * 100).toFixed(1))
      : 0;

    rows.push({
      scenario: sc.name,
      tokensBefore: out.report.inputTokensBefore,
      tokensAfter: out.report.inputTokensAfter,
      savedTokens: out.report.tokensSaved,
      savedPct,
      ratio: out.report.compressionRatio,
      prepMs: out.report.prepMs,
      protectedByteExact: sysPreserved,
      integrityOk: integrity.ok,
      integrityScore: integrity.score,
      sourceRefsArchived: out.report.sourceRefs.length
    });
  }

  // Long-running 6-turn workflow cache modeling (separate from compression)
  const longTurns = 6;
  const cacheEngine = new ContextIntelligenceEngine();
  const prefixTokensPerTurn = estimateMessageTokens({ role: 'system', content: SYSTEM_PROMPT }, 'anthropic') + 180;
  let warmHits = 0;
  for (let t = 0; t < longTurns; t += 1) {
    const res = cacheEngine.optimizeRequest({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT.replace('CPU=4', `CPU=${4 + (t % 2)}`) },
        { role: 'user', content: `Task goal: Continue long workflow turn ${t}` }
      ],
      tools: TOOLS,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      purpose: 'task'
    });
    if (res.cachePlan?.warm) warmHits += 1;
  }

  const aSpec = getProviderCacheSpec('anthropic', 'claude-sonnet-4-6');
  const uncachedCostUnits = prefixTokensPerTurn * longTurns;
  const modeledAnthropicCostUnits = (prefixTokensPerTurn * aSpec.writeMultiplier) + (prefixTokensPerTurn * warmHits * aSpec.readMultiplier);
  const modeledCacheSavingsPct = Number((((uncachedCostUnits - modeledAnthropicCostUnits) / uncachedCostUnits) * 100).toFixed(1));

  console.log(JSON.stringify({
    scenarios: rows,
    longRunningCacheModel: {
      note: 'Modeled from published Anthropic read=0.1x / write=1.25x multipliers (not billed live API)',
      turns: longTurns,
      warmHits,
      hitRate: Number((warmHits / longTurns).toFixed(3)),
      prefixTokensPerTurn,
      uncachedPrefixTokenUnits: uncachedCostUnits,
      modeledCachedTokenUnits: Math.round(modeledAnthropicCostUnits),
      modeledPrefixCostSavingsPct: modeledCacheSavingsPct
    },
    totals: {
      tokensBefore: rows.reduce((s, r) => s + r.tokensBefore, 0),
      tokensAfter: rows.reduce((s, r) => s + r.tokensAfter, 0),
      tokensSaved: rows.reduce((s, r) => s + r.savedTokens, 0),
      allProtectedByteExact: rows.every(r => r.protectedByteExact),
      allIntegrityOk: rows.every(r => r.integrityOk)
    }
  }, null, 2));
}

runBenchmark();
