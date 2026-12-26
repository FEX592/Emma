import { spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { resolve } from 'node:path';
import { secretStatuses } from './env.mjs';
import { redact } from './security.mjs';
import { DEFAULT_CHAT_ACCESS, validateChatAccess } from './settings.mjs';
import { capabilityStatus } from './capabilities.mjs';
import { inspectQuickActions } from '../../agent/quick-actions.mjs';
import { getDefaultHardwareCoordinator } from './hardware-parallel.mjs';

export function resolveProviderSecretKey(provider, settings = null, env = process.env) {
  const p = String(provider || settings?.provider || 'openai').trim().toLowerCase();
  if (p === 'anthropic') return 'ANTHROPIC_API_KEY';
  if (p === 'custom') return 'CUSTOM_API_KEY';
  if (p === 'nvidia' || p === 'nvidia-nim') return env?.CUSTOM_API_KEY ? 'CUSTOM_API_KEY' : 'NVIDIA_API_KEY';
  return 'OPENAI_API_KEY';
}

export function resolveTtsSecretStatus(settings = null, env = process.env) {
  const ttsProvider = String(settings?.ttsProvider || 'openai-compatible').trim().toLowerCase();
  const hasTtsKey = Boolean(env?.TTS_API_KEY);
  const hasNvidiaKey = ttsProvider === 'nvidia-nim' && Boolean(env?.NVIDIA_API_KEY);
  const hasOpenAiFallback = ttsProvider === 'openai-compatible' && !settings?.ttsEndpoint && Boolean(env?.OPENAI_API_KEY);
  return {
    ttsProvider,
    keyConfigured: hasTtsKey || hasNvidiaKey || hasOpenAiFallback,
    sourceVar: hasTtsKey ? 'TTS_API_KEY' : (hasNvidiaKey ? 'NVIDIA_API_KEY' : (hasOpenAiFallback ? 'OPENAI_API_KEY' : 'missing'))
  };
}

function summarizeLogs({ logger, level = null, tag = null, query = null, limit = 30 } = {}) {
  if (!logger || typeof logger.recent !== 'function') {
    return {
      available: false,
      note: 'Structured runtime log buffer is unavailable in this execution context.',
      entries: []
    };
  }
  return {
    available: true,
    stats: typeof logger.stats === 'function' ? logger.stats() : null,
    entries: logger.recent({ level, tag, query, limit })
  };
}

function canAccessPath(targetPath, mode = fsConstants.R_OK) {
  if (!targetPath) return false;
  try {
    accessSync(targetPath, mode);
    return true;
  } catch {
    return false;
  }
}

function collectSubsystemIssues({ store, gateway, settings, env, workspace, repoRoot, sandbox = null, resources = null }) {
  const issues = [];
  const suggestedRepairs = [];
  const stats = store?.systemStats?.();
  const integrity = store?.integrityCheck?.();
  if (integrity && !integrity.ok) {
    issues.push({ subsystem: 'database', severity: 'critical', code: 'DB_INTEGRITY_FAILED', summary: `SQLite integrity check reported errors: ${integrity.result.join(', ')}` });
  }
  if (stats?.wedgedInbound > 0) {
    issues.push({ subsystem: 'inbound_queue', severity: 'high', code: 'WEDGED_INBOUND_MESSAGES', summary: `${stats.wedgedInbound} inbound message(s) are stuck in processing/task_created with no running task.` });
    suggestedRepairs.push('recover_inbound_queue');
  }
  const runningTasks = Number(stats?.tasks?.running || 0) + Number(stats?.tasks?.queued || 0);
  if (runningTasks > 10) {
    issues.push({ subsystem: 'tasks', severity: 'medium', code: 'HIGH_OPEN_TASKS', summary: `${runningTasks} tasks are currently queued or running.` });
  }
  if (stats?.schedules?.failing?.length > 0) {
    issues.push({ subsystem: 'scheduler', severity: 'medium', code: 'FAILING_SCHEDULES', summary: `${stats.schedules.failing.length} scheduled task(s) recorded recent execution errors.` });
  }
  const gwState = gateway?.state?.();
  if (gwState && gwState.registered && gwState.state !== 'paired') {
    issues.push({ subsystem: 'whatsapp', severity: 'high', code: gwState.lastErrorCode || 'WHATSAPP_NOT_PAIRED', summary: `WhatsApp session is registered but currently "${gwState.state}".` });
    suggestedRepairs.push('reconnect_whatsapp');
  }
  const providerKey = resolveProviderSecretKey(settings?.provider, settings, env);
  if (settings && !env?.[providerKey]) {
    issues.push({ subsystem: 'provider', severity: 'high', code: 'PROVIDER_KEY_MISSING', summary: `Configured LLM provider "${settings.provider}" is missing ${providerKey}.` });
  }
  const ttsStatus = resolveTtsSecretStatus(settings, env);
  if (settings?.voiceEnabled && !ttsStatus.keyConfigured) {
    issues.push({ subsystem: 'tts', severity: 'low', code: 'TTS_KEY_MISSING', summary: `Voice replies are enabled (${ttsStatus.ttsProvider}) without an active TTS API key.` });
  }
  const qaInspect = inspectQuickActions(workspace || repoRoot);
  if (qaInspect.errors.length > 0) {
    issues.push({ subsystem: 'quick_actions', severity: 'medium', code: 'QUICK_ACTION_INVALID_FILES', summary: `${qaInspect.errors.length} quick action file(s) failed validation.` });
  }
  if (sandbox && typeof sandbox.status === 'function') {
    const sbStatus = sandbox.status();
    if (!sbStatus.initialized) {
      issues.push({ subsystem: 'sandbox', severity: 'low', code: 'SANDBOX_NOT_INITIALIZED', summary: 'Sandbox subsystem has not been initialized yet.' });
      suggestedRepairs.push('repair_sandbox');
    } else if (!sbStatus.recommended?.backend) {
      issues.push({ subsystem: 'sandbox', severity: 'medium', code: 'SANDBOX_NO_BACKEND', summary: 'No usable sandbox backend was discovered on this host.' });
    }
  }
  if (resources && typeof resources.status === 'function') {
    const resStatus = resources.status();
    if (!resStatus.initialized) {
      issues.push({ subsystem: 'resources', severity: 'low', code: 'RESOURCES_NOT_INITIALIZED', summary: 'Resource intelligence registry has not been initialized yet.' });
    }
  }
  return { issues, suggestedRepairs: [...new Set(suggestedRepairs)] };
}

export async function runDiagnostics(args = {}, {
  store = null,
  gateway = null,
  settings = null,
  env = process.env,
  logger = null,
  workspace = null,
  home = null,
  repoRoot = process.cwd(),
  capabilities = [],
  hardware = null,
  rateRegulator = null,
  sandbox = null,
  resources = null,
  contextIntelligence = null
} = {}) {
  const hw = hardware || getDefaultHardwareCoordinator();
  const scope = String(args.scope || '').trim();
  const limit = Number.isInteger(args.limit) ? Math.max(1, Math.min(50, args.limit)) : 12;

  if (scope === 'recent_failures') {
    const failures = store?.listFailedTasks?.(Number.isInteger(args.limit) ? args.limit : 8) || [];
    const recentErrorLogs = logger?.recent?.({ level: 'warn', limit: 10 }) || [];
    const stats = store?.systemStats?.();
    return {
      failures,
      ...(recentErrorLogs.length ? { recentLogWarnings: recentErrorLogs } : {}),
      ...(stats?.wedgedInbound ? { wedgedInbound: stats.wedgedInbound } : {})
    };
  }

  if (scope === 'task') {
    const detail = store?.taskDiagnosis?.(args.ref, 80);
    if (!detail) return null;
    const taskLogs = logger?.recent?.({ query: detail.ref, limit: 20 }) || [];
    return {
      ...detail,
      ...(taskLogs.length ? { relatedLogs: taskLogs } : {})
    };
  }

  if (scope === 'logs') {
    const logs = summarizeLogs({
      logger,
      level: args.level || null,
      tag: args.tag || null,
      query: args.query || null,
      limit: Number.isInteger(args.limit) ? args.limit : 30
    });
    const diagnostics = store?.listDiagnostics?.(Math.min(limit, 30)) || [];
    return { ...logs, recentDiagnostics: diagnostics };
  }

  if (scope === 'whatsapp') {
    const gwSnapshot = gateway?.diagnosticSnapshot?.() || gateway?.state?.() || { state: 'no gateway' };
    const selfIdentity = gateway?.selfIdentity?.() || {
      botJid: gwSnapshot?.botJid || null,
      botNumber: gwSnapshot?.botNumber || null,
      botLid: gwSnapshot?.botLid || null,
      botName: gwSnapshot?.botName || null
    };
    const rawAccess = store?.getSetting?.('whatsapp.chatAccess') || DEFAULT_CHAT_ACCESS;
    const access = validateChatAccess(rawAccess);
    const ownerNumbers = store?.getSetting?.('whatsapp.allowedNumbers') || [];
    const recentEvents = store?.listWhatsAppEvents?.({ limit: Math.min(limit, 20) }) || [];
    const stats = store?.systemStats?.();
    const gatewayLogs = logger?.recent?.({ tag: 'GATEWAY', limit: 15 }) || [];
    const waErrors = logger?.recent?.({ level: 'warn', query: 'whatsapp', limit: 10 }) || [];
    return {
      gateway: gwSnapshot,
      selfIdentity,
      ownerNumbers: ownerNumbers.map(n => `+${String(n).replace(/^\+/, '')}`),
      ownersConfigured: ownerNumbers.length,
      chatAccess: {
        dmPolicy: access.dmPolicy,
        groupPolicy: access.groupPolicy,
        groupReadMode: access.groupReadMode,
        nonOwnerTools: access.nonOwnerTools,
        blockedNumbersCount: access.blockedNumbers.length,
        blockedGroupsCount: access.blockedGroupJids.length,
        customGlobalSet: Boolean(access.customPolicies?.global),
        customChatOverrides: Object.keys(access.customPolicies?.chats || {}).length
      },
      waModules: (() => {
        const mods = store?.listWaModules?.() || [];
        return {
          total: mods.length,
          enabled: mods.filter(m => m.enabled).length,
          failing: mods.filter(m => m.consecutiveErrors > 0 || Boolean(m.lastError)).length
        };
      })(),
      inboundQueue: {
        statuses: stats?.inboundMessages || {},
        wedgedInbound: stats?.wedgedInbound || 0,
        unhandledEvents: stats?.unhandledEvents || 0
      },
      recentEvents: recentEvents.map(e => ({
        eventId: e.eventId,
        direction: e.direction,
        event: e.event,
        socketEvent: e.socketEvent,
        chatId: e.chatId,
        actionable: e.actionable,
        handled: e.handled,
        summary: redact(String(e.summary || '')).slice(0, 140),
        timestamp: e.timestamp
      })),
      gatewayLogs,
      warnings: waErrors
    };
  }

  if (scope === 'provider') {
    const provider = settings?.provider || 'unknown';
    const keyName = resolveProviderSecretKey(provider, settings, env);
    const ttsStatus = resolveTtsSecretStatus(settings, env);
    const providerLogs = logger?.recent?.({ tag: 'MODEL', limit: 12 }) || [];
    const ttsLogs = logger?.recent?.({ tag: 'TTS', limit: 12 }) || [];
    const recentDiags = (store?.listDiagnostics?.(25) || [])
      .filter(d => /^(?:PROVIDER|TTS|MODEL)_/.test(String(d.code || '')))
      .slice(0, 10);

    let probeResult = null;
    if (args.probe && settings?.endpoint) {
      try {
        const parsed = new URL(settings.endpoint);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
          const res = await fetch(parsed.origin, { method: 'HEAD', signal: controller.signal });
          probeResult = { reachable: true, host: parsed.host, status: res.status };
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        probeResult = { reachable: false, error: redact(String(err?.message || 'Probe failed')) };
      }
    }

    return {
      llm: {
        provider,
        model: settings?.model || null,
        endpointConfigured: Boolean(settings?.endpoint),
        endpointHost: settings?.endpoint ? (() => { try { return new URL(settings.endpoint).host; } catch { return 'invalid-url'; } })() : null,
        keyVar: keyName,
        keyConfigured: Boolean(env?.[keyName]),
        requestTimeoutMs: settings?.requestTimeoutMs ?? null,
        maxRetries: settings?.maxRetries ?? null
      },
      tts: {
        enabled: Boolean(settings?.voiceEnabled),
        provider: ttsStatus.ttsProvider,
        model: settings?.ttsModel || null,
        voice: settings?.ttsVoice || null,
        endpointConfigured: Boolean(settings?.ttsEndpoint),
        keyConfigured: ttsStatus.keyConfigured,
        keySource: ttsStatus.sourceVar
      },
      secretsConfigured: secretStatuses(env),
      rateRegulation: rateRegulator?.diagnostics?.() || null,
      recentRateEvents: (store?.listApiRateEvents?.({ limit: 15 }) || []).map(ev => ({
        ...ev,
        reason: redact(String(ev.reason || '')).slice(0, 160),
        details: JSON.parse(redact(JSON.stringify(ev.details || {})))
      })),
      ...(probeResult ? { probe: probeResult } : {}),
      recentProviderDiagnostics: recentDiags,
      recentModelLogs: providerLogs,
      recentTtsLogs: ttsLogs
    };
  }

  if (scope === 'rate_limits') {
    const snap = rateRegulator?.diagnostics?.() || { enabled: false, poolCount: 0, pools: [], recentDecisions: [], contextTelemetry: null };
    return {
      ...snap,
      provenanceLegend: {
        confirmed: 'Directly reported by provider HTTP response headers or 429 body.',
        local: 'Measured locally inside EMMA from admitted/reconciled requests.',
        estimated: 'Inferred adaptively by EMMA when provider omits explicit limits.',
        unknown: 'Not yet reported or observed; never treated as confirmed.'
      },
      contextCapacityLegend: {
        VERIFIED: 'Confirmed via live provider model metadata endpoint.',
        DOCUMENTED: 'From verified provider documentation/specs registry.',
        CONFIGURED: 'Explicitly configured by owner/administrator override.',
        ESTIMATED: 'Conservatively estimated from observed operational boundaries.',
        UNKNOWN: 'No verified or configured context limit; conservative budget applied.'
      },
      persistedProfiles: (store?.listApiRateProfiles?.() || []).map(p => ({
        ...p,
        lastThrottle: p.lastThrottle ? {
          ...p.lastThrottle,
          reason: redact(String(p.lastThrottle.reason || '')).slice(0, 200)
        } : null
      })),
      recentEvents: (store?.listApiRateEvents?.({ limit: Math.min(limit, 50) }) || []).map(ev => ({
        ...ev,
        reason: redact(String(ev.reason || '')).slice(0, 160),
        details: JSON.parse(redact(JSON.stringify(ev.details || {})))
      }))
    };
  }

  if (scope === 'context') {
    const activeCap = rateRegulator?.getModelCapacity?.({
      provider: settings?.provider || '',
      endpoint: settings?.endpoint || '',
      model: settings?.model || ''
    }) || null;
    const telemetry = rateRegulator?.contextDiagnostics?.()
      || rateRegulator?.diagnostics?.()?.contextTelemetry
      || null;
    return {
      activeModelCapacity: activeCap,
      contextTelemetry: telemetry,
      reasoningController: contextIntelligence?.reasoningController?.getTelemetry?.() || null
    };
  }

  if (scope === 'quick_actions') {
    const qaHealth = inspectQuickActions(workspace || repoRoot);
    const stats = store?.listQuickActionStats?.() || [];
    const recentRuns = store?.listQuickActionRuns?.({ limit }) || [];
    const recentEvents = store?.listWhatsAppEvents?.({ event: 'quick_action.executed', limit }) || [];
    return {
      executionMode: 'standalone',
      loadedCount: qaHealth.actions.length,
      errorCount: qaHealth.errors.length,
      errors: qaHealth.errors.slice(0, 10),
      actions: qaHealth.actions.slice(0, 50).map(a => ({ slug: a.slug, command: a.command, title: a.title })),
      stats: stats.slice(0, 30),
      recentRuns,
      recentEvents
    };
  }

  if (scope === 'automation') {
    const schedules = store?.db
      ? store.db.prepare('SELECT id,owner_actor_id AS ownerActorId,conversation_id AS conversationId,goal,cron_expression AS cronExpression,next_run_at AS nextRunAt,status,last_run_at AS lastRunAt,last_error AS lastError FROM scheduled_tasks ORDER BY updated_at DESC LIMIT 30').all()
      : [];
    const qaHealth = inspectQuickActions(workspace || repoRoot);
    const qaStats = store?.listQuickActionStats?.() || [];
    const recentQuickActionRuns = store?.listQuickActionRuns?.({ limit: 15 }) || [];
    const recentQuickActionEvents = store?.listWhatsAppEvents?.({ event: 'quick_action.executed', limit: 15 }) || [];
    const capState = await capabilityStatus({ repoRoot, home: home || workspace || repoRoot });
    return {
      waModules: (() => {
        const mods = store?.listWaModules?.() || [];
        return {
          executionMode: 'programmable_esm_runtime',
          total: mods.length,
          enabled: mods.filter(m => m.enabled).length,
          failing: mods.filter(m => m.consecutiveErrors > 0 || Boolean(m.lastError)).length,
          items: mods.slice(0, 30).map(m => ({
            id: m.id, name: m.name, entry: m.entry, enabled: m.enabled, bypassReadMode: m.bypassReadMode, consecutiveErrors: m.consecutiveErrors, lastError: m.lastError
          })),
          recentLogs: store?.listWaModuleLogs?.({ limit: 20 }) || []
        };
      })(),
      schedules: {
        total: schedules.length,
        failing: schedules.filter(s => Boolean(s.lastError)),
        items: schedules.slice(0, 20).map(s => ({
          id: s.id, status: s.status, cronExpression: s.cronExpression, nextRunAt: s.nextRunAt, lastError: s.lastError || null, goal: redact(String(s.goal || '')).slice(0, 120)
        }))
      },
      quickActions: {
        executionMode: 'standalone',
        loadedCount: qaHealth.actions.length,
        errorCount: qaHealth.errors.length,
        errors: qaHealth.errors.slice(0, 10),
        stats: qaStats.slice(0, 20),
        recentRuns: recentQuickActionRuns,
        recentExecutions: recentQuickActionEvents
      },
      capabilities: {
        loadedCount: Array.isArray(capabilities) ? capabilities.length : 0,
        status: capState
      }
    };
  }

  if (scope === 'database') {
    return {
      integrity: store?.integrityCheck?.() || null,
      stats: store?.systemStats?.() || null,
      memory: store?.memoryStats?.() || null
    };
  }

  if (scope === 'self_test') {
    return runSystemSelfTest({ repoRoot, workspace, store, gateway, settings, env, capabilities, logger, hardware: hw });
  }

  if (scope === 'sandbox') {
    if (!sandbox) return { available: false, note: 'Sandbox subsystem is not attached in this runtime context.' };
    const diag = await sandbox.diagnose(args.ref || null);
    const auditEntries = typeof sandbox.audit === 'function' ? await sandbox.audit({ limit: Math.min(limit, 30) }).catch(() => []) : [];
    return {
      available: true,
      ...diag,
      recentAudit: auditEntries
    };
  }

  if (scope === 'resources') {
    if (!resources) return { available: false, note: 'Resource intelligence subsystem is not attached in this runtime context.' };
    const diag = await resources.diagnose();
    return {
      available: true,
      ...diag
    };
  }

  if (scope === 'system') {
    const provider = settings?.provider || 'unknown';
    const keyName = resolveProviderSecretKey(provider, settings, env);
    const ttsStatus = resolveTtsSecretStatus(settings, env);
    const memUsage = process.memoryUsage();
    const healthSummary = collectSubsystemIssues({ store, gateway, settings, env, workspace, repoRoot, sandbox, resources });
    const hwSnapshot = await hw.snapshot().catch(() => hw.snapshotSync());
    const sbStatus = sandbox?.status?.() || null;
    const resStatus = resources?.status?.() || null;
    return {
      whatsapp: gateway?.diagnosticSnapshot?.() || gateway?.state?.() || { state: 'no gateway' },
      provider: {
        provider,
        model: settings?.model || null,
        endpointConfigured: Boolean(settings?.endpoint),
        keyConfigured: Boolean(env?.[keyName]),
        rateRegulation: rateRegulator?.diagnostics?.() || null
      },
      tts: {
        enabled: Boolean(settings?.voiceEnabled),
        provider: ttsStatus.ttsProvider,
        model: settings?.ttsModel || null,
        endpointConfigured: Boolean(settings?.ttsEndpoint),
        keyConfigured: ttsStatus.keyConfigured
      },
      hardware: {
        cpu: hwSnapshot.cpu,
        gpu: hwSnapshot.gpu,
        memory: hwSnapshot.memory,
        disk: hwSnapshot.disk,
        parallel: hwSnapshot.profile,
        activeWorkers: hwSnapshot.active,
        workerPools: hw.workerPoolStats?.() || null
      },
      sandbox: sbStatus ? {
        initialized: sbStatus.initialized,
        recommendedBackend: sbStatus.recommended?.backend || null,
        recommendedIsolation: sbStatus.recommended?.isolationLevel || null,
        environmentsCount: Array.isArray(sbStatus.environments) ? sbStatus.environments.length : 0,
        runningProcesses: Number(sbStatus.activeProcesses || 0),
        availableBackends: (sbStatus.backends || []).filter(b => b.usable || b.available).map(b => b.id)
      } : null,
      resources: resStatus ? {
        initialized: resStatus.initialized,
        stats: resStatus.stats,
        sources: resStatus.sources,
        sandboxIntegrated: resStatus.sandboxIntegrated
      } : null,
      database: store?.integrityCheck?.() || null,
      storageStats: store?.systemStats?.() || null,
      memory: store?.memoryStats?.() || null,
      runtime: {
        pid: process.pid,
        nodeVersion: process.version,
        uptimeSec: Math.round(process.uptime()),
        rssMb: Math.round(memUsage.rss / (1024 * 1024)),
        heapUsedMb: Math.round(memUsage.heapUsed / (1024 * 1024)),
        workspaceWritable: canAccessPath(workspace, fsConstants.W_OK),
        repoReadable: canAccessPath(repoRoot, fsConstants.R_OK)
      },
      capabilitiesCount: Array.isArray(capabilities) ? capabilities.length : 0,
      recentFailureCount: store?.listFailedTasks?.(20)?.length || 0,
      recentDiagnostics: (store?.listDiagnostics?.(8) || []).map(({ createdAt, level, code, summary }) => ({ createdAt, level, code, summary })),
      recentErrorLogs: logger?.recent?.({ level: 'error', limit: 6 }) || [],
      detectedIssues: healthSummary.issues,
      suggestedRepairs: healthSummary.suggestedRepairs
    };
  }

  return undefined;
}

export function runSystemSelfTest({
  repoRoot = process.cwd(),
  workspace = null,
  store = null,
  gateway = null,
  settings = null,
  env = process.env,
  capabilities = [],
  logger = null,
  hardware = null
} = {}) {
  const hw = hardware || getDefaultHardwareCoordinator();
  const checks = [];
  const criticalFiles = [
    'apps/server/server.mjs',
    'apps/server/lib/store.mjs',
    'apps/server/lib/hardware-parallel.mjs',
    'apps/server/lib/standalone-tools.mjs',
    'apps/server/lib/wa-event-runtime.mjs',
    'apps/server/lib/quick-action-engine.mjs',
    'apps/server/lib/diagnostics.mjs',
    'apps/agent/engine.mjs',
    'apps/agent/task-review.mjs',
    'apps/agent/quick-actions.mjs',
    'apps/agent/fast-dispatch.mjs',
    'apps/gateway/baileys.mjs',
    'config/emma-system-prompt.md',
    'index_tools.md'
  ];

  const missingFiles = criticalFiles.filter(rel => !canAccessPath(resolve(repoRoot, rel), fsConstants.R_OK));
  checks.push({
    name: 'critical_files',
    ok: missingFiles.length === 0,
    ...(missingFiles.length ? { missingFiles } : { verifiedCount: criticalFiles.length })
  });

  const syntaxTargets = criticalFiles.filter(rel => rel.endsWith('.mjs') && !missingFiles.includes(rel));
  const syntaxErrors = [];
  for (const rel of syntaxTargets) {
    const abs = resolve(repoRoot, rel);
    const run = spawnSync(process.execPath, ['--check', abs], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 4000,
      shell: false
    });
    if (run.status !== 0) {
      syntaxErrors.push({ file: rel, error: redact(String(run.stderr || run.error?.message || 'Syntax check failed')).slice(0, 260) });
    }
  }
  checks.push({
    name: 'module_syntax',
    ok: syntaxErrors.length === 0,
    checkedFiles: syntaxTargets.length,
    ...(syntaxErrors.length ? { syntaxErrors } : {})
  });

  const qaInspect = inspectQuickActions(workspace || repoRoot);
  checks.push({
    name: 'quick_actions',
    ok: qaInspect.errors.length === 0,
    loadedCount: qaInspect.actions.length,
    ...(qaInspect.errors.length ? { errors: qaInspect.errors.slice(0, 8) } : {})
  });

  const dbCheck = store?.integrityCheck?.() || { ok: false, result: ['store_unavailable'] };
  checks.push({ name: 'sqlite_integrity', ...dbCheck });

  const { issues, suggestedRepairs } = collectSubsystemIssues({ store, gateway, settings, env, workspace, repoRoot });
  if (syntaxErrors.length > 0) {
    issues.unshift({
      subsystem: 'code',
      severity: 'critical',
      code: 'MODULE_SYNTAX_ERROR',
      summary: `${syntaxErrors.length} core module(s) failed Node syntax validation (${syntaxErrors.map(e => e.file).join(', ')}).`
    });
  }
  if (missingFiles.length > 0) {
    issues.unshift({
      subsystem: 'filesystem',
      severity: 'critical',
      code: 'CRITICAL_FILES_MISSING',
      summary: `Missing core runtime file(s): ${missingFiles.join(', ')}.`
    });
  }

  const hwSnap = hw.snapshotSync();
  return {
    ok: checks.every(c => c.ok) && issues.filter(i => i.severity === 'critical' || i.severity === 'high').length === 0,
    checkedAt: new Date().toISOString(),
    checks,
    hardware: {
      cpu: hwSnap.cpu,
      gpu: hwSnap.gpu,
      memory: hwSnap.memory,
      disk: hwSnap.disk,
      parallel: hwSnap.profile
    },
    capabilitiesLoaded: Array.isArray(capabilities) ? capabilities.length : 0,
    logStats: logger?.stats?.() || null,
    issues,
    suggestedRepairs
  };
}
