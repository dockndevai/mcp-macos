# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.2] - 2026-11-30

### Maintenance
- **2026-12-14 weekly run:** `npm audit --omit=dev --audit-level=moderate` and `npm audit --audit-level=high`
  both report 0 vulnerabilities; `npm outdated` showed only dev-dependency patch bumps in range, so bumped
  `@types/node` from 26.6.11 to 26.6.12 and `tsx` from 4.23.13 to 4.23.16 (both within their existing `^`
  ranges). No open Dependabot PRs. GitHub Actions pins already current (`checkout@v7`, `setup-node@v7`,
  `codeql-action@v4`, `gitleaks-action@v3`, `action-gh-release@v3`) — no change needed.
- Cleared the critical `cross-spawn` advisory (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f)
  with a lockfile-only `npm audit fix` (`cross-spawn` 7.0.6 → 7.1.2, transitive via `vitest`). `npm audit
  --omit=dev --audit-level=moderate` and `npm audit --audit-level=high` both report 0 vulnerabilities.
  `npm outdated` reported nothing else within range to bump; no open Dependabot PRs.
- Cleared the moderate `hono` advisories (GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6,
  GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v) and the moderate `@hono/node-server` advisories
  (GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w) with a lockfile-only `npm audit fix`
  (`hono` 4.13.13 → 4.13.23, `@hono/node-server` 2.1.4 → 2.1.11, both transitive via the MCP SDK). This
  also absorbs dependabot PR #16 (`hono` 4.13.13 → 4.13.21), which auto-closes once this bump reaches main.
- Bumped `@types/node` (dev dependency) from 26.6.6 to 26.6.11 and `vitest` from 5.1.1 to 5.1.2 (both
  patch, within their existing `^` ranges).
- `npm audit --omit=dev --audit-level=moderate` and `npm audit --audit-level=high` both report 0
  vulnerabilities.

## [0.3.1] - 2026-11-23

### Maintenance
- Bumped `vitest` (dev dependency) from 5.1.0 to 5.1.1 (patch, within the existing `^5.1.0` range).
- `npm audit --audit-level=high` reports 0 high/critical advisories; two pre-existing moderate advisories
  (`hono`, `@hono/node-server`) remain, nested under `@modelcontextprotocol/sdk@1.32.2` (already the latest
  version satisfying `^1.30.0`), and will clear once the SDK bumps its own dependency.

## [0.3.0] - 2026-11-11

### Security
- **`write_file` can no longer overwrite a file created between its existence check and the write.** A target
  that did not exist skipped the approval prompt, so a file (or symlink) that appeared before the write landed was
  silently overwritten. A new file is now opened exclusive-create (`O_EXCL`); on `EEXIST` the call re-resolves the
  path, re-applies the path policy and asks the human to approve the overwrite (refused in strict mode, or if it
  keeps losing the race). All writes also open with `O_NOFOLLOW`, so a symlink at the leaf is never followed; this
  also closes writing through a pre-existing dangling symlink (it created the link's target, outside the allowlist).
- Strict mode (`*_REQUIRE_HUMAN_APPROVAL`) now refuses an action whose target's version cannot be read (it used to proceed unpinned), and the approval prompt no longer calls reversible changes (moves, config changes) irreversible.
- **Approval prompts are fully reviewable.** Arguments are shown in full up to 16 000 characters (previously cut at 1500, so a padded prefix could hide the tail of a long statement); a longer action is refused instead of approved blind. Secret redaction in prompts matches whole words (`bypass`/`tokenizer` are no longer shown as `[redacted]`).
- laya-guard now receives the secret-redacted arguments (`canonicalArgs`) instead of `JSON.stringify(args)`, so credentials in tool arguments no longer reach the guard prompt, the guard daemon, or its log.
- **Approval no longer fails open on timeout.** The human-approval prompt used the MCP SDK's default
  60 s request timeout, and a timeout fell through to "approved" (the `MACOS_ALLOW_*` gate had already
  passed). A prompt nobody answered therefore auto-approved a destructive operation. A timeout is now a
  refusal, and the wait defaults to 5 minutes.

### Added
- **Approvals are bound to the exact action.** The prompt shows the tool, the full (secret-redacted)
  arguments (the command line / AppleScript text, not just a 120-character preview; the first 1500 characters are
  displayed, the fingerprint covers all of it) and a fingerprint;
  every approval and refusal is written to the audit log as `"audit":"approval"` with the fingerprint,
  resource version and `approvedBy` (`human` / `flag-only`).
- **Approvals are bound to the target's version.** `delete_path` and `write_file` (overwrite) read a version
  token before the prompt and again after the human answers, and refuse if it changed. The token is computed
  on the canonical (symlink-resolved) path and covers inode, mtime and size (a folder: entry count instead of
  size). `kill_process` pins the pid plus process start time and command line, so a recycled pid is not killed
  by an approval meant for another process.
- `MACOS_REQUIRE_HUMAN_APPROVAL=true` — refuse destructive ops when the client cannot elicit.
- `delete_path` on a folder asks the human to type the path.
- `kill_process` prompts now show the process command line and start time.

Tracking issue: https://github.com/dockndevai/mcp-core/issues/1

## [0.2.5] - 2026-11-09

### Changed
- Routine dependency maintenance: `npm audit --audit-level=high` reported 0 advisories (no high/critical vulnerabilities to fix this pass). Took in-range patch bump for `vitest` (5.0.5 → 5.1.0). `npm audit` reports 0 vulnerabilities. No feature or behavior changes.

## [0.2.4] - 2026-11-02

### Changed
- Routine dependency maintenance: `npm audit --audit-level=high` reported 0 advisories (no high/critical findings). Took in-range patch bump for `@types/node` (26.6.5 → 26.6.6). `npm audit` reports 0 vulnerabilities. No behavior change.

## [0.2.3] - 2026-10-26

### Changed
- Dependency/security maintenance: ran `npm audit fix --force` to clear a high-severity `body-parser` DoS advisory (GHSA-27r3-jxmh-p828, body-parser 2.3.0 → 2.4.0) and moderate `fast-uri` advisories (GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp, fast-uri 3.1.8 → 3.1.9), both transitive. Took in-range patch bump for `@modelcontextprotocol/sdk` (1.32.1 → 1.32.2). `npm audit` now reports 0 vulnerabilities. No feature or behavior changes.

## [0.2.2] - 2026-10-19

### Changed
- Routine dependency maintenance: `npm audit --audit-level=high` reported 0 advisories (no high/critical vulnerabilities to fix this pass). Took in-range patch bumps for `vitest` (5.0.3 → 5.0.5) and `zod` (4.6.6 → 4.6.7). No feature or behavior changes.

## [0.2.1] - 2026-10-12

### Changed
- Dependency/security maintenance: bumped `@modelcontextprotocol/sdk` (1.30.0 → 1.32.1, in-range) and transitive deps (`ip-address`, `proxy-addr`, `fast-uri`, `source-map-js`) to clear 5 npm audit advisories (1 critical, 2 high, 2 moderate). Took in-range patch bumps for `@types/node`, `tsx`, `vitest`, `zod`. `npm audit` now reports 0 vulnerabilities. No feature or behavior changes.

## [0.2.0] - 2026-09-29

### Added
- **Optional AI risk guard (laya-guard).** Mutating tools can consult a local [laya-guard](https://github.com/dockndevai/laya-guard) daemon that classifies each operation allow / confirm / block before it runs. Runs after the deterministic policy gates and can only *tighten*, never grant; fails closed. Off by default (`MACOS_GUARD_MODE=monitor|enforce`).

## [0.1.1] - 2026-09-12

### Changed
- Bring dependencies and CI to current majors: `zod` ^4, TypeScript ^7, `@types/node` ^26, `tsx` ^4.23, and GitHub Actions (checkout v7, setup-node v7, action-gh-release v3, gitleaks v3, codeql-action v4). Clears the open Dependabot updates; `npm audit` reports 0 vulnerabilities.

## [0.1.0]

### Added
- Initial release: a safe-by-default MCP server for macOS. 20 tools across
  read/read-write/admin — system info, files, processes, clipboard, apps and
  screenshots (read); write files, clipboard, notifications, open (read-write);
  run_command, run_applescript, delete_path (to Trash), kill_process and GUI
  input (type/key/click/move) behind admin mode + per-power opt-in flags.
- Security model: access modes, path allowlist and protected paths, per-power
  opt-ins (`MACOS_ALLOW_EXEC`/`_DELETE`/`_INPUT`), command allowlist, dry-run,
  JSON audit logging, and human-in-the-loop confirmation (MCP elicitation) on
  the exec/delete/kill tools and file overwrites.
- MCP tool annotations derived from each tool's capability, with a test keeping
  them consistent.
