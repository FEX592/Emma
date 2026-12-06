import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Store } from '../apps/server/lib/store.mjs';
import { executeTool } from '../apps/agent/engine.mjs';
import {
  findQuickActions,
  getQuickAction,
  listQuickActions,
  parseBotLaunchCommand,
  resolveQuickActionParams,
  resolveStepTemplates,
  runQuickAction
} from '../apps/agent/quick-actions.mjs';

function resolveEmmaHome() {
  const homeDir = resolve(process.env.HOME || '.');
  const rawHome = process.env.EMMA_HOME
    ? String(process.env.EMMA_HOME).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir)
    : resolve(homeDir, '.emma');
  return resolve(rawHome);
}

function parseCliArgs(argv) {
  let dryRun = false;
  let chatId = process.env.EMMA_QA_CHAT_ID || 'local-dashboard';
  let workspace = process.env.EMMA_QA_WORKSPACE ? resolve(process.env.EMMA_QA_WORKSPACE) : process.cwd();
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') {
      dryRun = true;
    } else if (arg === '--chat' && argv[i + 1]) {
      chatId = argv[i + 1];
      i += 1;
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspace = resolve(argv[i + 1]);
      i += 1;
    } else {
      positional.push(arg);
    }
  }
  return { dryRun, chatId, workspace, positional };
}

async function openOptionalStore(home) {
  const dbPath = join(home, 'data', 'emma.sqlite');
  if (!existsSync(dbPath)) return null;
  return new Store(dbPath).open();
}

async function main() {
  const { dryRun, chatId, workspace, positional } = parseCliArgs(process.argv.slice(2));
  const [first, ...rest] = positional;

  if (!first || first === 'list' || first === '--help' || first === '-h') {
    const actions = listQuickActions(workspace);
    if (!first || first === 'list') {
      console.log(JSON.stringify({
        workspace,
        count: actions.length,
        actions: actions.map(a => ({
          command: a.command,
          slug: a.slug,
          description: a.description,
          parameters: a.parameters,
          combines: a.combines
        }))
      }, null, 2));
      return;
    }
    console.log('Usage: pnpm run qa -- [list | find <words> | inspect <slug> | /command [key=val ...]] [--dry-run] [--chat <jid>]');
    return;
  }

  if (first === 'find') {
    const query = rest.join(' ').trim();
    if (!query) throw new Error('Provide one or more search words.');
    const matches = findQuickActions(query, workspace);
    console.log(JSON.stringify({
      query,
      count: matches.length,
      actions: matches.map(a => ({
        command: a.command,
        slug: a.slug,
        title: a.title,
        description: a.description,
        parameters: a.parameters
      }))
    }, null, 2));
    return;
  }

  if (first === 'inspect') {
    const target = rest[0];
    if (!target) throw new Error('Provide a quick action slug or /command to inspect.');
    const def = getQuickAction(target, workspace);
    if (!def) throw new Error(`Quick action "${target}" not found.`);
    console.log(JSON.stringify(def, null, 2));
    return;
  }

  const rawTokens = first === 'run' ? rest : [first, ...rest];
  const targetCmd = String(rawTokens[0] || '').trim();
  const normalizedCmd = targetCmd.startsWith('/') ? targetCmd : `/${targetCmd}`;
  const cliTokens = [normalizedCmd, ...rawTokens.slice(1)];
  const parsed = parseBotLaunchCommand(cliTokens, workspace);
  if (!parsed?.matched) {
    throw new Error(`Quick action "${normalizedCmd}" not found. Run "pnpm run qa -- list" to see available launch codes.`);
  }

  const definition = getQuickAction(parsed.slug, workspace);
  if (dryRun) {
    const resolvedParams = resolveQuickActionParams(definition, parsed.params, {
      chatId,
      actorId: 'local-owner',
      actorRole: 'owner'
    });
    const previewSteps = definition.steps.map(step => ({
      alias: step.alias,
      tool: step.tool,
      optional: Boolean(step.optional),
      arguments: resolveStepTemplates(step.arguments || {}, resolvedParams, {}, {
        shellSafe: step.tool === 'run_command',
        optionalVars: new Set((definition.parameters || []).filter(param => !param.required && (param.default === undefined || param.default === '')).map(param => param.name)),
        allowUnresolved: true
      })
    }));
    console.log(JSON.stringify({
      dryRun: true,
      command: definition.command,
      slug: definition.slug,
      params: resolvedParams,
      steps: previewSteps
    }, null, 2));
    return;
  }

  const home = resolveEmmaHome();
  const store = await openOptionalStore(home);
  try {
    const res = await runQuickAction({
      nameOrCommand: cliTokens,
      workspace,
      store,
      runtimeContext: {
        chatId,
        actorId: 'local-owner',
        actorRole: 'owner'
      },
      executeStep: (tool, args, meta) => executeTool(tool, args, {
        workspace,
        store,
        taskId: `cli-qa-${definition.slug}`,
        actorId: 'local-owner',
        actorRole: 'owner',
        conversationId: chatId,
        env: meta?.env || process.env
      })
    });
    console.log(JSON.stringify(res, null, 2));
  } finally {
    store?.close?.();
  }
}

main().catch(error => {
  console.error(JSON.stringify({ ok: false, code: error?.code || 'QUICK_ACTION_CLI_ERROR', message: error?.message || String(error) }, null, 2));
  process.exitCode = 1;
});
