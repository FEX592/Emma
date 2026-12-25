import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCleanWhatsAppText, guardOutboundText } from '../apps/agent/outbound-guard.mjs';

test('formatCleanWhatsAppText converts markdown clutter to clean WhatsApp formatting while keeping paragraphs crisp', () => {
  const input = [
    '### **Server Status**',
    '',
    '',
    '',
    'Everything is **up and running** , and __all checks__ passed .',
    '',
    '• Check [Docs](https://example.com/a__b__c) for details',
    '* Restarted gateway cleanly',
    '◦ Cleared stale queue',
    '---',
    '*Note:* Keep port 3000 open.'
  ].join('\n');

  const out = formatCleanWhatsAppText(input);
  assert.equal(out, [
    '*Server Status*',
    '',
    'Everything is *up and running*, and *all checks* passed.',
    '',
    '- Check Docs: https://example.com/a__b__c for details',
    '- Restarted gateway cleanly',
    '- Cleared stale queue',
    '',
    '*Note:* Keep port 3000 open.'
  ].join('\n'));
});

test('formatCleanWhatsAppText preserves fenced code blocks, inline code, URLs, and dunder identifiers verbatim', () => {
  const code = [
    '```py',
    'def __init__(self):',
    '    # keep   spaces',
    '',
    '    return "**not bold**"',
    '```'
  ].join('\n');
  const input = `Check \`### not heading\` and \`__init__\` and https://example.com/**raw**:\n\n${code}\n\nDone!`;
  const out = formatCleanWhatsAppText(input);
  assert.ok(out.includes(code), 'fenced code block must remain byte-for-byte untouched');
  assert.ok(out.includes('`### not heading`'), 'inline code heading must remain untouched');
  assert.ok(out.includes('`__init__`'), 'inline code dunder must remain untouched');
  assert.ok(out.includes('https://example.com/**raw**'), 'URL must remain untouched');
});

test('guardOutboundText preserveParagraphs keeps clean spacing while stripping stage directions and robotic filler', () => {
  const raw = [
    "Here's what I found: *blushes*",
    '',
    '### Results',
    '',
    '**Build passed** on the first try.',
    '',
    '*snorts*',
    '',
    '- Tests: green',
    '- Lint: clean',
    '',
    'Let me know if you need anything else!'
  ].join('\n');

  const guarded = guardOutboundText(raw, { preserveParagraphs: true });
  assert.equal(guarded.ok, true);
  const formatted = formatCleanWhatsAppText(guarded.text);
  assert.equal(formatted, [
    '*Results*',
    '',
    '*Build passed* on the first try.',
    '',
    '- Tests: green',
    '- Lint: clean'
  ].join('\n'));
  assert.doesNotMatch(formatted, /blushes|snorts|Here's what I found|Let me know/i);
});

test('guardOutboundText preserves fenced code indentation and avoids deleting short standalone replies', () => {
  const withCode = '```js\nfunction ok() {\n  return   true;\n\n}\n```';
  const g1 = guardOutboundText(withCode, { preserveParagraphs: true });
  assert.equal(g1.ok, true);
  assert.equal(formatCleanWhatsAppText(g1.text), withCode);

  const g2 = guardOutboundText('Of course!', { preserveParagraphs: true });
  assert.equal(g2.ok, true);
  assert.equal(g2.text, 'Of course!');
});

test('formatCleanWhatsAppText handles markdown link whose label equals URL and leaves plain *bold* intact', () => {
  const out = formatCleanWhatsAppText('See [https://example.com/status](https://example.com/status) — *all green*.');
  assert.equal(out, 'See https://example.com/status — *all green*.');
});
