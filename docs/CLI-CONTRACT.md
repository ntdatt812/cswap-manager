# CLI contract — observations and verification status

## Environment
- Observed executable: `%USERPROFILE%\.local\bin\cswap.exe`
- Observed version: `cswap 1.1.0`
- OS: Windows
- Shell: PowerShell 5.1

## Observed commands
From user-provided `cswap --help`:
- `cswap list`
- `cswap status`
- `cswap switch` (rotate)
- `cswap switch <num|email>`
- `cswap add`
- `cswap add-token`
- `cswap remove <num|email>`
- `cswap disable <num|email>`
- `cswap enable <num|email>`
- `cswap threshold <num|email> <pct>` and `--unset`
- `cswap threshold` (list global/default and overrides)
- `cswap priority <num|email> <tier>`
- `cswap priority` (list)
- `cswap run <num|email> [-- ...]`
- `cswap map <num|email> [path]`, `cswap map` (list)
- `cswap unmap [path]`
- `cswap alias <num|email> <name>` and `--unset`; `cswap alias` list
- `cswap swap <a> <b>`
- `cswap move <a> <slot>`
- `cswap auto`
- `cswap config [set KEY VALUE]`
- `cswap unclaimed [--purge ID]`
- `cswap export <path>`
- `cswap import <path>`
- `cswap import-usage <path>`
- `cswap tui`, `cswap watch`
- `cswap upgrade`
- `cswap purge` (extension must not implement)

## Observed options
- `--json` for list, status, switch
- `--strategy {best,next-available}` for bare switch
- `--model NAMES` with strategy
- `--slot NUM` with add/add-token
- `--email EMAIL`
- `--alias NAME` with add
- `--force` (including switch force activation without backup, and import overwrite)
- `--full` for export
- `--hold SECONDS` for import-usage
- `--version`
- `--debug`
- `--token-status` with list
- `--auto-switch`/`--no-auto-switch` for menubar contexts (macOS-specific)

## JSON
Observed sample command:
- `cswap list --json`: schemaVersion, activeAccountNumber, accounts[].
- `cswap status --json`: schemaVersion, active, totalManagedAccounts.
- switch supports JSON according to help, but its exact output and exit codes are not yet observed.

## Verification status
- List JSON shape: observed in user samples.
- Status JSON shape: observed in user samples.
- Switch target syntax: observed in CLI help; execution and switch JSON response not yet validated.
- Switch strategies: help observed; output and semantics not independently tested.
- Other listed operations: listed in help only; behavior/output/schema not independently tested.
- Treat all non-observed behaviors as unverified. Do not implement until validated.

## Phase 1 verification (2026-11-24, cswap 1.1.0, Windows 11, Node 24)
Probed with read-only commands only (`--version`, `--help`, `list --json`, `status --json`, `alias`); output was viewed redacted.
- `cswap --version` → stdout `cswap 1.1.0`, exit 0.
- `cswap list --json` → exit 0, ~260–330 ms, empty stderr. Fields observed per account: `number`, `email`, `organizationName`, `organizationUuid`, `isOrganization`, `active`, `usageStatus` (`ok`), `usage` { `sevenDay` {...}, `scoped[]` { ..., `name` } }, `loginExpiresAt`, `plan` { `label`, `tier`, `organizationType`, `billingType`, `subscriptionStatus`, `planDisplayName`, `expired`, `fetchedAt` }, `usageFetchedAt`, `usageAgeSeconds`.
  - Only the `sevenDay` window was present (no `fiveHour`), even though `--help` mentions 5h/7d quotas.
  - `projectedExhaustionAt` is absent from some scoped entries — optional fields really are optional.
  - Timestamps mix `Z` and `+00:00` offsets and include microseconds (`2026-11-24T07:59:59.701829+00:00`); V8 `Date.parse` accepts them.
- `cswap status --json` → exit 0. `active` has `number`, `email`, org fields, `managed`, `usageStatus`, `usage`, `usageFetchedAt`, `usageAgeSeconds`; **no** `plan`, `loginExpiresAt` or boolean `active`. `totalManagedAccounts` at top level.
- `list` and `status` agreed on the active slot (`activeAccountNumber` = flagged account = `status.active.number`).
- The "newer version available" notice is written to **stderr** with ANSI colour codes; it did not appear on stdout in JSON mode.
- Argument errors (`--bogusflag`, unknown command) → exit code **2**, stdout empty, argparse `usage:` + `cswap: error: ...` on stderr.
- `cswap alias` → `No aliases set`. Whether `list --json` carries an alias field is therefore **unverified**; the parser does not read one.
- Executable: `~/.local/bin/cswap.exe` is a 47 KB uv-tool trampoline (`claude-swap.exe` is an identical sibling). Node `spawn(..., { shell: false })` runs it by bare name, backslash path or forward-slash path. A `.cmd` path throws `EINVAL` synchronously (Node's CVE-2024-27980 hardening); a missing path emits `ENOENT` asynchronously.

## Phase 3 verification — switch (2026-11-24)
Sources: the installed package's README (`claude_swap-1.1.0.dist-info/METADATA`, "JSON output for scripting") and source (`claude_swap/cli.py`, `switcher.py`, `json_output.py`), read without touching credential files; plus two live probes.
- `cswap switch <num> --json` and `cswap switch --strategy {best,next-available} --json` print one JSON object: `schemaVersion`, `switched` (bool), `from`/`to` (`{number, email}` or `null`), `strategy` (`direct` for a slot switch), `reason`, `message`, `warnings[]`, and optionally `models`/`modelSource`.
- Reasons seen in source: `switched`, `already-active`, `already-best`, `candidates-exhausted`, `only-one-account`, `usage-unavailable`, `unmanaged-account`, `no-valid-target` (and `activated` with `--force`, which the extension never uses).
- Exit codes: `0` for a switch **and** for a no-op; `1` for a handled error with `{"schemaVersion":1,"error":{"type","message"}}` on stdout; `2` argparse error; `130` cancelled. The update notice is suppressed in JSON mode.
- In JSON mode a bare/strategy switch never auto-adds an unmanaged login (it reports `unmanaged-account`); without `--json` it would.
- Switching to the already-active slot short-circuits before any write when the live login matches the slot's backup (it may reconcile a diverged login — cswap's own safe path).
- **Live probe 1:** `cswap switch 5 --json` with slot 5 active → exit 0, `switched:false`, `reason:"already-active"`, `strategy:"direct"`, empty stderr, active unchanged.
- **Live probe 2:** `cswap switch 99 --json` → exit 1, `{"error":{"type":"AccountNotFoundError","message":"Account-99 does not exist"}}`, active unchanged.
- **Not run live:** a cross-account switch and strategy switches (they would change the login used by running Claude Code sessions). Covered by fixture tests built from the source shape.
- `list --json` optional row fields found in source: `alias`, `disabled`, `threshold`, `lastGoodUsage`/`lastGoodFetchedAt`/`lastGoodAgeSeconds`, `usageError`/`usageRetryAt`; `usage` may contain `fiveHour`, `sevenDay`, `spend`, `scoped`. `usageStatus` values: `ok`, `token_expired`, `api_key`, `keychain_unavailable`, `relogin_required`, `foreign_credential`, `no_credentials`, `unavailable`. The extension now reads `alias` and `disabled`.

## Phase 5 verification — account policy (2026-11-24)
Sources: `claude_swap/cli.py` (`_alias_command`, `_threshold_command`, `_swap_command`, `_move_command`, main dispatch for `disable`/`enable`), `switcher.py` (`set_alias`, `unset_alias`, `set_account_threshold`, `set_account_disabled`, `swap_accounts`, `move_account`, `_refuse_session_shell`) and `models.py` (`normalize_alias`, `normalize_account_threshold`). Plus reversible live probes on non-active slot 1, with the before/after policy state compared (identical).

| Command | Output | Verified behaviour |
|---|---|---|
| `alias <num> <name>` | text, exit 0 | stored lower-cased (`Cswap-Probe2` → `cswap-probe2`); renames an existing alias; `^[a-z0-9_.-]+$`, not all digits, not starting with `-`; duplicate alias → error |
| `alias <num> --unset` | text, exit 0 | idempotent |
| `threshold <num> <pct>` / `--unset` | text, exit 0 | 50–99.9 only (150 and 10 → exit 1 naming the range); same value is a no-op; affects cswap auto-switch for that account |
| `disable <num>` / `enable <num>` | text, exit 0 | idempotent; disabled accounts are skipped by auto-switch, rotation and the best/next-available strategies but remain direct switch targets |
| `move <num> <slot>` | text, exit 0 | same slot → "Already in slot" no-op; slot must be a positive integer; occupied slot → swap |
| `swap <a> <b>` | text, exit 0 | unknown slot → exit 1 |

- Errors: exit 1 with `Error: …` on stderr (no JSON envelope for these commands). The update notice may precede it on stderr.
- `list --json` reflects `alias`, `disabled` and `threshold` immediately, so the extension verifies every change through it. `priority` is **not** in `list --json`.
- All mutating commands refuse to run inside a `cswap run` session shell (`CLAUDE_CONFIG_DIR` inside a session profile).
- A swap/move between two different occupied slots was **not** executed live (it renames per-slot credential backups); per source it runs under the account file lock, and aliases, backups and session history move with the account; directory mappings key on email/org and are unaffected.
- Deferred at Phase 5; `priority`, `map`/`unmap`, `run`, `add`, `remove`, `import` and `export` were added later (see "Account lifecycle, per-project accounts and transfer" below). `purge` is never implemented.

## cswap 1.2.0 re-verification (2026-11-24)
Upgraded with `uv tool upgrade claude-swap` (1.1.0 → 1.2.0; `platformdirs` 4.14.5 → 4.14.8). The account roster and policy state were identical before and after the upgrade.
- **Source diff 1.1.0 → 1.2.0:** `json_output.py` unchanged and `SCHEMA_VERSION` still 1. Changes are in `cli.py` (`cswap run` now writes its notices to stderr; a new `interactive` flag used only by the macOS Keychain migration and always off with `--json`), `models.py`/`switcher.py` `list`/`status` **text** output (org-tag display; the `--json` paths are untouched), usage/credential internals (`oauth.py`, `migrations.py`, `session.py`, `autoswitch.py`, a new usage error reason `live-login`), `settings.py` and the TUI.
- **Help text:** identical.
- **Live probes:** `list --json` and `status --json` key shapes identical to 1.1.0; argparse error → exit 2; `switch <active> --json` → `switched:false`, `reason:"already-active"`, same key set; `switch 99 --json` → exit 1 with the same `AccountNotFoundError` envelope; the full reversible alias/threshold/disable/enable/move/swap probe set behaved exactly as on 1.1.0 and restored the state.
- The "newer version available" stderr notice no longer appears (1.2.0 is the latest release at the time of testing).
- Result: the 1.2 line is marked **tested** in `core/cli/version.ts`; newer lines are reported as untested until verified (still parsed tolerantly).

## cswap 1.3.0 re-verification (2026-11-30)
Checked before upgrading the user's install: the 1.3.0 wheel from PyPI (SHA-256 `0e252f1a…7e155`, as PyPI lists it) was unpacked and diffed against the installed 1.2.0 source, then installed into a separate uv tool folder for live read-only probes. The user's own cswap stayed on 1.2.0.
- **Source diff 1.2.0 → 1.3.0:** `json_output.py` unchanged and `SCHEMA_VERSION` still 1; no new data migration or state schema bump (1.2 reads what 1.3 writes). A new `signin.py` and `cswap login [num|email]` (`--email`, `--sso`, `--browser`, `--alias`): signs in to another account through Claude Code and stores it, leaving the active login alone. Other changes: `settings.py` (an opt-in `settings.local.json` overlay that then takes every write; new key `usage.requestLog`; `autoswitch.threshold` floor 50 → 40, `weeklyThreshold` still 50–99.9), `models.py` (per-account threshold floor 50 → 40), `autoswitch.py` (a rate-limited or unreadable active account: new `no-switch` reasons `active-usage-stale`, `active-usage-refreshed`, `no-verified-target` and the switch trigger `active-stale`), and `switcher.py` **text** output (a window past its reset shows `?` in `list`; the re-login note now names `cswap login`). No argument the extension passes was removed or changed.
- **Text the extension parses:** the lines read from `add`, `add-token`, `remove`, `export`, `import`, `import-usage`, `map` and `priority` are printed exactly as in 1.2.0 (compared line by line in the source).
- **Live probes (read-only, 1.2.0 vs 1.3.0 on the same accounts):** `list --json` (39 key paths) and `config --json list` (10) have identical shapes; `auto --once --json --dry-run` prints the same `poll` / `no-switch` events; `priority` and `map` parse the same; `--version` prints `cswap 1.3.0`. The extension-host suite (28 tests, including the real-CLI ones) passes with 1.3.0 first on PATH.
- **`cswap login` (used from 1.3):** `cswap login` adds the account signed in to; `cswap login <num|email>` signs a stored account in again and refuses one that comes back as another account, an API-key slot, or a token placeholder (`@token.local`). It refuses inside a session shell, runs `claude auth login` (found with `shutil.which`, hence the guarded terminal) in a scratch `CLAUDE_CONFIG_DIR` with `BROWSER=true` unless `--browser`, prints the link and reads the pasted code from the terminal, and never touches the live login unless the slot it renews is the live one (then the live login is rewritten from the slot). Outcomes: *Added Account N*, *Updated credentials for Account N*, *Already saved as Account N* (a healthy stored login is kept), the active unmanaged account (left to `cswap add`), cancelled (Ctrl+C, exit 0), or a `SignInError` (exit 1). Not run live in tests: it needs a person and a browser.
- Result: the 1.3 line is marked **tested**; thresholds accept 40–99.9 (the weekly threshold 50–99.9), and the three new reasons are put into words. With cswap 1.1 or 1.2, cswap itself refuses a threshold below 50.

## cswap 1.4.0 re-verification (2026-12-04)
Checked before upgrading the user's install, as for 1.3: the 1.4.0 wheel from PyPI (SHA-256 `7eeec57b…eee5`, as PyPI lists it) was unpacked and diffed against the installed 1.3.0 source, then installed into a separate uv tool folder for live read-only probes; the user's own cswap stayed on 1.3.0.
- **Source diff 1.3.0 → 1.4.0:** `json_output.py`, `autoswitch.py`, `settings.py`, `models.py`, `usage_store.py` and `signin.py` unchanged; schema versions unchanged (JSON 1, auto state 1, mappings 1, settings 1, usage store 2); no migration. New `list_view.py`, `usage_bars.py`, `usage_rows.py`: usage bars in `list`/`status` **text** on a terminal only (piped output unchanged; the extension reads `--json`). `cli.py`: `run --require-session` also refuses an unmapped directory, and `cswap run` with no account passes the mapped account's identity so it refuses a slot renumbered meanwhile; `cswap run <slot>` likewise refuses a slot that holds another account by launch time (the extension's *Open Claude Code as This Account…* and *for this project* use `run <slot>` / `run` in a mapped folder, without `--require-session`). `switcher.py`/`session.py`: the active account is read from the live login rather than the name in `~/.claude.json`; session logins survive backups and swaps; `/login` inside a session lifts "re-login needed". `transfer.py`: the live slot is exported from the live store. No argument the extension passes was removed or changed.
- **Text the extension parses:** the lines read from `add`, `add-token`, `login`, `remove`, `export`, `import`, `import-usage`, `map` and `priority` are printed exactly as in 1.3.0.
- **Live probes (read-only, 1.3.0 vs 1.4.0 on the same accounts):** `list --json` (39 key paths), `status --json` (28) and `config --json list` (10) have identical shapes; `auto --once --json --dry-run` prints the same `poll` / `switch` (dry run) events with the same keys; `priority` and `map` parse the same; `--version` prints `cswap 1.4.0`. The extension-host suite (30 tests, including the real-CLI ones) passes with 1.4.0 first on PATH.
- Result: the 1.4 line is marked **tested**.

## cswap 1.5.0 re-verification (2026-12-07)
Checked before upgrading the user's install, as for 1.3 and 1.4: the 1.5.0 wheel from PyPI (SHA-256 `73406bd4…6b16`, as PyPI lists it) was unpacked and diffed against the installed 1.4.0 source, then installed into a separate uv tool folder for live read-only probes; the user's own cswap stayed on 1.4.0.
- **Source diff 1.4.0 → 1.5.0:** `json_output.py`, `autoswitch.py`, `settings.py`, `models.py`, `usage_store.py`, `signin.py`, `session.py` and `transfer.py` unchanged; schema versions unchanged; no migration. New `desktop.py` and commands `cswap desktop [N] [--delete]` (a Claude Desktop window per account, experimental) and `cswap rc N` (`run N -- remote-control`), neither used by the extension. `switcher.py`/`oauth.py`: an idle account's token is refreshed only after the usage endpoint refuses it (30 s timeout instead of 10 s); the active login is refreshed by the account ids it carries even when `~/.claude.json` names another account. No argument the extension passes was removed or changed.
- **Text the extension parses:** the lines read from `add`, `add-token`, `login`, `remove`, `export`, `import`, `import-usage`, `map` and `priority` are printed exactly as in 1.4.0 (one new "Cancelled" belongs to `desktop --delete`).
- **Live probes (read-only, 1.4.0 vs 1.5.0 on the same accounts):** `list --json` (39 key paths), `status --json` (28), `config --json list` (10) and the `auto --once --json --dry-run` events (21) have identical shapes; `priority` and `map` parse the same; `--version` prints `cswap 1.5.0`. The extension-host suite (30 tests, including the real-CLI ones) passes with 1.5.0 first on PATH.
- Result: the 1.5 line is marked **tested**.
- **Used from 1.5:** `cswap desktop <slot>` prints *Opened a Claude Desktop window for Account-N (email).* (first use, followed by sign-in advice), *Opened the Claude Desktop window of Account-N (email).*, or *The Claude Desktop window of Account-N (email) is already open.*, plus *Last signed in as …, not <email>.* when the window's last sign-in was another account; errors (`DesktopError`: unsupported platform, no per-user app on Windows, a window that did not show within 20 s, an unused folder) exit 1. It is not used with `--delete` (which prompts). `cswap rc <slot>` is `cswap run <slot> -- remote-control`, interactive, run in a terminal.

## cswap 1.6.0 and 1.7.0 re-verification (2026-12-16)
Checked before upgrading the user's install, as for the earlier lines: both wheels from PyPI (SHA-256 `60bac9d7…8b50` and `7c15c5ee…0fcb`, as PyPI lists them) were unpacked and diffed step by step against the installed 1.5.0 source, then installed into separate uv tool folders for live read-only probes; the user's own cswap stayed on 1.5.0. 1.7.0 was the latest release on PyPI and GitHub on 2026-12-16.
- **1.5.0 → 1.6.0:** `json_output.py` gains one additive field, `usableAt` (when an account at its limit can serve requests again), present only for such an account; `SCHEMA_VERSION` still 1, no schema bump or migration. `autoswitch.py`, `session.py`, `transfer.py`, `usage_store.py` unchanged. New `tokens.py` (`cswap tokens [--hours] [--limit] [--json]`), `list --usable-first`, and the setting `claude.disableAccountDialog` (cswap writes `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` into Claude Code's own `settings.json` so open sessions carry on after a switch; used since the adoption below). `signin.py`: `cswap login` now stops when its stdin is not a terminal (the extension's sign-in task gives it a real console) and replaces a dead saved login. `add-token` refuses a claude.ai session key (`sk-ant-sid…`); the extension now refuses it in the input box too.
- **1.6.0 → 1.7.0 (security):** only `credentials.py`, `macos_keychain.py`, `oauth.py`, `logging_config.py`, `subscription.py`, `update_check.py`, `app_bundle.py`, `launch_agent.py`: a long saved login no longer goes on the `security` command line on macOS (kept in cswap's own owner-only credentials file instead), token requests do not follow redirects, the log file is owner-only, Python children run with `-P`. Nothing the extension reads changed.
- **Text the extension parses:** the lines read from `add`, `add-token`, `login`, `remove`, `export`, `import`, `import-usage`, `map`, `priority` and `desktop` are printed exactly as in 1.5.0.
- **Live probes (read-only, 1.5.0 vs 1.6.0 and vs 1.7.0 on the same accounts):** `list --json` (59 key paths), `status --json` (28), `config --json list` (10) and the `auto --once --json --dry-run` events (18) have identical shapes; `priority` and `map` parse the same. The extension-host suite passes with 1.7.0 and with 1.6.0 first on PATH.
- Result: the 1.6 and 1.7 lines are marked **tested**.

## cswap 1.8.0 re-verification (2026-12-26)
The 1.7.0 and 1.8.0 source archives from PyPI (SHA-256 as PyPI lists them) were diffed, and 1.8.0 was installed into a separate uv tool folder for live read-only probes; the user's own cswap stayed on 1.7.0.
- **Unchanged:** `json_output.py`, `settings.py` (no new settings), no migration. A fixes release.
- **Live probes (1.7.0 vs 1.8.0 on the same accounts):** `list --json` (58 key paths), `status --json` (27), `config --json list` (6), `auto --once --json --dry-run` (18) and `tokens --json` (23) have identical shapes; `priority`, `map` and `desktop` print the same text.
- **Errors can end with session lines.** A refusal because of a running `cswap run` session (`remove`, `move`, `switch`) is followed by one line per session: `  PID N  "title"  <folder>  (cli, busy, started 2h ago)`, any part of which may be missing. The last stderr line is then no longer the reason, so `splitSessions` takes these lines out into `CliError.sessions`. They are shown and never logged: cswap keeps titles and folders out of its own log too.
- **`run` / `rc`:** when the server refuses the stored login (`invalid_grant`), cswap exits 1 instead of starting Claude Code. The extension offers signing in first (`ProjectAccounts.mayStart`), with *Start Anyway*, since the account's session profile can hold a login of its own that works.
- **`auto`:** new no-switch reason `live-session` (the target is in use by a `cswap run` session). `active-idle` is given both for an idle Claude Code and for an unreachable network, as before, and its `detail` now tells them apart; the extension keeps the latter as `active-offline`.
- **How `login` ends** (as in 1.7.0): exit 1 with a reason when it refuses (another account than the slot's or than `--email`); exit 0 when it stored a login, when it was cancelled, and, without a slot, when the sign-in is the account Claude Code is using, whose login it keeps (*Its login was kept and the new sign-in was not saved*). Only a stored login is written to cswap's log.
- **`remove --yes`** skips the question. Not used: answering `y` on stdin works with every release.
- **Not used:** `--no-mouse` (only for `tui`/`watch`, which the extension does not start).
- Also: a refresh that fails offline is `usageError: "network"` instead of `refresh-failed`, and an account billed only through credits has `spend` before anything is spent. Both are values the extension already reads.
- Result: the 1.8 line is marked **tested**.

## What cswap 1.3–1.7 added, as the extension uses it (2026-12-16)
Read from the 1.7.0 source (`cli.py`, `switcher.py`, `settings.py`, `tokens.py`, `json_output.py`). The user's own cswap was 1.5.0, so the 1.6 parts are offered with an update until it is upgraded.

**Sign-in options (1.3).**
- The extension builds `cswap login [N] [--browser|--sso] [--email E]`.
- `--email` is passed only without a slot: for a stored account cswap uses its stored address and refuses `--email`.
- The address must look like a plain email that cannot be read as a flag, and must not be an `@token.local` placeholder. cswap then stores the account only if it signs in with that address.

**Claude Desktop folders (1.5).**
- `cswap desktop` with no account prints `Claude Desktop windows:` and one line per account: `  N: <email>  never opened`, or `  N: <email>  open|closed|unknown   123 MB`.
  - The state is padded to 8 characters and the size is right-aligned (`size / 1e6`, no decimals).
  - A muted note line (5 spaces) may follow; warning and hint lines follow the list.
  - With no accounts it prints `No accounts are managed yet.`
  - The extension keeps only the slot, state and size, never the email.
- `cswap desktop N --delete` asks `Delete the Claude Desktop folder of Account-N (email) (123 MB)? … [y/N] ` on stdin, with no flag to skip.
  - The extension confirms in VS Code first, then answers `y` on stdin.
  - Since the answer is not echoed, `Deleted <folder>` follows the question on the same line.
  - `Account-N (…) has no Claude Desktop folder` means there was nothing to delete; `Cancelled` means it was not answered `y`.
  - Before asking, `desktop.ensure_closed` raises a `DesktopError` (exit 1, nothing deleted) when a window runs on the folder, or when cswap cannot tell.

**Token counts (1.6).**
- The extension runs `cswap tokens --json --hours H --limit 50`. H is 24, 72 or 168; cswap clamps it to 0.1–192.
- The output (`cli._tokens_json`, "add, never rename") is `{schemaVersion: 1, hours, accountsEstimated: true, totals, prompts}`:
  - `totals` holds `{slot | "?": {sent, received, calls, prompts, cacheRead, uncertainCalls, uncertainSent}}`.
  - `prompts` lists `{ts (UTC, "Z"), account, accounts: {slot: {calls, sent, received}}, project, calls, sent, received, cacheRead, peakContext, models: {model id: requests}}`, oldest first.
- `sent` counts input, cache-read and cache-write tokens. "uncertain" requests are those sent within a minute after a switch.
- How the extension reads it:
  - JSON objects with number-like keys lose their order, so a prompt's accounts are rebuilt with `account` first.
  - Only digit or `?` slot keys are kept.
  - Project names are cut to a folder name without control characters, and model ids are matched against a plain pattern.
- cswap reads Claude Code's transcripts; nothing in the JSON is prompt or reply text. It is a read and gets the desktop command's 90 s minimum time limit.

**When an account can be used again (1.6).**
- `list --json` adds `usableAt` (`oauth.Availability.resets_at`, the reset of the last full window) only for an account at its limit.
- The extension sorts by it itself (*usable now first*, the order of `list --usable-first`) instead of running `--usable-first`.
- With an older cswap, an account counts as blocked until the latest reset of its overall windows at 100% or more. Per-model windows do not count, and a reset already past does not block.

**Settings.**
- `config --json list` entries are read for:
  - `claude.disableAccountDialog` (bool, 1.6)
  - `usage.requestLog` (bool, 1.3)
  - `updates.check` (bool)
  - `ui.theme` (`dark` | `light` | `auto`)
  - `ui.orgTag` (`auto` | `on` | `off`)
  - `autoswitch.includeApiKeyAccounts` (bool)
- They are written with `config set KEY VALUE`, using `true`/`false` for booleans.
- The keys a cswap lists are kept as `known`. A key missing there belongs to a newer cswap, and its row says which version it needs.
- `config set claude.disableAccountDialog true|false` also adds or removes `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` in the `env` block of Claude Code's `settings.json`. It prints the change on stderr, and puts cswap's own value back if that write fails.
  - It applies to Claude Code sessions started afterwards.
  - Without it, a session asks after a switch whether to go on with the new account. With it, the session carries on, and the new account gets the conversation so far.

## Safety
Do not invoke purge. Never pass an add-token token as a process argument (the extension uses `add-token -` and stdin). Avoid exposing token diagnostics. For risky commands, require explicit confirmation and preview.

## Auto-switch verification (cswap 1.2.0, 2026-11-24)
Sources: `cswap auto --help`, `cswap config --help`, `claude_swap/autoswitch.py` (event classes, no-switch reasons, state lock) and live probes.
- `cswap auto --once --json` evaluates once and exits: **0** switched · **1** error · **2** no action · **3** blocked. Each line on stdout is one JSON event: `poll` (active `{number,email}`, `threshold`, `headroomPct`, `windowsPct`), `switch` (`trigger`, `from`, `to`, `warnings`, `dryRun`), `no-switch` (`reason`, `detail`), `account-quarantined` / `account-unquarantined` (`number`, `email`, `reason`), `all-exhausted` (`earliestResetAt`), `error` (`message`, `transient`), `config-warning`, and `sleep` (loop mode only).
- `--dry-run` "evaluates and reports, but never switches or writes state". Live probe: exit 2, `poll` + `no-switch` (`below-threshold`), active account unchanged.
- No-switch reasons in source: `below-threshold`, `cooldown`, `no-qualifying-candidate`, `no-viable-target`, `no-candidates`, `stale-usage`, `active-usage-unknown`, `reset-unknown`, `no-comparison`, `unmanaged-active-account`, `no-active-account`, `active-idle`, `active-api-key`, `already-active`, `already-consuming-soonest`, `already-consuming-priority`.
- A state file lock serialises concurrent engines (loop and cron `--once`), so overlapping ticks make one decision; the extension still runs ticks from a single window.
- `cswap config --json list` → `{schemaVersion, path, settings:[{key, value, isSet}], unrecognized}`. `path` contains the home directory and is never read by the extension. `config set autoswitch.threshold 85` / `config --json get` / `config unset` worked and were reverted (config identical afterwards). Invalid values exit 1: threshold outside 50–99.9; strategy outside `best, weekly-first, consume-first, priority-consume-first`.
- Not used: the long-running `cswap auto` loop (stopping it would mean killing a process that may be mid-switch), the `--model` flag (the extension sets `autoswitch.model` instead), `--include-api-key-accounts`.

## Account lifecycle, per-project accounts and transfer (cswap 1.2.0, 2026-11-24)
Sources: `cli.py` (argument checks and dispatch), `switcher.py`, `mappings.py`, `transfer.py`; live probes only where they change nothing (listed below). None of these commands has `--json`; the extension reads the fixed English lines quoted here and refuses anything else (`unexpected-shape`).
- **`priority`** — `priority` lists `Account priorities (higher first; default 0):` then `  Account-N  <email>  <tier>`; `priority <slot> <0–1000>` sets, `priority <slot> --unset` clears. Not in `list --json`, so the extension reads the list back after each change and matches by email.
- **`autoswitch.model`** — `config set autoswitch.model <names|all>`; names match `usage.scoped[].name` case-insensitively, `all` means every per-model window. Used by `switch --strategy best|next-available` and `auto`. The extension accepts `all` or up to 10 comma-separated plain names (letters, digits, space, `.`, `_`, `-`).
- **`add [--slot N] [--alias A]`** — prints `Added Account N`, `Updated credentials for Account N` or `Moved from slot X → N`. It prompts only when `--slot` is occupied ("Cancelled" otherwise); the extension offers free slots only.
- **`remove <slot>`** — prompts `[y/N]` (`--yes` skips it from 1.8 on); prints `Removed Account-N`. The extension confirms in a modal first, then answers `y` on stdin (stdin is otherwise closed). Refused while a session-mode claude uses the account.
- **`map <slot> <path>` / `unmap <path>` / `map`** — list: `Directory mappings:` then `  <path> → N: <email>` or `(account removed)`, or `No directory mappings yet.` Paths are stored lower-case with backslashes on Windows; the longest mapped parent wins. Paths passed by the extension are absolute and never start with `-`.
- **`run [slot]`** — starts claude with `CLAUDE_CONFIG_DIR` under `<backup>\sessions\…`; the global login is unchanged. Refuses API-key accounts; claude must be on `PATH`. Inside such a session `add`, `remove`, `switch`, `alias`, `swap` and `move` are refused. The extension starts it as the terminal's own process (no shell).
- **`upgrade`** — on Windows it does not upgrade; it prints the `uv tool upgrade claude-swap` command and exits 1. The extension checks `https://pypi.org/pypi/claude-swap/json` (final releases only) and runs the detected installer itself (absolute path, no shell: `uv tool upgrade claude-swap` / `pipx upgrade claude-swap`), automatically unless `cswapManager.autoUpdateCswap` is off, and only to a tested release line (`TESTED_CLI_LINES`, or a patch of the line in use; a newer line is offered instead); see ARCHITECTURE.md › *Updating cswap*.
- **`export <path> [--account N] [--full]`** — writes the JSON envelope (format 1, `encrypted:false`, OAuth logins included) atomically with owner-only permissions, not following a symlink at the destination; `-` writes to stdout. Summary on **stderr**: one `Skipping Account-N (…)` line per slot without stored login/config, then `Exported N account(s) to <path>`. `--full` adds the whole `~/.claude.json` and credential blob (MCP/plugin OAuth state, device token); the extension never passes `--full` or `-`.
- **`import <path> [--force]`** — validates every entry before writing anything. Existing accounts (same email + organization) are skipped unless `--force`; a slot whose stored login is quarantined as dead is replaced without it. Stderr: `Imported … → slot N`, `Skipped … (already exists, use --force)`, `Overwrote …`, `Replaced …`, then `Done: A imported, B overwritten, C skipped[, D replaced (dead token)]`, and `Note: … — activate the imported credentials with: cswap --switch-to N --force` when the live login's slot was rewritten. The extension never passes `-`.
- **`import-usage <path> [--hold S]`** — reads another machine's `list --json` (`schemaVersion` 1); rows with `usageStatus` "ok" are matched by email + organization and adopted unless the local reading is newer. `--hold S` stops local fetching for those accounts for S seconds (0 lifts a hold). Stderr ends with `Done: A adopted, B kept, C skipped[; …]`.
- All three transfer commands exit 1 with `Error: <message>` on stderr on failure. Probes run (nothing read or written): `import-usage <missing file> --hold 600` → `Error: usage file not found: …`; `import <missing file> --force` → `Error: import file not found: …`; `export <file> --account 999` → `Error: account not found: 999`.
- Still not used: `purge` (never), `unclaimed`, `tui`/`watch`, `menubar` (macOS).

## add-token, re-login and more settings (cswap 1.2.0, 2026-11-24)
Verified from the installed source (`switcher.add_account_from_token`, `credentials.looks_like_api_key`, `settings.SETTING_SPECS`, `switcher._build_accounts_info`); no token was used in a probe.
- **`add-token - [--slot N] [--email E]`** — with `-`, cswap reads the token from one line of **stdin** (`sys.stdin.readline()`), so the extension never puts it in an argument. A bare `sk-ant-…` value is an API key unless it starts with `sk-ant-oat` / `sk-ant-ort` (setup-token). No Anthropic call is made. Without `--email` the account is named `setup-token-N@token.local` (or `api-key-N@…`); the email must match `^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$` (the extension also refuses a leading `-`). An occupied `--slot` prompts `Overwrite slot N? [y/N]` (the extension offers free slots only). Output: `Added Account N: <email> [personal] (from token|API key)` or `Updated token|API key for Account N (…)`. The active account does not change.
- **Re-login**: `list --json` reads the **active** account's login (and `loginExpiresAt`) from Claude Code's live store, every other account's from its stored backup. cswap resyncs the backup to a newer live login of the same account during usage fetching, as a best effort. The extension runs `cswap add --slot N` once (same account in slot N: the record is rebuilt in place with its settings kept and the dead-token state cleared; any other login would prompt to overwrite and cancel on end-of-input) when an account whose login was due, expired or `relogin_required` becomes the active one with a login that is no longer due.
- **Settings** (`cswap config set/unset`): `autoswitch.hysteresisPct` float 0–50 (default 10), `autoswitch.unhealthyTicks` int 1–100 (default 3), `run.shareHistory` bool (default true; on Windows `projects/` is shared through a junction), `usage.headerProbe` bool (setup-token usage from a 1-token Haiku request), `usage.fableProbe` bool (with the header probe, also a 1-token Fable request). Booleans are written as `true`/`false`. `autoswitch.includeApiKeyAccounts` was CLI-only at first; since 2026-12-16 it is offered under auto-switch *Rules…*, confirmed before it is turned on.

## Usage of setup-token accounts (2026-12-26, cswap 1.7 and 1.8 source, checked against this machine's cswap log)
- cswap reads it from the rate-limit headers of a 1-token request (`usage.headerProbe`, `source: "headers"`). With the quota used up the server refuses that request: `usage.rejected` holds `resetsAt`, and the percentages can be missing altogether.
- After a refusal cswap asks again only after the server's wait, 75 minutes at most (`RETRY_AFTER_FLOOR_CAP_S`), but gives a reading as current for 60 minutes at most (`TRUST_MAX_AGE_S`; 5 without a plan). In between `list --json` gives `usageStatus: "unavailable"`, `usage: null`, and the refusal only in `lastGoodUsage.rejected`.
- A setup-token that has expired or was revoked is `unavailable` with `usageError: "http-401"` on an account that is not in use, once its last good reading is over 60 minutes old (until then it still reads `ok`). On the active account cswap tries to renew the login, finds nothing to renew it with (`no_refresh_token`) and reports `relogin_required`. With a live `cswap run` session on the account the refusal reads `token_expired`; the session can hold an older token than the slot.
- `usageError` comes only with `unavailable`. Kinds seen in source: `http-<status>`, `timeout`, `network`, `tls-cert`, `setup-token` (header probe off), `refresh-failed`, `login-unverified`, `bad-response`, `oauth_not_allowed_for_organization`. A bare `http-429` means too many usage requests and is no proof of a used-up quota.
