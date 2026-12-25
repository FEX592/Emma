import { createServer } from 'node:http';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { constantTimeEqual, isAllowedHost, newSessionSecret, redact } from '../server/lib/security.mjs';
import { createSandboxManager } from './manager.mjs';

const MAX_BODY = 256 * 1024;

function send(res, status, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': data.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer'
  });
  res.end(data);
}

async function readJson(req) {
  const parts = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) {
      throw Object.assign(new Error('Request body too large.'), { status: 413, code: 'BODY_TOO_LARGE' });
    }
    parts.push(chunk);
  }
  if (!total) return {};
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Malformed JSON.'), { status: 400, code: 'INVALID_JSON' });
  }
}

export async function createSandboxServer({
  home = null,
  host = '127.0.0.1',
  port = 3099,
  token = null,
  manager = null
} = {}) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Standalone sandbox server binds to loopback only for safety.');
  }
  const sb = manager || createSandboxManager({ home });
  await sb.init();

  const tokenFile = join(sb.home, 'sandbox-token');
  let activeToken = String(token || process.env.EMMA_SANDBOX_TOKEN || '').trim();
  let generated = false;
  if (!activeToken) {
    activeToken = (await readFile(tokenFile, 'utf8').catch(() => '')).trim();
  }
  if (!activeToken) {
    activeToken = newSessionSecret();
    await writeFile(tokenFile, `${activeToken}\n`, { mode: 0o600 });
    await chmod(tokenFile, 0o600).catch(() => {});
    generated = true;
  }

  const isAuth = (req) => {
    const hdr = String(req.headers.authorization || '').trim();
    if (!hdr.toLowerCase().startsWith('bearer ')) return false;
    return constantTimeEqual(hdr.slice(7).trim(), activeToken);
  };

  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host, { bindHost: host })) {
        return send(res, 403, { error: { code: 'HOST_REJECTED', summary: 'Invalid Host header.' } });
      }
      const url = new URL(req.url || '/', `http://${host}:${port}`);
      const p = url.pathname;

      if (req.method === 'GET' && p === '/health') {
        return send(res, 200, { ok: true, service: 'emma-sandbox', home: sb.home });
      }
      if (!isAuth(req)) {
        return send(res, 401, { error: { code: 'AUTH_REQUIRED', summary: 'Provide Authorization: Bearer <sandbox-token>.' } });
      }

      if (req.method === 'GET' && p === '/v1/status') return send(res, 200, sb.status());
      if (req.method === 'POST' && p === '/v1/discover') return send(res, 200, await sb.discover({ force: true }));
      if (req.method === 'GET' && p === '/v1/config') return send(res, 200, sb.getConfig());
      if (req.method === 'PUT' && p === '/v1/config') return send(res, 200, await sb.updateConfig(await readJson(req)));
      if (req.method === 'GET' && p === '/v1/audit') {
        const limit = Number(url.searchParams.get('limit') || 50);
        const envId = url.searchParams.get('envId') || null;
        return send(res, 200, { entries: await sb.audit({ limit, envId }) });
      }
      if (req.method === 'GET' && p === '/v1/diagnose') return send(res, 200, await sb.diagnose());
      if (req.method === 'POST' && p === '/v1/repair') {
        const body = await readJson(req);
        return send(res, 200, await sb.repair(body.envId || null, { reconstruct: body.reconstruct !== false, dryRun: Boolean(body.dryRun) }));
      }
      if (req.method === 'GET' && p === '/v1/environments') return send(res, 200, { environments: sb.listEnvironments() });
      if (req.method === 'POST' && p === '/v1/environments') return send(res, 201, await sb.createEnvironment(await readJson(req)));

      const envMatch = p.match(/^\/v1\/environments\/([^/]+)(?:\/(.+))?$/);
      if (envMatch) {
        const envId = decodeURIComponent(envMatch[1]);
        const sub = envMatch[2] || '';
        if (!sub) {
          if (req.method === 'GET') {
            const envRec = sb.getEnvironment(envId);
            return envRec ? send(res, 200, envRec) : send(res, 404, { error: { code: 'SANDBOX_ENV_NOT_FOUND', summary: 'Environment not found.' } });
          }
          if (req.method === 'PUT') return send(res, 200, await sb.updateEnvironment(envId, await readJson(req)));
          if (req.method === 'DELETE') {
            const preserve = url.searchParams.get('removeWorkspace') !== '1';
            return send(res, 200, await sb.removeEnvironment(envId, { preserveWorkspace: preserve }));
          }
        }
        if (sub === 'exec' && req.method === 'POST') return send(res, 200, await sb.exec(envId, await readJson(req)));
        if (sub === 'files' && req.method === 'POST') return send(res, 200, await sb.files(envId, await readJson(req)));
        if (sub === 'install' && req.method === 'POST') return send(res, 200, await sb.installRuntime(envId, await readJson(req)));
        if (sub === 'processes' && req.method === 'GET') return send(res, 200, { processes: await sb.processes(envId) });
        const procMatch = sub.match(/^processes\/([^/]+)(?:\/logs)?$/);
        if (procMatch) {
          const procId = decodeURIComponent(procMatch[1]);
          if (sub.endsWith('/logs') && req.method === 'GET') return send(res, 200, await sb.readProcessLogs(envId, procId));
          if (req.method === 'DELETE') return send(res, 200, await sb.stopProcess(envId, procId));
        }
        if (sub === 'diagnose' && req.method === 'GET') return send(res, 200, await sb.diagnose(envId));
        if (sub === 'repair' && req.method === 'POST') return send(res, 200, await sb.repair(envId, await readJson(req)));
      }

      return send(res, 404, { error: { code: 'NOT_FOUND', summary: 'Sandbox route not found.' } });
    } catch (err) {
      const code = String(err?.code || 'SANDBOX_ERROR');
      const status = err?.status || (code.endsWith('NOT_FOUND') ? 404 : (code.endsWith('EXISTS') ? 409 : (code.includes('INVALID') || code.includes('ESCAPE') || code.includes('DENIED') ? 400 : 500)));
      return send(res, status, { error: { code, summary: redact(err?.message || 'Sandbox request failed.') } });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, resolveListen);
  });

  return {
    server,
    manager: sb,
    host,
    port: server.address().port,
    tokenFile,
    tokenGenerated: generated,
    close: async () => {
      await new Promise(resolveClose => server.close(() => resolveClose()));
      await sb.close();
    }
  };
}
