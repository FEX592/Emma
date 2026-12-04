import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { mkdir } from 'node:fs/promises';

export const SECRET_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CUSTOM_API_KEY', 'TTS_API_KEY'];

function parseEnvValue(raw) {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') return parsed;
    } catch {}
    return raw.slice(1, -1);
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  return raw;
}

export async function loadPrivateEnv(envFile) {
  let text = '';
  try { text = await readFile(envFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || Object.hasOwn(process.env, match[1])) continue;
    const value = parseEnvValue(match[2]);
    process.env[match[1]] = value;
  }
}

export function secretStatuses(env = process.env) {
  return SECRET_KEYS.map(name => ({ name, configured: Boolean(env[name]), storage: 'local-env' }));
}

export async function setSecret(envFile, name, value) {
  if (!SECRET_KEYS.includes(name)) throw Object.assign(new Error('Unsupported environment variable.'), { code: 'ENV_KEY_NOT_ALLOWED' });
  if (typeof value !== 'string' || value.length < 1 || value.length > 4096 || /[\r\n\0]/.test(value)) {
    throw Object.assign(new Error('Secret must be a single non-empty line no longer than 4096 characters.'), { code: 'ENV_VALUE_INVALID' });
  }
  await mkdir(dirname(envFile), { recursive: true, mode: 0o700 });
  let previous = '';
  try { previous = await readFile(envFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const lines = previous.split(/\r?\n/).filter(line => !line.match(new RegExp(`^\\s*${name}\\s*=`)));
  const kept = lines.filter(Boolean);
  const safeValue = JSON.stringify(value);
  const next = `${kept.join('\n')}${kept.length ? '\n' : ''}${name}=${safeValue}\n`;
  const temp = join(dirname(envFile), `.env-${process.pid}-${Date.now()}.tmp`);
  await writeFile(temp, next, { mode: 0o600, flag: 'wx' });
  await chmod(temp, 0o600).catch(() => {});
  await rename(temp, envFile);
  process.env[name] = value;
}

export async function unsetSecret(envFile, name) {
  if (!SECRET_KEYS.includes(name)) throw Object.assign(new Error('Unsupported environment variable.'), { code: 'ENV_KEY_NOT_ALLOWED' });
  await mkdir(dirname(envFile), { recursive: true, mode: 0o700 });
  let previous = '';
  try { previous = await readFile(envFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const lines = previous.split(/\r?\n/).filter(line => !line.match(new RegExp(`^\\s*${name}\\s*=`)));
  const kept = lines.filter(Boolean);
  const next = kept.length ? `${kept.join('\n')}\n` : '';
  const temp = join(dirname(envFile), `.env-${process.pid}-${Date.now()}.tmp`);
  await writeFile(temp, next, { mode: 0o600, flag: 'wx' });
  await chmod(temp, 0o600).catch(() => {});
  await rename(temp, envFile);
  delete process.env[name];
  return true;
}
