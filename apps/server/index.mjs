import { mkdir, chmod } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadPrivateEnv } from './lib/env.mjs';
import { createApp } from './server.mjs';

const home = resolve(process.env.EMMA_HOME || resolve(process.env.HOME || '.', '.emma'));
await mkdir(home, { recursive: true, mode: 0o700 });
await chmod(home, 0o700).catch(() => {});
await loadPrivateEnv(resolve(home, '.env'));
const host = process.env.EMMA_HOST || '127.0.0.1';
const port = Number(process.env.EMMA_PORT || 3000);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('EMMA_PORT must be an integer from 1024 through 65535.');
if (!['127.0.0.1', '::1', 'localhost'].includes(host) && process.env.EMMA_ALLOW_REMOTE !== '1') throw new Error('Refusing non-loopback bind; set EMMA_ALLOW_REMOTE=1 only behind trusted authentication and TLS.');
const app = await createApp({ home, host, port, allowRemote: process.env.EMMA_ALLOW_REMOTE === '1' });
app.server.listen(port, host, () => console.log(`EMMA control plane listening on http://${host}:${port} (adapter=${app.pairing.adapter.kind}; live WhatsApp integration=${app.pairing.adapter.liveIntegration ? 'enabled' : 'disabled'})`));
const shutdown = () => app.close();
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
