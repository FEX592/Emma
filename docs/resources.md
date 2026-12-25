# EMMA Universal Resource Intelligence (`apps/resources/`)

A discovery-first, extensible resource intelligence subsystem that helps EMMA discover, evaluate, inspect, adopt, and safely acquire external skills, documentation, packages, repositories, templates, and authorized defensive security tools.

## Architecture

| Module | Responsibility |
| :--- | :--- |
| `apps/resources/constants.mjs` | Categories (`skill`, `documentation`, `package`, `framework`, `sdk`, `tool`, `repository`, `template`, `reference`, `quick_action`, `procedure`), domains, ecosystems, SSRF-safe URL validation, package/version sanitizers |
| `apps/resources/seed-sources.mjs` | Lightweight directory pointers covering frontend/UI/animation/3D, backend/DB, defensive security, Android/cross-platform/desktop, AI/agents/testing, and skill ecosystems (no fabricated versions) |
| `apps/resources/docs-intel.mjs` | HTML stripping, `llms.txt` parser, markdown section extraction, code example extraction, deprecation signal detection, project dependency inspection |
| `apps/resources/registry.mjs` | Metadata registry (`registry.json`) kept strictly separate from artifacts (`cache/`, `docs/`, `skills/`), inverted token index, TTL cache, integrity check |
| `apps/resources/sources.mjs` | Live adapters for `npm`, `pypi`, `crates`, `pubdev`, `go`, `maven`, `github`, SSRF-safe docs/`llms.txt` fetcher (checks redirects too), and local skill scanner |
| `apps/resources/manager.mjs` | Candidate evaluation (reuses existing deps, flags deprecated/archived/missing license, blocks offensive abuse patterns), skill adoption/removal, sandbox-integrated acquisition with rollback on failure, defensive scanner probe, post-task learning review |
| `apps/resources/cli.mjs` | Standalone CLI (`status`, `discover`, `inspect`, `eval`, `skills`, `adopt-skill`, `remove-skill`, `acquire`, `security`, `diagnose`, `cleanup`, `deps`) |

## Key Design Boundaries

1. **Skills Stay Separate from Tools & Sockets**: Adopted external skills live in `$EMMA_HOME/resources/skills/<slug>/SKILL.md` with frontmatter metadata and provenance. They are never silently registered as executable tools or WhatsApp socket operations.
2. **Discovery-First, Never Invented Metadata**: Seed entries are labeled `directory-seed` pointers until verified against live registries (`npm`, `PyPI`, `crates.io`, `pub.dev`, Go proxy, Maven Central, GitHub).
3. **Sandbox-Integrated Acquisition & Rollback**: `acquire()` installs pinned package versions inside an isolated sandbox workspace first, records outcomes, rolls back on failure, leaves the host project untouched, and emits notifications only for persistent validated changes.
4. **Defensive Security Only**: Candidate evaluation blocks offensive abuse patterns (`ransomware`, `keylogger`, `rat-builder`, `credential-harvester`, `ddos-tool`, `botnet`, `reverse-shell-kit`) and restricts security checks to authorized defensive auditing and remediation.
5. **SSRF Protection**: All outbound doc/URL fetches validate both the initial target and every redirect destination against loopback, RFC1918 private networks, link-local metadata endpoints (`169.254.169.254`), non-HTTP(S) schemes, and embedded credentials.

## Standalone CLI

```sh
npm run resources -- status
npm run resources -- discover tailwind --category framework
npm run resources -- discover three --live true
npm run resources -- inspect --ecosystem npm --name lucide-react
npm run resources -- skills
npm run resources -- security
npm run resources -- diagnose
```

## REST API (Protected by EMMA Dashboard Auth)

- `GET /api/resources` — registry stats, active sources, sandbox link status
- `GET/POST /api/resources/discover` — search catalog and optionally query live registries
- `POST /api/resources/inspect` — inspect package, repo, or documentation (`llms.txt` / HTML / Markdown)
- `GET /api/resources/skills` — list adopted skills
- `POST /api/resources/skills/adopt` — adopt a skill into separate skill storage
- `DELETE /api/resources/skills/:slug` — remove an adopted skill
- `POST /api/resources/acquire` — isolated sandbox package acquisition with rollback
- `POST /api/resources/security` — probe available defensive security scanners
- `GET /api/resources/diagnose` — registry integrity and cache health
- `POST /api/resources/cleanup` — purge expired cache entries

## Agent Integration

EMMA exposes an owner-only `manage_resources` tool (never exposed to non-owners), plus `diagnose(scope="resources")` and `repair(action="cleanup_resources")`.
