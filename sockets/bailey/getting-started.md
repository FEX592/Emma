# Wolf Sockets getting started

## Package baseline

EMMA follows the npm `latest` dist-tag for `wolfsocket`, a WOLF TECH fork of Baileys with an ESM `makeWASocket` entry point and a Node.js 20 or later requirement. At review time, `latest` resolves to `1.1.0`; pnpm records the exact resolved artifact in its lockfile. EMMA requires Node.js 22.13 or later. The package documents API compatibility with Baileys and adds group-status, article-card, Markdown-table, and sticker capabilities. Verify the installed package and its types before relying on fork-specific behavior.

## EMMA admission procedure

1. Keep `"wolfsocket": "latest"` in `package.json`; use `pnpm update wolfsocket --latest` to refresh the lockfile, not npm.
2. Review the package tarball, registry integrity, lifecycle scripts, and dependency tree before upgrading it.
3. Confirm the exports used by `apps/gateway/baileys.mjs` and the installed declarations.
4. Keep the live package import and socket ownership in that gateway adapter.
5. Test auth persistence, LID mapping, event shapes, reconnect behavior, and outbound-host controls.
6. Treat mocked contract tests as adapter tests only; they do not establish live WhatsApp account connectivity.
7. Re-review the exact resolved artifact and lockfile whenever the `latest` tag moves.

Sources: <https://www.npmjs.com/package/wolfsocket>, <https://registry.npmjs.org/wolfsocket/-/wolfsocket-1.1.0.tgz>, <https://github.com/wolvarex-254/wolfsocket>, <https://baileys.wiki/installation>.
