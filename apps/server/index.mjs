import { mkdir, chmod } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadPrivateEnv } from './lib/env.mjs';
import { createApp } from './server.mjs';

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason?.message || reason);
});


const homeDir = resolve(process.env.HOME || '.');
const rawHome = process.env.EMMA_HOME ? String(process.env.EMMA_HOME).replace(/^\$HOME(?=\/|$)/, homeDir).replace(/^~(?=\/|$)/, homeDir) : resolve(homeDir, '.emma');
const home = resolve(rawHome);
await mkdir(home, { recursive: true, mode: 0o700 });
await chmod(home, 0o700).catch(() => {});
await loadPrivateEnv(resolve(home, '.env'));
const agentRoot = resolve('/');
const isManagedContainer = Boolean(process.env.APPLET_ID || process.env.K_SERVICE);
const host = process.env.EMMA_HOST || (isManagedContainer ? '0.0.0.0' : '127.0.0.1');
const port = Number(process.env.EMMA_PORT || (isManagedContainer ? process.env.PORT : undefined) || 3000);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('EMMA_PORT must be an integer from 1024 through 65535.');
const allowRemote = process.env.EMMA_ALLOW_REMOTE === '1' || process.env.EMMA_ALLOW_REMOTE === 'true' || host === '0.0.0.0' || isManagedContainer;
if (!['127.0.0.1', '::1', 'localhost', '0.0.0.0'].includes(host) && !allowRemote) throw new Error('Refusing non-loopback bind; set EMMA_ALLOW_REMOTE=1 only behind trusted authentication and TLS.');
const app = await createApp({ home, agentRoot, host, port, allowRemote });
app.server.listen(port, host, () => console.log(`EMMA control plane listening on http://${host}:${port} (adapter=${app.pairing.adapter.kind}; live WhatsApp integration=${app.pairing.adapter.liveIntegration ? 'enabled' : 'disabled'})`));
const shutdown = () => app.close();
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
