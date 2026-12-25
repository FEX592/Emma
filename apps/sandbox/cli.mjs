#!/usr/bin/env node
import { createSandboxManager } from './manager.mjs';
import { createSandboxServer } from './server.mjs';

function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  let afterDash = false;
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDash) { rest.push(token); continue; }
    if (token === '--') { afterDash = true; continue; }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) flags[token.slice(2, eq)] = token.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[token.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        flags[token.slice(2)] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { flags, positionals, rest };
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const { flags, positionals, rest } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0] || 'status';
  const home = typeof flags.home === 'string' ? flags.home : null;

  if (cmd === 'serve') {
    const port = Number(flags.port || process.env.EMMA_SANDBOX_PORT || 3099);
    const srv = await createSandboxServer({ home, port });
    console.log(`EMMA Sandbox server listening on http://${srv.host}:${srv.port} (home: ${srv.manager.home}, tokenFile: ${srv.tokenFile})`);
    const stop = async () => { await srv.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  const sb = createSandboxManager({ home });
  await sb.init({ skipLiveProbes: Boolean(flags['skip-probes']) });

  try {
    if (cmd === 'init' || cmd === 'status') {
      printJson(sb.status());
      return;
    }
    if (cmd === 'discover' || cmd === 'backends') {
      printJson(await sb.discover({ force: true }));
      return;
    }
    if (cmd === 'config') {
      const sub = positionals[1] || 'get';
      if (sub === 'get') {
        printJson(sb.getConfig());
        return;
      }
      if (sub === 'set') {
        const patch = positionals[2] ? JSON.parse(positionals[2]) : {};
        printJson(await sb.updateConfig(patch));
        return;
      }
    }
    if (cmd === 'env') {
      const sub = positionals[1] || 'list';
      if (sub === 'list') {
        printJson({ environments: sb.listEnvironments() });
        return;
      }
      if (sub === 'create') {
        const id = positionals[2];
        printJson(await sb.createEnvironment({
          ...(id ? { id } : {}),
          ...(flags.backend ? { backend: String(flags.backend) } : {}),
          ...(flags.network ? { networkMode: String(flags.network) } : {}),
          ...(flags.image ? { image: String(flags.image) } : {}),
          ...(flags.memory ? { limits: { memoryMb: Number(flags.memory) } } : {})
        }));
        return;
      }
      if (sub === 'inspect') {
        const rec = sb.getEnvironment(positionals[2]);
        if (!rec) throw new Error(`Environment "${positionals[2]}" not found.`);
        printJson(rec);
        return;
      }
      if (sub === 'rm' || sub === 'delete') {
        printJson(await sb.removeEnvironment(positionals[2], { preserveWorkspace: !flags['remove-workspace'] }));
        return;
      }
    }
    if (cmd === 'exec') {
      const envId = positionals[1];
      const command = rest.length ? rest.join(' ') : positionals.slice(2).join(' ');
      const res = await sb.exec(envId, {
        command,
        ...(flags.timeout ? { timeoutMs: Number(flags.timeout) } : {}),
        ...(flags.network ? { networkMode: String(flags.network) } : {})
      });
      printJson(res);
      if (res.exitCode !== 0) process.exitCode = res.exitCode ?? 1;
      return;
    }
    if (cmd === 'script') {
      const envId = positionals[1];
      const runtime = positionals[2] || 'python';
      const code = positionals.slice(3).join(' ');
      const res = await sb.exec(envId, { runtime, code });
      printJson(res);
      if (res.exitCode !== 0) process.exitCode = res.exitCode ?? 1;
      return;
    }
    if (cmd === 'bg') {
      const envId = positionals[1];
      const name = positionals[2] || 'service';
      const command = rest.join(' ');
      printJson(await sb.exec(envId, { name, command, background: true }));
      return;
    }
    if (cmd === 'ps') {
      printJson({ processes: await sb.processes(positionals[1] || null) });
      return;
    }
    if (cmd === 'logs') {
      printJson(await sb.readProcessLogs(positionals[1], positionals[2]));
      return;
    }
    if (cmd === 'stop') {
      printJson(await sb.stopProcess(positionals[1], positionals[2]));
      return;
    }
    if (cmd === 'file') {
      const envId = positionals[1];
      const action = positionals[2] || 'list';
      const path = positionals[3] || '.';
      const content = positionals[4];
      printJson(await sb.files(envId, { action, path, content, recursive: Boolean(flags.recursive) }));
      return;
    }
    if (cmd === 'install') {
      const envId = positionals[1];
      const manager = positionals[2] || 'auto';
      const packages = positionals.slice(3);
      printJson(await sb.installRuntime(envId, { manager, packages }));
      return;
    }
    if (cmd === 'diagnose') {
      const report = await sb.diagnose(positionals[1] || null);
      printJson(report);
      if (!report.ok) process.exitCode = 1;
      return;
    }
    if (cmd === 'repair') {
      printJson(await sb.repair(positionals[1] || null, { dryRun: Boolean(flags['dry-run']) }));
      return;
    }
    if (cmd === 'audit') {
      printJson({ entries: await sb.audit({ limit: Number(flags.limit || 50), envId: positionals[1] || null }) });
      return;
    }
    throw new Error(`Unknown sandbox command "${cmd}". Available: init, status, discover, backends, config, env, exec, script, bg, ps, logs, stop, file, install, diagnose, repair, audit, serve`);
  } finally {
    if (cmd !== 'serve') await sb.close();
  }
}

main().catch(err => {
  console.error(JSON.stringify({ ok: false, error: { code: err?.code || 'SANDBOX_CLI_ERROR', message: err?.message || String(err) } }));
  process.exit(1);
});
