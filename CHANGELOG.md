# Changelog

Dates below are America/Los_Angeles (Pacific Time), converted from the npm publish timestamp (`npm view <package> time`) or from a cited GitHub release. This file covers `@orangepro/mcp-server` and `@orangepro/orangepro-mcp`. It includes only versions and dates that were verified, and it does not invent release notes. For versions that already have official notes in the repo or on GitHub, those notes are summarized or linked.

## 0.2.67 — 2026-12-26

Official notes: [docs/releases/0.2.67.md](https://github.com/OrangeproAI/orangepro-mcp/blob/v0.2.67/docs/releases/0.2.67.md). GitHub release: [v0.2.67](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.67).

From the official 0.2.67 notes:

- More Python routes and calls are seen: a route declared at its router's prefix, a call on a parameter annotated with a class, a call through `from pkg import mod`, and a request the first registered route answers. A route path written as an f-string is no longer guessed.
- A Python method that only hands its own arguments to another object's method is not counted through route reach (`pass_through`); a Go `type` declaration is not counted (`type_declaration`).
- A TypeScript test that builds an object links only the methods it calls.
- `opro test-brief` names the provider `opro draft-test` will use; a `--source` that is not the analyzed checkout is refused before any model call.
- The first run after upgrading is a full run: analyzer v27.

## 0.2.66 — 2026-12-24

Official notes: [docs/releases/0.2.66.md](https://github.com/OrangeproAI/orangepro-mcp/blob/v0.2.66/docs/releases/0.2.66.md). GitHub release: [v0.2.66](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.66).

From the official 0.2.66 notes:

- Model use is opt-in: a model key found in the environment is used only after the user says yes, once; a model on the same machine needs no question. `ANTHROPIC_BASE_URL` works with or without `/v1`.
- More tests are linked to what they call: Python tests that send requests through an HTTP test client traced to the repository's own app; TypeScript tests behind ordinary imports (the repository's `tsconfig.json`, extensionless ESM imports, folder imports, imports over several lines); Playwright tests that get page objects from fixtures, and inherited methods.
- A function that only linked tests call keeps its full score instead of being cut as dead code; a run from a separate workspace applies the workspace's ignore file.
- Python classes that only declare data are not counted as behaviors.
- `opro doctor` and `opro roast` never call a test that fails on the original code a survivor.
- The first run after upgrading is a full run: analyzer v23, ORS v4.

## 0.2.65 — 2026-12-11

Official notes: [docs/releases/0.2.65.md](https://github.com/OrangeproAI/orangepro-mcp/blob/v0.2.65/docs/releases/0.2.65.md). GitHub release: [v0.2.65](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.65).

From the official 0.2.65 notes:

- `opro changed-targets` reads Python: a merged change's Python lines map to the exact function or method they fall in.
- A Python test whose `pytest.raises` block meets a different exception counts as a catch, in two exact shapes; every Python proof result names the kind of catch (proof rule v7).
- The label "No test found" is now "No linked test", and "readiness score" is "evidence score" in text; `opro rtm --status no-test-found` still works.
- The launcher package carries the MIT `LICENSE` file.
- The first run after upgrading is a full run: proof rule v7.

## 0.2.64 — 2026-12-09

Official notes: [docs/releases/0.2.64.md](https://github.com/OrangeproAI/orangepro-mcp/blob/v0.2.64/docs/releases/0.2.64.md). GitHub release: [v0.2.64](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.64).

From the official 0.2.64 notes:

- A private app's functions count: in a package laid out for a file-based router, functions reached from the router's entry files are counted, judged by what their body does. Import aliases are followed, an export through a wrapper is an export, and a rendered element is a link for following a change.
- `opro prove` fits more repositories: a TypeScript fault compiles for any return type, Jest starts the way the package's own script starts it, a TypeScript Jest config is kept, and the runner is found from a workspace root.
- `opro prove --fault-edit` takes one exact edit, also inside a class's private member, credited to the public function that reaches it.
- The Python proof handles any return type with a placeholder, and pytest's "DID NOT RAISE" counts as the test's own assertion failing (proof rule v6).
- The README says what "Not proven" means for the selected test, and what AI drafting sends to the model provider you configured.
- The first run after upgrading is a full run: analyzer v19, proof rule v6.

## 0.2.63 — 2026-12-04

Official notes: [docs/releases/0.2.63.md](https://github.com/OrangeproAI/orangepro-mcp/blob/v0.2.63/docs/releases/0.2.63.md). GitHub release: [v0.2.63](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.63).

From the official 0.2.63 notes:

- More of a JavaScript or TypeScript codebase is seen, counted and linked: library functions reached from a package's entry, getters, functions attached to an exported function, an unnamed `module.exports = function`, calls in local declarations and through `require` names, supertest route links, and non-exported helpers followed to their public callers.
- The proof chain runs Vitest, Jest and Node's own test runner as well as Mocha; installs with npm, pnpm or yarn; works in workspaces and can build each copy after the fault.
- Runs Node's own test runner (node --test, tsx --test) on Node 22; says when no supported test runner is found.
- Finer verdicts: each failing test is judged by itself, and a test process that did not end never gives a missed or gap result.
- An approved expected behavior is tied to the function's exact bytes, not its rank.
- Add-on interface 1.1: a fault given as its own edit, ranked candidates, and where an expected behavior came from.
- Removed the unused hosted-server code; the published packages are unchanged.
- `cross-spawn` 7.0.6 → 7.1.2 (a Windows-only critical advisory). The npm homepage is https://orangepro.ai.
- The first run after upgrading is a full run: analyzer v18, report data 9.

## 0.2.62 — 2026-11-20

Official notes: [docs/releases/0.2.62.md](https://github.com/OrangeproAI/orangepro-mcp/blob/v0.2.62/docs/releases/0.2.62.md). GitHub release: [v0.2.62](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.62).

From the official 0.2.62 notes:

- A proof says whether the test ran the function: caught, ran but missed, never ran ("not exercised"), or can't tell ("reach unknown"). A test that never calls the function is no longer reported as "doesn't catch a break".
- Every JavaScript and TypeScript proof changes the function at its exact position (file hash, function bytes, declared name), never by a search for its name. `name: function` properties, quoted-key methods and the unnamed default export are now proved; what raw bytes cannot confirm is refused with the reason.
- `opro probe-fault` refuses an expected behavior that is only proposed unless `--allow-proposed-oracle` is given, and the run records it.
- A proof that cannot start says why in one line. "No linked test" replaces "No test points here", and the summary counts test files that send HTTP requests.
- Model use is recorded per command (`.orangepro/model-usage.json`). `opro generate` makes one suite; `--compare` is opt-in.
- Every command accepts `--flag=value`. `--generate-limit 0` stops every drafted test.
- An optional add-on interface for `@orangepro/mcp-pro`; without an add-on nothing changes apart from one `opro doctor` line.
- The first run after upgrading is a full run: the report data format and the proof oracle version changed.

## 0.2.61 — 2026-11-16

Official notes: [docs/releases/0.2.61.md](https://github.com/OrangeproAI/orangepro-mcp/blob/v0.2.61/docs/releases/0.2.61.md). GitHub release: [v0.2.61](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.61).

- Add this changelog and `SECURITY.md`.
- Shorten the `@orangepro/mcp-server` npm `description` so it stays within npm's 255-character limit and says that optional BYOK generation sends redacted grounded context directly to the user's own model provider. The 0.2.60 description was 277 characters and was published truncated, ending at "directly to you".
- Ship `CHANGELOG.md` and `SECURITY.md` in the `@orangepro/orangepro-mcp` package (`files`). The `@orangepro/mcp-server` launcher package is unchanged in layout (`bin` and `README.md` only); it still depends on `@orangepro/orangepro-mcp`.

From the official 0.2.61 notes:

- Patch status in the reports: a function that a finished proof run verified shows "Verified test patch (not merged)" beside its evidence. It is not an evidence tier; counts and verbs are unchanged.
- `opro publish-tests` (new) delivers a verified test patch as one draft PR through the GitHub API. It runs no repository code, and refuses when the code under the PR is not the code that was proven.
- `opro install-github-action --deliver draft-pr` (new, opt-in) adds a separate deliver job, the only job with write permissions. The Actions artifact holds both reports, re-rendered with the PR link after a delivery.
- `summary.html` names and links the repository, the merged commit and the source PR.
- The one-page summary says what an `opro start` run did ("Done by this run") and roughly how long it would take by hand, with its assumptions and sources. Both reports link to the OrangePro platform.
- The repository's lockfile moves `hono` to 4.13.19 after five advisories published on 12 Nov. The local server never loads it.
- The first run after upgrading is a full run: the report data format changed.

## 0.2.60 — 2026-11-08

Published to npm at 2026-11-08 3:42 AM PT (`@orangepro/mcp-server`) and 3:43 AM PT (`@orangepro/orangepro-mcp`). GitHub release: [v0.2.60](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.60) (published 2026-11-08 3:42 AM PT). Official notes: [docs/releases/0.2.60.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/docs/releases/0.2.60.md). Changes from 0.2.46 through 0.2.60: [docs/releases/0.2.46-to-0.2.60.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/docs/releases/0.2.46-to-0.2.60.md).

From the official 0.2.60 notes:

- An opt-in GitHub Actions workflow that replays one targeted mutation proof after each merge (`opro install-github-action`, `opro actions-run`). Tested locally. The workflow asks for `contents: read` only, uses no secret, and opens no pull request. OrangePro here runs after merge on the merged build; it is not a PR or release gate.
- `opro draft-test` lets the user's own model write the new test from the brief, and checks it with `opro verify-test`.
- `--static-only` reads a repository and drafts tests without running any of its code.
- Page objects, fixtures and other test-support code leave the worklist, recognized by the test framework they import.
- The README's five evidence names are now the labels in `rtm.md`, the CLI, `opro doctor`, the MCP text and the agent docs. Tools that parse `rtm.md` need the new status names.
- The reports say what each number counts, and proof runs say what happened, time-outs included.
- `@orangepro/mcp-server` now pins its engine exactly.
- `--proof-limit 0` means no proof attempt, and `--generate-limit 0` no drafted test slots.
- The first run after upgrading is a full run: the report data format changed.

## 0.2.59 — 2026-10-27

Published to npm at 2026-10-27 3:51 PM PT (both packages). GitHub release: [v0.2.59](https://github.com/OrangeproAI/orangepro-mcp/releases/tag/v0.2.59) (published 2026-10-27 3:52 PM PT).

From the official 0.2.59 GitHub release notes:

- OrangePro no longer reads `.env` files. Model keys, the provider, its endpoint and the model come only from the shell environment, or from the `env` block of the MCP client's config.
- Dependency advisories: the MCP SDK moves to 1.32.2, zod to 4.6.7, and the Express dependencies are refreshed. The release notes state that `npm audit --omit=dev` finds no vulnerabilities.
- Proof runs no longer write the test mutation into your own files when the source folder you pass is a symbolic link. This applies in JavaScript, TypeScript, Go, Java and Python.
- More public JavaScript functions are seen (`export { a, b }` lists, `Foo.prototype.x = function …`, methods assigned to an exported object, `module.exports = { a, b }`, and an unnamed `export default function`). Only functions a package actually hands out are counted.
- New commands that take one changed function from a merged change to a reviewable test patch: `opro probe-fault`, `opro test-brief`, `opro verify-test`, and `opro export-tests`. Each writes a run folder with a manifest of checksums. A verified result means one named test caught one specified fault at its declared assertion, on one revision. It is not a claim of general correctness.
- Every build is stamped (`dist/local/build-info.json`). OrangePro refuses to run a build whose files changed after it was built, or that mixes files from two builds.
- Requirements: Node ^22.23.4, ^24.22.1 or >=26.12.1, on macOS or Linux.

## 0.2.42 through 0.2.58

Official in-repo notes:

- [docs/releases/0.2.42.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/docs/releases/0.2.42.md)
- [docs/releases/0.2.43.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/docs/releases/0.2.43.md)
- [docs/releases/0.2.44.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/docs/releases/0.2.44.md)
- [docs/releases/0.2.45.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/docs/releases/0.2.45.md)
- [docs/releases/0.2.46-to-0.2.60.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/docs/releases/0.2.46-to-0.2.60.md) (covers 0.2.46 through 0.2.60)

GitHub releases for these and earlier tags: https://github.com/OrangeproAI/orangepro-mcp/releases

Publish dates are in the table below.

## Earlier versions

For 0.2.41 and earlier, and for any version not summarized above, see the [GitHub releases](https://github.com/OrangeproAI/orangepro-mcp/releases) and the npm version history (`npm view @orangepro/mcp-server time` and `npm view @orangepro/orangepro-mcp time`). No release notes are invented here.

## Published versions

Dates are the npm publish time in Pacific Time. Unless noted, both packages were published on that date. Versions 0.2.51, 0.2.52 and 0.2.55 were not found on npm for either package. Git tags such as `v0.2.59-demo.2` and `v0.2.59-demo.3` exist in the repository and are not npm releases.

| Version | Date (PT) | Packages |
| --- | --- | --- |
| 0.2.60 | 2026-11-08 | both |
| 0.2.59 | 2026-10-27 | both |
| 0.2.58 | 2026-10-10 | both |
| 0.2.57 | 2026-10-08 | both |
| 0.2.56 | 2026-10-07 | both |
| 0.2.54 | 2026-10-06 | both |
| 0.2.53 | 2026-10-06 | both |
| 0.2.50 | 2026-10-06 | both |
| 0.2.49 | 2026-10-06 | both |
| 0.2.48 | 2026-10-06 | both |
| 0.2.47 | 2026-10-05 | both |
| 0.2.46 | 2026-10-03 | both |
| 0.2.45 | 2026-10-02 | both |
| 0.2.44 | 2026-09-22 | both |
| 0.2.43 | 2026-09-17 | both |
| 0.2.42 | 2026-09-16 | both |
| 0.2.41 | 2026-09-13 | both |
| 0.2.40 | 2026-09-06 | both |
| 0.2.39 | 2026-09-06 | both |
| 0.2.38 | 2026-09-04 | both |
| 0.2.37 | 2026-09-03 | both |
| 0.2.36 | 2026-09-03 | both |
| 0.2.35 | 2026-09-03 | both |
| 0.2.34 | 2026-09-02 | both |
| 0.2.33 | 2026-09-01 | both |
| 0.2.32 | 2026-08-26 | both |
| 0.2.31 | 2026-08-26 | both |
| 0.2.30 | 2026-08-23 | both |
| 0.2.29 | 2026-08-14 | both |
| 0.2.28 | 2026-08-13 | both |
| 0.2.27 | 2026-08-13 | both |
| 0.2.26 | 2026-08-11 | both |
| 0.2.25 | 2026-08-11 | `@orangepro/mcp-server` only |
| 0.2.24 | 2026-08-11 | both |
| 0.2.23 | 2026-08-09 | both |
| 0.2.22 | 2026-08-09 | both |
| 0.2.21 | 2026-08-04 | both |
| 0.2.20 | 2026-08-04 | both |
| 0.2.19 | 2026-08-04 | both |
| 0.2.18 | 2026-08-04 | both |
| 0.2.17 | 2026-08-04 | both |
| 0.2.16 | 2026-08-04 | `@orangepro/orangepro-mcp` only |
| 0.2.15 | 2026-08-02 | both |
| 0.2.14 | 2026-08-02 | both |
| 0.2.13 | 2026-08-02 | both |
| 0.2.12 | 2026-07-28 | both |
| 0.2.11 | 2026-07-27 | both |
| 0.2.10 | 2026-07-23 | both |
| 0.2.9 | 2026-07-22 | both |
| 0.2.8 | 2026-07-20 | both |
| 0.2.7 | 2026-07-19 | both |
| 0.2.6 | 2026-07-18 | both |
| 0.2.5 | 2026-07-18 | both |
| 0.2.4 | 2026-07-10 | both |
| 0.2.3 | 2026-07-07 | both |
| 0.2.2 | 2026-07-07 | both |
| 0.2.1 | 2026-07-07 | `@orangepro/orangepro-mcp` only |
| 0.2.0 | 2026-07-06 | both |
| 0.1.0 | 2026-07-04 | `@orangepro/orangepro-mcp` only |
