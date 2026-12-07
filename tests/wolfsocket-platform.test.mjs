import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(
  new URL('../node_modules/wolfsocket/lib/Utils/validate-connection.js', import.meta.url),
  'utf8',
);

const platformMapping = source.match(/platform:\s*([\s\S]*?),\s*releaseChannel:/)?.[1];

test('Wolf Sockets identifies Desktop as WEB and Android as ANDROID', () => {
  assert.ok(platformMapping, 'Wolf Sockets user-agent platform mapping must exist');
  assert.match(platformMapping, /Platform\.ANDROID/);
  assert.match(platformMapping, /:\s*proto\.ClientPayload\.UserAgent\.Platform\.WEB/);
  assert.doesNotMatch(platformMapping, /Platform\.MACOS/);
});
