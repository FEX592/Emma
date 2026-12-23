import { readFile } from 'node:fs/promises';
import { execSync } from 'node:child_process';
import readline from 'node:readline';
import { resolve } from 'node:path';

async function promptUser(query) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(query, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main() {
  const root = resolve('.');
  let pkg;
  try {
    pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch {
    return;
  }

  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const depNames = Object.keys(deps);
  if (depNames.length === 0) return;

  console.log('Inspecting installed dependencies for updates...');
  let outdatedRaw = '';
  try {
    const hasPnpm = (() => {
      try { execSync('pnpm --version', { stdio: 'ignore' }); return true; } catch { return false; }
    })();
    const cmd = hasPnpm ? 'pnpm outdated --json' : 'npm outdated --json';
    outdatedRaw = execSync(cmd, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (err) {
    outdatedRaw = err.stdout || '';
  }

  if (!outdatedRaw.trim()) {
    console.log('All dependencies are up to date.');
    return;
  }

  let outdatedObj = {};
  try {
    outdatedObj = JSON.parse(outdatedRaw);
  } catch {
    // some managers return plain text or different json format
    console.log('Updates are available.');
    return;
  }

  const outdatedEntries = Object.entries(outdatedObj);
  if (outdatedEntries.length === 0) {
    console.log('All dependencies are up to date.');
    return;
  }

  console.log('\nAvailable dependency updates:');
  for (const [name, info] of outdatedEntries) {
    const current = info.current || info.wanted || 'unknown';
    const latest = info.latest || 'unknown';
    console.log(` - ${name}: current ${current} -> latest ${latest}`);
  }

  const choice = (await promptUser('\nDo you want to apply these updates? [Y]es / [N]o / [S]elect: ')).toUpperCase();
  if (choice === 'N' || choice === 'NO') {
    console.log('Skipping updates, continuing with existing dependencies...');
    return;
  }

  const hasPnpm = (() => {
    try { execSync('pnpm --version', { stdio: 'ignore' }); return true; } catch { return false; }
  })();

  if (choice === 'S' || choice === 'SELECT') {
    const selectedList = [];
    for (const [name] of outdatedEntries) {
      const ans = (await promptUser(`Upgrade package "${name}"? [y/N]: `)).toLowerCase();
      if (ans === 'y' || ans === 'yes') {
        selectedList.push(name);
      }
    }
    if (selectedList.length === 0) {
      console.log('No packages selected for upgrade.');
      return;
    }
    console.log(`Upgrading selected packages: ${selectedList.join(', ')}...`);
    const cmd = hasPnpm ? `pnpm add ${selectedList.map(n => `${n}@latest`).join(' ')}` : `npm install ${selectedList.map(n => `${n}@latest`).join(' ')}`;
    execSync(cmd, { cwd: root, stdio: 'inherit' });
    console.log('Selected dependencies updated successfully.');
  } else {
    // Default Y
    console.log('Upgrading all dependencies...');
    const cmd = hasPnpm ? 'pnpm update' : 'npm update';
    execSync(cmd, { cwd: root, stdio: 'inherit' });
    console.log('All dependencies updated successfully.');
  }
}

main().catch(err => {
  console.error('Dependency update check error:', err?.message || err);
});
