# OrangePro (`opro`)

Try graph-grounded test generation **on your own machine, before creating a tenant
or granting repo access.** OrangePro builds an evidence graph from a
local checkout, scores its test evidence, generates a few grounded tests with **your own
model key**, and exports a portable evidence pack you can inspect — and later promote
into a hosted OrangePro tenant.

## Privacy first

- **No stored source.** Source is read in-process. When model generation is enabled,
  redacted source excerpts may be sent to your configured BYOK provider; OrangePro does
  not upload repos to an OrangePro tenant and does not store raw source in local artifacts.
- **Metadata-only artifacts.** `metadata_only` means **no source code** in the graph,
  manifest, or evidence pack — only file paths, names, hashes, frameworks, and provenance.
  Source files are read in-process only to ground generation, and obvious secrets are
  redacted first. **Generated test bodies are model output kept in the local graph; the
  exported pack and graph HTML exclude them by default — embed bodies in the pack only with
  `--include-generated-bodies`.** *Text you explicitly supply via a CSV/Markdown template* (requirement
  titles, descriptions, acceptance criteria) **is** included in the pack — that text is the
  reviewed evidence you chose to provide, so keep templates to releasable business metadata.
- **Your keys stay yours.** Model API keys are read from the environment at call time
  and are never written into the graph, config, or pack.
- **Local only.** All workspace-local writes live under `.orangepro/`; no source or test files in your repo are written. Add
  `.orangeproignore` (same spirit as `.gitignore`) to exclude paths from analysis.
- **Static-only runs, for code you don't trust.** `opro start --static-only` (or `ORANGEPRO_STATIC_ONLY=1` in the
  environment) reads the repository and drafts tests, but runs none of its code: no proof, no coverage run, and no Go
  compile check (Go drafts say "Not compile-checked"). Commands that would run it (proof, probes, containers, setup
  commands) refuse. `--proof-limit 0` alone stops proof attempts but still compile-checks Go drafts, which starts the
  package's test program.

## Install

```bash
npm ci && npm run build
npm link   # one-time: exposes the short `opro` command on your PATH
# CLI is then available as: opro …  (equivalently node dist/local/cli.js …, or `npm run local -- …` in dev)
```

## Demo (one reproducible run)

```bash
node scripts/demo-local-proof-kit.mjs --repo /path/to/repo --provider deterministic
```

Runs analyze → score → doctor → gaps → generate (Local KG vs raw prompt) → export
end-to-end in a throwaway workspace and prints a readable report when running from a
source checkout. npm users can run the CLI commands below directly.

## CLI

```bash
opro                            # one-command start: analyze, optional AI weak links, graph, RTM, next actions
opro init                       # create the .orangepro/ workspace
opro analyze .                  # build the local evidence graph + write .orangepro/behavior-coverage.html (scan-all by default)
opro status                     # fresh / stale / missing + score + privacy
opro doctor                     # smallest next source that improves test quality
opro score                      # evidence score + breakdown + "why not higher"
opro gaps --limit 10            # behaviors with weak/missing test evidence
opro generate --target REQ-001 --framework playwright --limit 3   # one graph-grounded suite, saved to the graph
opro generate --compare --limit 3  # also a prompt-only suite and a judge: scored side by side + report (about three times the model use)
opro generate --base main       # PR-scoped: target only behaviors the diff vs main touches
opro generate --pr 123          # advanced: checks out PR #123 (changes your working tree), re-analyzes, targets its diff
opro generate --base main --background   # PR-scoped + detached; poll with `opro jobs`
opro jobs [<id>]                # list background jobs, or show one (status + outputs + log)
opro explain <generated_test_id># which evidence anchors grounded a test
opro update                     # incremental, non-destructive refresh
opro changed --base main        # changed files + affected behaviors/tests
opro changed-targets --base <sha> --merged <sha>   # read-only: map a merged change's lines to exact functions (JS/TS, Python)
opro probe-fault --target-record <file> (--fault <operator>@<byte> | --fault-edit <file.json>) --oracle <file> --fixture <file> --tests <files> --witness <file>
                                # one exact fault, the named existing tests on an original and a faulty copy, inside a container
opro test-brief --from-run <run>  # for a fault the existing tests missed: what a coding agent needs to write one new test
opro verify-test --from-run <run> --brief <run> --candidate <patch> --assertion <file>
                                # run the new test on the original, the same fault and the restored copy, inside a container
opro install-github-action --profile-from <folder>   # preview an opt-in post-merge workflow; --yes writes it (never commits or pushes)
opro actions-run --event-name push --event <file> --profile <file> --repo <checkout> --out <folder>
                                # the workflow's step: the whole chain above for one merged change, under one time limit
opro draft-test --from-run <run> --brief <run> [--provider anthropic] [--model <id>]
                                # your model writes that test from the brief, with your key; then verify-test runs on it
opro export --out orangepro-evidence-pack.json
opro analyze . --no-coverage-html # skip the behavior report HTML (it is written by default)
opro export --format graph-html # write just the explorer (orangepro-graph.html)
opro mcp                        # run the MCP server (stdio)
```

Report commands default to `.orangepro/`. When you are collecting a public
validation bundle, pass an explicit local path such as
`opro rtm --format json --out /tmp/orangepro-run/rtm.json`.

Runnable Python and Go generation uses local syntax validators before OrangePro
returns a run command: `python3` for pytest bodies and `gofmt` for Go bodies. If
the toolchain is missing or the generated body is not valid for that language,
the test is returned as a grounded draft with no run hint.

Scan-all is the default: `analyze` no longer caps inferred behavior anchors at a low
number (lower it with `ORANGEPRO_MAX_FLOWS` / `ORANGEPRO_MAX_FILES` only to bound a
huge run), and it prints `files scanned: N` plus any cap that was hit.

### Evidence graph explorer

`analyze` writes a **self-contained, offline** behavior report to
`.orangepro/behavior-coverage.html` **by default** (`--no-coverage-html` to skip). The
graph explorer described below is written by `opro export --format graph-html`
(standalone `orangepro-graph.html`) — no CDN, no network, metadata-only (never source,
bodies, or prompts).
It opens
score-first, shows a *summarized* evidence layer (not a 3k-node hairball), and lets you
search a symbol (e.g. `useScaledAmount`), click it, and see the connected files, tests,
behaviors, and provenance — the visual half of "here's *why* the generated tests are
grounded." Tabs: Overview · Coverage (behavior → test → file/symbol) · Gaps. Deep-link with
`?select=<id|label>&view=<overview|coverage|gaps>`.

Add `--json` to any read command for machine-readable output. Optional enrichers:
point `analyze` at a small CSV requirements template or Markdown docs to raise the
score and test specificity (`analyze . --paths payments-template.csv`).

## BYOK (bring your own model key)

Provider adapters, auto-detected in order **OpenAI-compatible → Ollama → Anthropic**:

| Provider | Env |
|---|---|
| OpenAI-compatible | `OPENAI_API_KEY`, optional `OPENAI_BASE_URL`, `OPENAI_MODEL` |
| Anthropic | `ANTHROPIC_API_KEY`, optional `ANTHROPIC_BASE_URL` (with or without `/v1`), `ANTHROPIC_MODEL` |
| Ollama (local) | `OLLAMA_BASE_URL`, optional `OLLAMA_MODEL` |
| Anthropic | `ANTHROPIC_API_KEY`, optional `ANTHROPIC_MODEL` |

With **no model key set, no tests are generated** — `generate` returns setup guidance
instead (the BYOK contract never silently degrades to a non-model output). To run fully
offline, opt in explicitly with `--provider deterministic` (CLI) or
`ORANGEPRO_ALLOW_DETERMINISTIC=1`, which uses a clearly-labeled deterministic stand-in.
Static analysis, scoring, gaps, and pack export never need a model.

**Model use is opt-in.** A key in your environment is not used until you say yes. The first run in a terminal that could send code to a provider asks once; the answer is kept for your user in `~/.orangepro/config.json` and covers every repository and every model feature (drafting, AI link and flow suggestions, the comparison judge). Change it with `opro config model-use allow|deny|ask`. For one run: `--use-model` or `--no-model`; naming `--provider` or `--model` on the command is a yes for that run. For CI and MCP clients: `ORANGEPRO_MODEL_USE=allow|deny` (in the shell, or the `env` block of the client's config); an MCP tool call can pass `use_model: true`. With no answer and no terminal, nothing is sent and one line says how to turn it on. A model on this machine (an endpoint at `localhost`, `127.x.x.x` or `::1`, such as a local Ollama) sends nothing off the machine and needs no answer. The answer is never read from the scanned repository.

### v5 batched generation (opt-in)

The auto-prove generation lane (`opro start`, the `orangepro_start` MCP tool, and the PR
diff path) defaults to the **v2** prompt strategy. Opt into the **v5** batched two-phase
strategy (plan scenarios → batch-generate) with `--prompt-version v5` (CLI) or
`prompt_version: "v5"` (MCP). The flag only changes **which** tests are drafted — a
generated test is still marked Proven only when it genuinely kills the null-sentinel mutant
via the **unchanged** dynamic-proof oracle. The default path is unchanged (no key required
for v2/deterministic; existing behavior and CI are untouched).

For v5 generation started through `opro start`, each priority flow gets two bounded
planning attempts. If the configured model still returns no accepted distinct scenario,
the report retains deterministic contract and failure-path **manual intents** for the
missing slots. These are explicitly non-runnable, are never presented as model-generated
code or proof, and include the redacted planning failure that caused the fallback.
`.orangepro/generation-diagnostics.json` records each flow's requested slots, attempts,
accepted model plans, manual fallbacks, and redacted rejection reasons. It never stores
raw prompts, raw model responses, source code, or provider keys.

Exercise the live v5 loop against a tiny fixture with a keyed smoke:

```bash
# LIVE (requires a BYOK key — fails clearly, exit 2, if none is set):
OPENAI_API_KEY=sk-... npm run smoke:generate-prove-v5
# or ANTHROPIC_API_KEY=... / OLLAMA_BASE_URL=...

# Offline plumbing check (flag accepted + start completes; generation lane is key-gated):
node scripts/smoke-generate-prove-v5.mjs --fake
```

**CI note:** `smoke:generate-prove-v5` (LIVE) needs a real provider key and is intentionally
NOT wired into the default CI. To add a keyed job, expose one of `OPENAI_API_KEY` /
`ANTHROPIC_API_KEY` / `OLLAMA_BASE_URL` as a CI secret and run `npm run smoke:generate-prove-v5`.
The end-to-end v5→Proven wiring is covered offline (no key) by
`tests/local/autoProve.test.ts` ("v5 track wiring"), which drives the real v5 branch with a
fake provider.

## Scenario buckets (generation diversity)

`generate` is **target-focused**: it picks the top-gap behavior (or your `--target`)
and produces up to `--limit` tests for that one behavior, each covering a different
lightweight **local scenario bucket** when the evidence supports it:

`happy_path` · `validation_error` · `edge_case` · `integration_flow` · `security_privacy` · `regression`

Buckets are chosen from the behavior's own evidence (acceptance criteria, code
context, related tests, weak/candidate edges) and are **never padded** — an
unjustified bucket is skipped rather than filled with a generic smoke test. Each
generated test reports its bucket, cites the evidence anchors it used, and discloses
any weak evidence. Passing several `--target` ids splits the budget across them (each
gets a test when the budget allows, in priority order). Total caps are unchanged
(default 3, max 5).
These are the local kit's own categories — the hosted platform owns full bucket
orchestration, caps, and lifecycle coverage.

## MCP (any agent: Cursor, Codex, Claude, Copilot, …)

Run `opro agent --client claude-code|cursor|codex|opencode` to print a client-ready MCP
config plus the write/run/report loop. The shipped guide is
[agent-workflow.md](agent-workflow.md), with per-agent setup notes for
[Codex](agents/codex.md), [Claude Code](agents/claude-code.md),
[Cursor](agents/cursor.md), and [OpenCode](agents/opencode.md).

```json
{
  "mcpServers": {
    "orangepro-local": {
      "command": "node",
      "args": ["/absolute/path/to/orangepro-mcp/dist/local/cli.js", "mcp"],
      "env": { "OPENAI_API_KEY": "<your local key>" }
    }
  }
}
```

First-slice MCP tools (same behavior as the CLI, same core): `orangepro_start`, `orangepro_analyze_sources`,
`orangepro_graph_score`, `orangepro_status`, `orangepro_doctor`, `orangepro_find_test_gaps`,
`orangepro_record_run`, `orangepro_prove`, `orangepro_prove_loop`, `orangepro_stats`, `orangepro_rtm`, `orangepro_update_graph`,
`orangepro_changed_impact`, `orangepro_ai_links`, `orangepro_ai_flows`, `orangepro_generate_tests`,
`orangepro_explain_test`, `orangepro_export_evidence_pack`, `orangepro_install_github_action`. **No upload, commit or push tools.** The installer is the one tool that writes files into a checkout: it previews by default and writes the workflow and `.orangepro/actions/` only with `dry_run: false` and a matching `confirm`.

### Tool modes (baseline vs diff/PR)

Two explicit classes, so an agent never fabricates PR analysis when there is no PR:

- **Baseline tools** — the *"try OrangePro on any repo"* entry point. They run on the
  current local graph/checkout and need **no diff or PR**: `orangepro_start`,
  `orangepro_analyze_sources`, `orangepro_status`, `orangepro_graph_score`,
  `orangepro_doctor`, `orangepro_find_test_gaps`, `orangepro_rtm`,
  `orangepro_generate_tests`, `orangepro_record_run`, `orangepro_prove`, `orangepro_prove_loop`, `orangepro_stats`,
  `orangepro_explain_test`, `orangepro_export_evidence_pack`.
- **Diff/PR tools** — only for **real code-review situations**. They require a git repo
  and a real diff vs a base ref (default `main`). Today: `orangepro_changed_impact`
  (future helpers may split risk and test-plan output, but they are not separate MCP
  tools today). When there is nothing to
  analyze they return a structured `status` + `guidance` instead of fabricated output:
  - `not_a_git_repo` — the checkout is not a git repository.
  - `missing_base_ref` — the base ref does not exist; pass an existing `base_ref`.
  - `no_diff` — no changed files; run on a feature branch, pass `base_ref`, or use
    `orangepro_find_test_gaps` for baseline opportunities.

  Still no source/test file writes and no repo upload to an OrangePro tenant — and no hallucinated impact when there is no diff.

## The evidence graph

OrangePro-shaped, test-generation-oriented — **not** a generic code graph. Every node and
edge carries an **evidence strength** (`hard` / `reviewed` / `candidate` / `weak`) and
**provenance**. Explicit source refs, exact ids/paths, and reviewed template rows are hard
evidence; LLM/similarity inference is candidate-only and never counts as proof. Generated
tests link back to the graph evidence that grounded them, and disclose any weak evidence used.

For coverage scoring, OrangePro uses one public glossary:

- **Proven** means a dynamic targeted-proof ledger certificate closed for the behavior: baseline
  green, target mutated, same test failed at an assertion, and the target was not mocked. The static
  map covers the whole repo; the dynamic pass proves only the top few eligible behaviors per run
  (default 5, `--proof-limit` to change). The traceability row says **Reproven (this run)** when the
  proof was made in this run.
- **Runs under tests** means the repo's own coverage tool executed the code, but not that an
  assertion checked the behavior.
- **Linked** means a test calls this exact function: a structural link, not proof.
- **Unconfirmed** means a test file or a test with a similar name points here, but no call was
  traced: a lead, not evidence.
- **No linked test** means no test is linked to it in the analyzed code. A test may still exist that the analysis could not trace. It does not mean “untested.”

The reports, `tests.csv`, `rtm.md` and the CLI use these same five names (the README's evidence
tiers). Earlier versions of the traceability matrix used other names for these tiers;
`opro rtm --status` still accepts them.

LLM, similarity inference, and static hard TESTED_BY/COVERS edges stay Unconfirmed or
Linked until a dynamic targeted proof closes.

### JavaScript and TypeScript: what is seen, and what is counted

Besides `export function`, `export const … = () =>`, exported classes and
`exports.name = function`, the analyzer sees five more ways of making a function public:

| Way | Example | Symbol |
|---|---|---|
| Export list | `export { load, save as persist }` | `load`, `save` (alias `persist`) |
| Prototype method | `Stack.prototype.push = function () {}` (with `Stack` exported) | `Stack.push` |
| Exported-object method | `var api = module.exports = {}; api.fetch = function () {}` | `api.fetch` |
| Object-literal export | `module.exports = { load, count() {}, first: function () {} }` | `load`, `count`, `first` |
| Unnamed default export | `export default function () {}` | `default` |
| Getter on the exported object | `Object.defineProperty(req, "fresh", { get: function () {} })`, or a call to a helper whose only statement is that `defineProperty` on its own parameters (`defineGetter(req, "fresh", function () {})`) | `req.fresh` |

Seeing a function does not count it. A function made visible this way is counted as a
behavior only when it is public (the same path, owner, name and public-entry rules as any
other function; an entry file that hands a file out as `exports.name = require("./x")`
makes that file public; in a library package, one not marked `"private": true`, so is every
file its entry reaches through relative `import`, `export … from`, `require()` or `import()`,
within that package, under the same folder rules (files under `helpers/`, `utils/` and similar
folders stay out)), is not documented `@private` / `@internal` by its own JSDoc, and
does not have a trivial body. A trivial body is empty, returns or stores a value
unchanged, or passes its own parameters straight to a counted function in the same file.
Anything that computes, compares or decides counts; when it is unclear, it counts. What
is not counted stays in the graph with `denominator_reason_code` `trivial_body` or
`documented_private`. Functions that were already counted are never re-judged.

**A Python class that only declares data is not counted.** This covers a module-level class
whose body holds only a docstring, `pass` or `...`, annotations, and names bound to literal values
(numbers, strings, booleans, `None`, and tuples, lists or sets of them), and whose only decorator,
if it has one, is the standard `dataclass`. Exceptions that only set a code, enums and plain data
models are of this kind: they decide nothing. Such a class stays in the graph with
`denominator_reason_code` `data_only_class`. The rule reads the body, not the base class, and it
applies to classes counted before as well. A method, a nested class, a name bound to a call or any
other expression, or another decorator keeps the class counted.

A private app (`"private": true`) has no entry file, so it is read from where its router
starts. Under a folder named `app`, `pages` or `routes` (at the package root or under `src/`),
a file that default-exports a function or class, or exports an HTTP method handler (`GET`,
`POST`, …), is an entry file; so is a root `middleware` file that exports a function. No
framework is named: the rule reads the folder and what the file exports. Every file those
entries reach through run-time imports, within the package, is public under the same checks
as above, and a reached function is marked `behavior_surface: "app_reach"`. This walk, and the
library one, follow an import alias declared in `tsconfig` (`paths`, `baseUrl`) as well as a
relative path. Three more readings apply there:

- **An export through a wrapper is an export.** In a reached file, a module-level function
  exported only as `export const X = wrap(Impl)` (or `const X = wrap(Impl); export { X }`) is
  seen under its own name (`seen_by: "wrapped_export"`). The call must be handed exactly one name.
- **A component that only hands its props on is a trivial body** when app reach alone would
  count it: its body returns one JSX element built from fixed values and what it was given. A
  condition, a default, a computed value, a callback written in place, or any other statement
  makes it a function that decides something. A function counted by its name, its path, an
  entry file or a library's reach keeps its count.
- **Rendering is a link for following a change.** `<Name />` in a function's body is recorded
  as a `RENDERS` link to the function `Name` resolves to. `opro changed-targets` follows it as
  it follows a call. It is never scored, never test evidence, and flows do not follow it.

Shapes the analyzer recognises but does not map are listed, per file, under
`analysis.not_supported` in `graph.json` (for example a getter set up through a helper
function that does more than define it, a property whose name is built at run time, a function attached to an exported
function, or an unnamed `module.exports = function () {}`), and `opro analyze` prints
one summary line for them. They are disclosed, not silently missing.

`opro changed-targets --base <sha> --merged <sha>` maps the changed lines of a merged
change to the exact functions they fall in, and to the counted functions that call a
changed helper. Lines that belong to no function, or that cannot be followed to a counted
function, are reported as `unknown` and mark the run incomplete: they are never reported
as low risk. Each target is a record of the function's exact bytes and hashes. `opro prove
--target-record <file>` re-derives the record from the file before trusting it. Every
JavaScript and TypeScript proof changes the function at its exact position (its file's
hash, its own bytes and the name it is declared under), never by searching for its name;
`--preview` shows that change without running a test. A function whose position cannot be
confirmed on raw bytes is refused with the reason: an arrow without a body in braces, a
return type or type parameter written with braces, or an unbalanced brace inside a string,
regex or comment in the body. Changes proposed by other components use the same location
format (`src/local/contracts/location.ts`).

**Python.** `opro changed-targets` reads Python files as well, with the grammar `opro analyze`
uses; no Python is started and nothing from the repository runs. A changed line maps to
the function or method that holds it, named as in the graph (`name`, `Class.method`). The
details that differ from JavaScript:

- A line inside a function defined in another function belongs to the function around it.
- A decorator line belongs to the function it decorates, and the record's exact bytes include
  the decorators.
- A change that touches only a docstring (of a function, a class or the module) is not code,
  like a comment. A program that reads `__doc__` at run time is the exception this misses.
- When one file defines a name twice (a property and its setter, `typing.overload`
  variants), the graph keeps the first. A change inside a later one is reported as `unknown`.
  A class is never a target.
- A lambda bound to a name is `unknown`.
- A function's span ends at its last line of code or docstring: comments after it are not part
  of it.
- Where the grammar reports a syntax error on a changed line, or inside the function a block
  maps to, the block is `unknown: parse_error` and nothing is mapped. The grammar does not read
  every valid file (a call written `match(x)` as a statement is one case), and it accepts some
  wrong indentation without an error. If the grammar cannot be loaded, each Python file is
  `unknown: grammar_unavailable`.
- The package root of a Python record is the nearest folder with a `pyproject.toml`, `setup.py`
  or `setup.cfg`.

For a Python target the next step is `opro prove --target-symbol <id> --test <test>` by name: a
target record is checked only for JavaScript and TypeScript, and `probe-fault`, `test-brief`,
`verify-test`, `export-tests` and `actions-run` are JavaScript and TypeScript only
(`actions-run` maps those two languages only, so a Python file never takes one of its target
places). Go and Java files are still `unknown: other_language`.

An approved expected behavior holds for the function's exact bytes. If the function's code, its file or the commit changes, the approval no longer applies. If only the function's place in the ranking moves, it still applies, and the receipt records both the rank at approval and the current rank.

`opro probe-fault` asks one narrow question about one target: do the named existing tests
notice one small, valid fault inside it? It takes a target record, a fault written as
`<operator>@<byte offset>` (two operators exist: `rounding_floor_ceil`, which swaps
`Math.floor` and `Math.ceil`, and `negation_removal`, which removes a unary `!`), an
approved expected behavior (`oracle.json`) with a small witness script, the fixture manifest
that describes how the repository runs its tests and in which container, and the test files.

- The fault is checked before anything runs: it must be exactly one node of the operator's
  kind, strictly inside the recorded function body, and the faulty file must still parse.
- The proof script makes an original and a faulty copy from the commit's own files (never
  untracked files such as a `.env`), and changes the faulty one by exact position. Every command
  that runs the repository's code (Mocha with the options the fixture allows, never the
  repository's own `.mocharc`; Node's syntax check; the witness) runs in a container with no
  network, a read-only root and read-only copies, no capabilities, and one writable output folder.
  A boundary check runs before every stage, in that stage's shape.
- The witness must give the same answer twice on the original and a different one on the faulty
  copy, or no claim is made.
- The result is computed from the stage files: `caught_by_existing` (a selected test that passed
  on the original fails on the fault at an assertion: the error's first stack frame is in that
  test's own file, it is not a `TypeError`, `ReferenceError`, `SyntaxError` or `RangeError`, and when
  the stack was rewritten to start at the test's call, as supertest does, it was not really raised
  in repository code outside the test), `survived_unverified` with the scope it
  covers (the selected tests, or the whole suite when `--full-suite` also ran on both copies), or
  `invalid_mutation`, `inconclusive` or `blocked` with a reason. A run in which no test executed,
  a test was skipped, or a different set of tests ran is never a survivor.
- **Each failing test is judged by itself.** One test that fails at its assertion
  catches the fault, whatever else failed. Tests that also newly fail off an assertion are listed
  (`also_failed_off_assertion`) and said in the sentence; they are not counted. A run whose only
  new failures are off an assertion is still no claim (`failed_off_assertion`).
- **A test the runner itself times out** (its own per-test limit, never the stage's deadline), which
  passes on the original, catches the fault when a second run of the same stage times out the same
  test (`how: "timed_out"`). If it does not repeat: no claim (`fault_timeout_not_repeated`).
- **A test process that does not end by itself.** A stage whose complete signed report has arrived is
  stopped 10 seconds later if its process is still alive, and a stage that reaches its deadline is
  judged by its report when it has a complete one. Either is marked `process_did_not_exit`. Such a
  stage can show a fault caught. It never shows a fault missed: with every test green it is no
  claim (`fault_process_did_not_exit`), and `verify-test` and `export-tests` never take it as a
  clean stage.
- **Which results these three rules touched.** A result one of them decided carries
  `verdict_rules: "orangepro.verdict_rules.v1"`. A result without it is exactly what the rules
  before them give. `classifier_version` names the definition of "at an assertion" and is unchanged.
- Everything is written to `.orangepro/proof-runs/<run-id>/`, with `MANIFEST.json` last. The
  checkout is not changed. It needs Docker and an installed checkout (the fixture's test runner in `node_modules`).

  **Which test runner.** The first word of the fixture's `commands.full_suite_expanded` names it:
  `mocha`, `vitest` (versions 4 and 5), `jest` (version 30), or `node` / `tsx` with `--test` for
  Node's own runner, `node:test` (on Node 22). Anything else is refused by name, and so is a runner
  that is named but not installed.
  - Mocha runs with the fixture's options only, never the repository's own `.mocharc`.
  - Vitest and Jest load the repository's own config, since their projects do not run without it. Over
    it the stage forces: one try per test, no stop at the first failure, no coverage, an empty run
    fails, OrangePro's reporter is the only one, and every test file runs in a process other than the
    reporter's. Vitest 5's cache of transformed modules is kept in the container's `/tmp`, since a
    stage mounts `node_modules` read-only. On Vitest a focused test (`.only`) fails the run; on Jest it leaves the other tests
    skipped, which the result reports as no claim. A fixture may pass a config path, a project name
    and a test folder inside the repository; any other option is refused.
  - On a Vitest project the faulty file's syntax check and the witness go through the project's own
    Vite, so TypeScript source loads as it does under test; the witness is then an ES module
    (`.mjs`). A TypeScript target under Jest gets no witness answer and ends inconclusive.
  - "Fault line run by the selected tests": on Mocha, from V8 coverage of the original. Vitest and
    Jest transform a file before it runs, so there one more stage (`reach_marked`) runs the selected
    tests on a copy of the original whose fault site writes an empty marker file when it runs.
  - A new test is one added `it(…)` call (on Vitest and Jest, `it(…)` or `test(…)`), a statement of
    its own. A new row in a table of cases is refused, and so are `.each`, `.todo`, `.fails`,
    `.skipIf`, `.retry` and the runner's helper object (`vi`, `jest`) on the added lines.
  - `node:test`: the fixture's command is `node --test …`, `node --import tsx --test …` or
    `tsx --test …` (the same thing). `--test` must be there: a test file run by itself
    (`node test/file.js`) is refused, because then nothing separates a test from the report about
    it. The only loader is the project's own tsx, and the only other option taken is
    `--test-concurrency`; the option that runs test files inside the runner's own process is
    refused by name. Each test file runs in a process of its own and OrangePro's reporter in the
    runner's, where it signs the one report. The runner's version is the Node version of the
    fixture's image, so a `node:test` fixture must give `environment.node`; a major other than 22
    is refused until it is measured. The checkout still needs its `node_modules` folder.
    - A test left unfinished when its file ends ("cancelled") is a failure that is not at an
      assertion: never a pass, and never a catch by itself. Node's own per-test time limit is read
      as the runner's time-out, so the repeat rule above applies to it.
    - A test file whose process ends before it reports any test is a failure of the file, and the
      runner's totals then disagree with the report, which is no claim.
    - A new test is one added `it(…)` or `test(…)` call with a title and a function that takes no
      parameter. Options (`{ skip }`, `{ todo }`, `{ timeout }`), the test context (`t.test(…)`,
      `t.mock`), `mock`, `.only`, `.skip` and `.todo` are refused.
    - With tsx, the faulty file's syntax check uses the esbuild beside the project's tsx, and the
      witness runs under `node --import tsx`.
    - Known limits: a test file's process tells the runner its own results over a channel that is
      not signed, and it runs as the same user as the reporter, so code written for the purpose can
      read the reporter's memory through `/proc`. What a test prints never reaches the report, and
      the key is not in a test's input, environment or arguments. `verify-test` says so in the
      verdict's `limits`.
  - Known limits: Jest reports a failing `beforeAll` as a failure of each test under it, not as a
    hook failure, and does not report an error thrown after a test has finished.
  - A run with no `--tests` and `--full-suite` names its two test stages `original_suite` and
    `fault_suite`.

When the existing tests missed the fault, two more commands close the gap with one new test.
`opro test-brief --from-run <run>` checks that run against its manifest and refuses unless its
result is `survived_unverified` (and no other existing test failed on the fault when the whole
suite ran). It also refuses a survivor that cannot be verified: the whole suite red on the
original, a whole-suite count other than the fixture's baseline, or selected tests missing from
the whole suite. It writes a brief (`generation-request.json` and `brief.md`): the approved expected
behavior, the fault, what the existing tests did on both copies, the selected test files as the
commit has them, where the new test goes, and a template for the assertion record. It runs
nothing. It refuses `source_mismatch` when `--source` names a folder other than the analyzed
checkout, and its last line (and `draft_provider` in `--json`) says which model provider
`opro draft-test` would use: the one named, the only one set, or, when several keys are set, the
`--provider` flag it will need, so one provider serves every step of a chain. Whoever writes the test (a coding agent, a model, or a person) returns two files:

- a patch, as `git diff` writes it, that only adds lines to one of the selected test files: one
  new `it(…)` statement with everything the test needs inside it. The test may change only what it
  declares itself, and only direct members, one level and named in the code (`local.name` or
  `local['name']`), of a local it makes itself: an object or array literal, a function or class,
  `Object.create(…)`, `new Object()` with no argument, or `new` of `Error` and its subclasses, `Date`,
  `Map`, `Set`, `WeakMap`, `WeakSet`, `Array`, `RegExp`, `URL`, `URLSearchParams`, `Promise`,
  `ArrayBuffer`, `DataView` or a typed array. Values from other calls (an app from `express()`, a
  handler's `req` or `res`) and anything from outside the test are read-only to it. No object it
  writes, defines or makes may get the members `stack`, `stackTraceLimit`, `prepareStackTrace`,
  `captureStackTrace` or `__proto__`. It may load no module the file does not already load (only as
  `require('…')`), and may not use `.only`, `.skip`, `.retries`, `process`, `globalThis`, `global`,
  `module`, `exports`, `eval`, `Function`, `Reflect`, `Proxy`, `this` inside a nested function, `with`,
  or the members `constructor`, `caller`, `callee`, `__proto__`, `__defineGetter__`,
  `__defineSetter__`, `__lookupGetter__`, `__lookupSetter__`, `captureStackTrace` and
  `prepareStackTrace`. Mocha's `before`, `after`, `context` and the like count as hooks only when the
  file does not declare a name of its own for them. OrangePro applies the patch itself, byte for byte, checks that
  `git apply` gives the same bytes, and reads the new test on its syntax tree with names resolved by
  scope; anything else is refused by name;
- `assertion-record.json`, which names the new test (its full title, as Mocha reports it), the line
  where its declared assertion call names its check, what it checks, and who wrote it and what they
  saw (a test written by a coding agent or a person is marked assisted). The run profile, which
  every stage file names, records the hash of this file and of the patch before any stage runs.

`opro verify-test` checks both against the brief (rebuilt and compared byte for byte) and the fault
run, re-plans the same fault and requires it to be the recorded one, then runs these stages in the
container: the new test's file on the original, twice; on the fault, twice; the whole suite on the
fault; the file on the fault with the original's code kept beside the site, never run
(`(0 ? original : 1 ? fault : original)`, used only when it parses exactly as the fault with the
site replaced, so that a missing semicolon cannot join it to the line before; otherwise the run is
refused before any copy runs); the file after the original bytes are written back (and
hash-checked); the file on the original with the fault's code kept beside the site the same way; and
the whole suite on the original. The result is `verified_gap`
only when the new test passes on the original and after restoring, fails at its declared line on
the fault, gives the same results when run again, is the only test the whole suite fails on the
fault, gives the same results when only the other version's code is added beside the site, never
run (which catches tests that follow the code's text, by any common reading, but not a test written
to get past it), fails, on both fault runs, at the column where its declared assertion names its
check (for a property assertion such as `expect(x).to.be.true`, the `.` before the property), and
the whole suite with it passes on the original with one more test. Otherwise it is `candidate_failed`, `not_caught`, `caught_off_assertion`,
`inconclusive` or `blocked`, with a reason in plain words (`not_caught` needs none). A fault allows
at most three candidates, counted over every probe-fault run of it (whatever its rationale, and
also verify runs made before the fault's key was recorded), and a repair keeps the first
attempt's declared assertion and condition. The verdict lists the earlier attempts and what the
result does not establish, including that a test which reaches Mocha's own objects is not excluded,
so the patch is reviewed before it is delivered. The exit code is 0 for every result; the `result`
field decides. The checkout is not changed.

**How a stage reports.** The new test runs in the same process as OrangePro's Mocha reporter, so
the channel is not unforgeable from inside that process. Two things hold together. First, before any
stage runs, verify-test refuses a test that writes to anything it did not make, built-ins and their
prototypes included (`Buffer.prototype.base64Slice = …`, through an alias, a computed name,
`Object.defineProperty` or `Object.assign`); these are the checks on the test's code in
`candidatePatch.ts`. Second, when the reporter loads, before Mocha loads any test file, it takes what
it uses: it encodes and signs the report from character codes and functions it holds itself, never
through a method a test could replace later. It also reads a key that is new for every stage, which
the parent gives only to the reporter, on stdin; the key is in no argument, variable, mount or file.
The reporter writes one report to stdout, signed with that key, and nothing to the output folder. A
stage's report counts only when there is exactly one signed frame and it verifies. A missing, extra
or unsigned frame, or a `report.json` in the output folder, makes the stage `report_tampered`, and
the result inconclusive, never a pass or a catch. A test that reaches Mocha's own objects, the
reporter or a built-in through a route those checks do not refuse is not excluded, so the patch is
still reviewed. `probe-fault` and `export-tests` use the same channel.

`opro draft-test --from-run <run> --brief <brief run> [--provider anthropic|openai|ollama] [--model <id>]`
lets OrangePro write that test with your model and your key. The key comes only from that command's
environment (`ANTHROPIC_API_KEY=… opro draft-test …`); name the provider when more than one key is set. It
checks `--source` before any model call (`source_mismatch`), and a draft whose verification stops on
an unexpected error is kept in its run folder (`draft.json` names the error), so a paid answer can
still be checked with `opro verify-test --candidate`.
Once the provider is built, every provider variable is removed from the environment, before
verify-test, git or docker starts. Nothing it writes may hold the key's exact value, and error text
is redacted by that value. A `*_BASE_URL` value is printed and recorded only as its variable's name
(`<ANTHROPIC_BASE_URL>`), here and in every log the kit redacts. The default model is `claude-opus-5-5`. It checks the brief as verify-test
does, then sends the brief's `generation-request.json`, verbatim, under a fixed header, and nothing
else. The model returns one JSON object: the file, the describe block, the `it(…)` call, the
assertion line and its condition. OrangePro adds the test at the end of that block, indented like its
neighbours, and writes `candidate.patch` and `assertion-record.json` (generation `by: provider`, the
provider and model as `agent`, marked assisted). It then runs verify-test on them unchanged. There are
at most three attempts per fault, counted as verify-test counts them, plus attempts that never ran.
A repair is shown its own earlier test and verify-test's verdict, and may change only setup lines,
never the file, the describe block, the title, the declared assertion line, its condition or another
assertion line. `not_caught` and `blocked` stop the attempts, and so does a provider error, which is
not counted. Each attempt keeps its own run folder (kind `test_draft`): the prompt, the reply, the
patch and record when they were made, and `draft.json`, which names its verify run.

`opro export-tests --from-run <verify-test run>` turns a `verified_gap` run into what a reviewer gets.
It writes `orangepro-tests.patch`, rebuilt from the verified bytes: one allowed test file, lines added
only, and checked to give those exact bytes both by OrangePro's reading and under `git apply`. The
fault stays separate in `diagnostic-fault.patch` and is never to be merged. It then replays the patch
on a fresh copy of the merged commit inside the container: the existing whole suite, the whole suite
with the patch, the same with the fault, and the new test's file after the original bytes are
restored. It writes `verification-receipt.json`, which is built only from the run folders, each
checked against its manifest, and in which the verify run's result is recomputed from its own stage
files. The receipt records the proof contract's rows A–H, each met or not with the stage files that
show it, and is `verified_gap` only when all eight are met; the generation (who wrote the test) and
the adoption ("not delivered") are separate fields. A one-page `summary.html` shows the merged
change, the behavior, what the old tests did, the new test and its result, the patch and the
reviewer's action, then the limits and every stage. The checkout is not changed.

#### After a merge, in GitHub Actions (tested locally)

`opro install-github-action --profile-from <folder>` shows, and with `--yes` writes, two things:
`.github/workflows/orangepro-proof.yml` and `.orangepro/actions/` (the profile: which function, the
approved expected behavior, the fault, the selected tests and the test to replay, with the frozen
fixture manifest and lockfile). The profile gives the fault either as `fault` (`<operator>@<byte offset>`)
or as `fault_edit` (a file holding the fault as its own edit, the one `probe-fault --fault-edit` takes),
never both. The workflow asks for `contents: read` only, uses no secret, keeps no
token after checkout, pins every action to a commit and installs one pinned OrangePro version. It
runs after a push to the base branch, or by hand with a merged commit and its previous base, and
checks out the profile's branch and the commit to prove side by side. Nothing is committed or
pushed; a file changed since OrangePro wrote it is a conflict, never overwritten, and
`--uninstall` removes only what is still as written. The folder's own `.gitignore` keeps all its
files in git even when the repository ignores, say, every `package-lock.json`; a file git would
still ignore is named, with the `git add -f` command that adds it.

`opro actions-run`, the workflow's step, refuses a build other than the one the profile names and
starts no container while a credential is in its environment. A first push or a rewritten history
is reported, not proven; a push that only adds to allowed test files is skipped; a change that does
not change the profile's function, exactly as the profile records it, ends as "not configured for
this change", listing what it changed, and replays nothing. Otherwise it installs the frozen
lockfile inside the container (network on for that step only), then runs `changed-targets`,
`probe-fault`, `test-brief`, `verify-test` with the profile's test and `export-tests` under one total
time limit; running out of time gives "inconclusive", never a result. The container platform
follows the runner (`linux/amd64` on GitHub's runners), with the same image digest; a runner that
does not have the image fetches it by that digest first. It writes
`result.json`, the job summary and the run folders for upload, and exits 0 for every outcome
except an internal error. It opens no pull request.

**A build in the copy, for `prove` and `prove-loop` (TypeScript/JavaScript).** `--setup` runs once in
the checkout, before the isolated copies are made, so a fault applied to a copy's source is never
built. A test that imports built files (`dist/`) then runs the original code and the result reads
"not exercised". `--build '<plain words>'` (or `proof.build` in `.orangepro/config.json`, which
auto-prove also reads) runs the build inside each isolated copy: the original as it is, the faulty
one after the fault, each before its test. Nothing goes through a shell. A build that fails, or runs
past `--build-timeout-ms` (default 300000), makes the proof unrunnable with that reason. When a test
never ran the function and no build was named, `opro prove` prints a hint saying so.

**How `prove` fits the repository it runs in (TypeScript/JavaScript).**

- **A replacement that compiles.** In a TypeScript file the replacement's `return` line is written
  under a `// @ts-ignore` line, so the constant compiles whatever the function's declared return type
  is (nothing, a promise of nothing, a type parameter). What runs is unchanged, and a JavaScript file
  gets no extra line. If a fault still does not compile, the result says "the fault did not compile
  under the repository's type check, so no test ran against it"; that is never a catch.
- **One exact edit in place of a whole-body replacement.** `--fault-edit <file.json>` takes the fault
  as a single edit inside the function, in the format `probe-fault --fault-edit` takes: the function's
  `location` with an `edit` (`start`, `end`, `original_sha256`, `replacement`) and the `original_text`
  at that place. `opro prove --preview --json` prints the function's `location`. The edit is checked
  before anything runs: it must be this function's own position, lie inside its body, change
  something, and leave a file that parses. The ledger records it as `fault-edit:<hash of the edited
  file>`. An exact edit carries no run marker, so a test that passes on it reads "reach unknown".
  CLI only.
- **An edit inside a private member.** A class's private methods (`#name`, `private`, `protected`),
  getters, setters and constructor, and a file's functions that are not exported, are not behaviors
  of their own: they are never counted, ranked or proven by themselves. `--member <name>` (with
  `--fault-edit`, or with `--preview --json` to print the member's `location`) makes one the place of
  the edit, with the public function still given as `--target-symbol`. The proof is recorded for the
  public function only when all three hold: the function reaches the member inside the same file
  (read from the file: a call or a read of `this.#name`, `this.name` or a bare name, followed through
  other functions of the file; nothing in another file is followed); the selected test ran the
  function during the faulty run; and the test failed at its own assertion. The record then names
  the member (`sentinel_source: via:Class.#name`). Otherwise the verdict is returned with
  `credited: false` and the reason, and nothing is written to the ledger.
- **Whether the test reached the edit.** An exact edit now carries a run mark right before the
  statement that holds it (at the top of the edited function when that statement is not directly in
  a block), and one at the top of the target when the edit lies in a member. A fault the test passes
  on reads "ran but missed" when the test reached the edited statement, and "not exercised" when it
  did not, even if it ran the function around it. The marks are not part of the planned edit: its
  hash is the hash of the edit alone. A constructor takes no mark.
- **A return type written with braces** (`function f(x): { a: number } {`) is accepted: a `:` after
  the parameter list starts the return type, and its braces must be balanced before the body.
  Braces in a type parameter are still refused (`brace_in_signature`).
- **Jest's module flag.** When the package's own script starts Jest with
  `--experimental-vm-modules` (as a Node argument or in `NODE_OPTIONS`), the proof starts Jest the
  same way. `--test-env NODE_OPTIONS=--experimental-vm-modules` gives it by hand. No other flag is
  taken from a script.
- **The package's own Jest config.** A `jest.config.ts`, `.mts`, `.cts` or `.mjs` is used as it is.
  `--jest-config <path>` and `--vitest-config <path>` name a config by hand.
- **A workspace root.** When the folder `prove` runs in names no test runner and the test and the
  target sit in one workspace package that does, the proof runs from that package and the result
  names it (`package_root`).
- **Why a run failed.** A failed original run carries the first line of the runner's own error
  (`baseline.failureSummary`), including a compiler's message for a test file that could not be
  loaded; a run that passed carries none. When the original run could not load its packages and
  `--link-node-modules` was not given, the result adds a `hint` to run again with it. The faulty
  run's own failure text is not returned (an assertion message can quote the repository's data);
  its `reason` says whether it failed at an assertion, did not compile, or failed some other way.
  None of this text is written to the ledger.

**The Python proof's replacement value, and what counts as a catch.**

- **A ready-made value where one fits.** The function's body is replaced by a return of `False`, `''`,
  `0`, `None`, `{}` or `[]`, chosen from the declared return type (or from a direct equality in the
  test, for a function with no annotation).
- **A placeholder for every other return type** (a class, a model, a protocol, or no annotation on a
  function that returns a value). The body returns an object defined inside the mutated function: it
  equals nothing but another placeholder, is false and empty, has a fixed hash and text
  (`<value replaced by OrangePro>`), is not awaitable, and answers any ordinary attribute, call or
  index with itself. A test that compares anything about the result with an expected value fails at
  its own `assert`. A test that only checks the result is not `None`, reads it without comparing, or
  compares it only with another call of the same function, survives and is never Proven. Like
  every ready-made value, the placeholder is false in a condition: a test whose only check is that
  the result is truthy (`assert result`) is caught by it, although a wrong value that happened to be
  truthy would pass that test. Ordering, arithmetic and sorting on it raise `TypeError`, which ends
  the run before an assertion and is never a catch. The ledger
  records it as `sentinel_source: placeholder:any_return_type`. Generators are still refused.
- **Two functions with one name in a file** are told apart by the class the symbol names
  (`sym:file.py#Class.method`). Without a class, or if it is still ambiguous, the proof is refused.
- **A catch** is a failure of the selected test at its own assertion: pytest reports an
  `AssertionError`, or the test's own `pytest.raises(...)` block ends without raising
  (`Failed: DID NOT RAISE`), or a different exception than the one the block expects is raised
  inside that block. Any other error, including `pytest.fail`, is not a catch.
- **A different exception inside `pytest.raises`** (proof rule
  `orangepro.targeted_mutation_oracle.v7`). The test says "this raises `X`"; with the fault, the
  code raised `Y` in that same place and the test failed. It counts when the test passed on the
  original code and the failing line of the selected test has one of two exact shapes, read from
  the test file's text:
  - it is in the body of `with pytest.raises(...):` or `with pytest.raises(...) as name:`, where
    that call is the statement's only context manager and the header is one line;
  - it is, alone on its line, `pytest.raises(X, callable, plain arguments...)`, where the callable
    is a plain name or a lambda, and the exception came from inside the callable.

  Everything else is not counted, so a shape that cannot be read for certain is never a catch:
  an exception raised before or after the block, on the header line, or in a fixture; pytest's own
  `Failed`, `Skipped` or `Exit`; an exception whose name says a wait ran out or was cancelled
  (`TimeoutError`, `ReadTimeout`, `CancelledError` and the like); a conditional or second context
  manager; a one-line `with ...: call()`; a bare `raises`, or a file where `pytest` is not the
  imported module; a header spread over several lines; a test whose text down to that line holds a
  triple-quoted string, a backslash continuation or a tab in its indentation; and `unittest`'s
  `assertRaises`. Of a chained exception the last link is the one judged. A time-out raised under
  an unrelated name (`queue.Empty`, a retry library's own error) is still counted: read
  `catch_raised`. The claim is that the test notices this break; it says nothing about a break
  that would still raise `X`.
- **The kind of catch is recorded.** A Python proof result and its ledger record carry `catch_kind`:
  `assertion`, `did_not_raise` or `raised_other_exception`, and for the last one `catch_expected`
  and `catch_raised` when they are plain names. The HTML reports do not group proofs by kind.
  A result records the rule it was judged under (`oracle_version`), and the first run after
  upgrading is a full run.

**A workspace, and a build after a change.** A repository of several packages often has a
`node_modules` in each package and tests that import a sibling's built files.
- Every `node_modules` folder of the checkout (the root's and each package's own) is mounted
  read-only at its own place in every copy. One that is a link to somewhere outside the checkout
  is refused.
- When the fixture names the repository's build (`commands.build`, plain words: a package manager
  by name, such as `pnpm build`, or a command installed in `node_modules/.bin`), it runs inside
  each copy, in the container with the network off, before that copy's first stage and again after
  every change OrangePro makes to the target file there (the fault, the marked copy, verify-test's
  text controls and restore). Only then is the copy writable; what the build writes is thrown away
  with the copy.
- Each build is its own stage (`build_<stage>`), with its time in the stage file and in the
  result's `builds` list. A build that fails gives `blocked (build_failed)`; one that runs past
  its limit (`limits.build_deadline_seconds`, else the stage limit) gives `blocked
  (build_timeout)`. No test stage runs after either.
- The package manager the install stage ran (pnpm, yarn) is kept inside the checkout's
  `node_modules` and offered to every stage by name, with no network, so a build that calls it
  works. Those stages also find the project's own installed tools by name (`node_modules/.bin`, last
  on `PATH`, after the system's), as a test started through the manager would.
- With a build named, "fault line run by the selected tests" always comes from the marked copy,
  which is built like any other: coverage of the source file does not see a test that runs built
  files.
- **Tests the repository itself skips.** A whole-suite claim is judged against the counts the
  fixture records (`baseline.passing` and `baseline.pending`) and says them: "The whole existing
  suite (806 run, 2 skipped, as recorded in the fixture) passed …". A fault run that skips more
  tests than recorded gives no whole-suite claim. Selected test files may still skip none.
  In a selected file, the repository's own skipped tests are allowed when exactly the same ones are
  skipped on the original and on the fault; the sentence then says how many ran and how many are
  skipped. A test that ran on the original and is skipped on the fault gives no claim. The result
  (`skipped_tests`) and the receipt name every skipped test.
- **Plain variables from the fixture.** `environment.variables` gives every stage plain, non-secret
  variables a repository's tests need (a git identity for tests that make commits, say). A name is
  refused when it holds KEY, TOKEN, SECRET, PASSWORD, AUTH or CREDENTIAL anywhere (`API_KEY`,
  `APIKEY`, `ACCESSTOKEN`, `OAUTH`). The only exceptions are exactly `GIT_AUTHOR_NAME`,
  `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL`. Also refused: a variable the stage
  sets itself (`HOME`, `PATH`, `NODE_OPTIONS`, …). Values are one plain line. They are part of the
  fixture's hash, recorded in the run profile, and listed in the receipt.

**Which package manager.** The first word of the fixture's `commands.install` names it, and only a
frozen install is run: `npm ci`, `pnpm install --frozen-lockfile`, or `yarn install --immutable`
(`--frozen-lockfile` for yarn 1), each with plain flags only. A command that could change the
lockfile, or any other manager, is refused by name before anything runs.
- pnpm and yarn run through corepack inside the container at the version the repository's own
  `packageManager` field pins. A repository that pins none needs the fixture to name one
  (`dependencies.package_manager`, like `pnpm@10.33.2`); with neither, the run is refused.
- Corepack's cache and the manager's store and cache are in the container's `/tmp`. The checkout
  gets `node_modules` and nothing else: a lockfile the install changed, or any tracked file it
  changed (a lifecycle script, say), stops the run as `install_failed`.
- An install that leaves no `node_modules` at the package root (yarn's Plug'n'Play layout) is not
  supported and stops the same way.
- The result's `install.manager` records the manager, its version, where the version came from, and
  the command that ran.

**Delivering a draft test PR (opt-in).** `opro install-github-action … --deliver draft-pr` adds a second job,
`deliver`. It is the only job with `contents: write` and `pull-requests: write`, and it checks out nothing and runs
no repository code: it downloads this run's artifact and runs `opro publish-tests --from-actions … --yes`. The
repository must allow the workflow's token to open pull requests (Settings → Actions → General → Workflow
permissions). Without `--deliver`, the workflow is the one above, byte for byte.

`actions-run` also writes `behavior-coverage.html`, `short_behavior-coverage.html`, `tests.csv` and
`report-data.json` into its output folder, beside the run folders they link (`runs/<id>/…`), with the export run's
patch status. After a delivery, `publish-tests --from-actions` re-renders both reports from that saved data, with the
read-back PR as the row's patch status. The deliver job uploads three artifacts: the proof (`orangepro-proof-…`), the
delivery record (`orangepro-delivery-…`) and the report to share (`orangepro-report-…`).

`opro publish-tests (--from-run <export run> | --from-actions <actions-run output>) --repo <owner/name> --base
<branch> [--merged <sha>] [--yes]` is the publisher, and uses no git. It checks:
- the export run's manifest, its receipt (`verified_gap`, rows A–H met), the patch's hash and its shape (one file,
  lines added only);
- the fault run the receipt names, and that run's allowlist;
- that no line of the diagnostic fault is in the patch;
- that the receipt was made by the same build.

A PR is only ever opened in the named repository. Inside a workflow run, `--repo` must be the repository the
run belongs to. GitHub must answer for exactly that repository, read before any write and again right before the PR
is created; a renamed or moved repository, or any other, is `wrong_repository` and nothing is written. The PR's
head is a branch of the same repository, and the read-back must show that repository as both base and head.

Then it checks that `--base` still points at the proven merged commit, or at that commit plus only the files the
installer owns (the workflow and `.orangepro/actions/`), as GitHub's compare API reports them. The code under the PR is
then the code that was proven, and the PR says so. Any other move is `stale_base`: nothing is written, and the next
push proves the new head. With `--yes`, it reads the test file at the merged commit, applies the patch in memory, and
writes one commit through the GitHub REST API on `orangepro/tests/<merged sha, 12>`, on top of the base head. It
never force-pushes, and a branch holding someone else's commit is `diverged`. A rerun whose patched file is
byte-identical reuses the branch and only refreshes the PR's description. It then opens one draft PR, or finds
the existing one, and reads it back: its address, draft flag, base, head and files. It writes `delivery-record.json`
in a run folder of its own. The token comes from `GITHUB_TOKEN` or `GH_TOKEN`, and only goes to api.github.com (or
a loopback address for tests). It is never written or printed. Without `--yes`, it prints the plan and makes no
request at all. It exits 0 for every outcome; `status` decides.

**Patch status in the reports.** When `.orangepro/proof-runs/` holds a finished export run, both reports show the
function's **patch status** next to its evidence:
- Verified test patch (not merged);
- in this checkout;
- stale;
- delivered as a draft PR;
- adopted (merged), only when a merge was read back.

It is not an evidence tier. The row keeps its tier and its verb, and the five tier counts are unchanged, until the
merged test is proven. A run whose folder does not verify is not used, and Run details names it with the reason.

### Dynamic proof language profiles

Dynamic targeted proof ships as per-ecosystem **profiles**, all passing the same trust
gate (baseline green → targeted mutation → the same test fails at an assertion → target
not mocked):

- **TypeScript/JavaScript** — vitest / jest / mocha, monorepo-aware (`tsconfig`
  `extends`/`paths` workspaces).
- **Go** — `go test`, scoped to the target's package.
- **Java** — Maven / JUnit.
- **Python** — pytest.

The static map is broader than the dynamic pass: languages without a proof profile yet
(Kotlin, Rust, ...) still get the full static picture (behaviors, flows, Linked,
Unconfirmed, No linked test, and any ingested runtime coverage). Where a language's
profile cannot run, dynamic proof does not pretend — it reports a precise "not supported
/ workspace config missing" reason and those behaviors stay in their static tiers.

The local ledger is a trusted local artifact, not a cryptographic attestation. A
hosted/product proof path must bind each dynamic certificate to witnessed run artifacts
before accepting it from an untrusted client or edited checkout.

Runtime coverage is reported separately when local coverage-tool artifacts are present. The
local kit ingests Go coverprofiles, JS/TS `lcov.info`, Python coverage.py XML, and Java JaCoCo
XML. These artifacts show executed lines inside symbols; they are not assertion-level proof and
never promote Linked or No linked test rows to Proven.

For the highest-signal report in a repository with its own build/test workflow, bootstrap the
repository first, run its native coverage target, optionally use `opro coverage .` to confirm the
artifact is detected, and then run `opro start .`. The `coverage` command is discovery/generation
only; `analyze` and `start` ingest detected artifacts while rebuilding the graph. Running
`opro analyze .` immediately before `opro start .` is redundant. `opro start . --generate-coverage`
is a convenience for conventional repositories; prefer the repository's native coverage command
when it needs custom build tags, generated assets, services, or test-runner flags.

## Evidence score

A 0–100 summary of the **test evidence** in the graph (not a proof of lift, and not a pass mark: it does not decide whether anything merges or ships), in bands: `thin` (0–39),
`usable` (40–59), `good` (60–74), `strong` (75+). The report always explains *why the
score is not higher* — that is the trust feature. Exact weights and the formula stay
internal; only the per-dimension breakdown, band, and missing-evidence are exposed.

## Evidence pack

`export` writes a JSON pack (validated against `orangepro.local_evidence_pack.v0`) plus a
Markdown summary. The pack includes facts, provenance, evidence strength, generated outputs,
and high-level score metadata. It **excludes** prompts, prompt templates, ranking traces,
hidden weights, traversal traces, and raw source — promotion-ready, not
reverse-engineering-ready. The strict schema validator enforces this boundary.

## Validation

Before each OrangePro release, the local kit is checked against representative real repositories for
broken graph edges, parser downgrades, symbol truncation, and source-leak regressions.
The public contract is simple: graph construction is deterministic and local; generated
tests cite the file paths, symbols, tests, and evidence labels that grounded them.

### Why graph grounding helps

The headline claim is not "a graph beats a weak prompt." The useful comparison is:
same selected model, same target behavior, but one run receives concrete graph evidence
and the other does not. The graph-grounded run can cite real symbols, nearby tests,
imports, and evidence strength, so it is less likely to invent modules and easier for a
developer to verify.

## What's deferred (hosted/premium or later phases)

Hosted upload/promotion, Docker, watch mode, PDF/DOCX, Jira/Confluence/TestRail/OpenAPI
enrichers, repo file writing (safe patch workflow), continuous coverage intelligence, and
third-party graph import. The hosted KG remains the system of record; this kit is the local
adoption surface.

## Add-on interface

The kit works on its own. If the separate package `@orangepro/mcp-pro` is installed next to it, the kit can ask it for proposals at five points: which fault to try (`FaultSelector`), a draft of the expected behavior (`OracleProposer`), which existing test to try for a function (`CheckResolver`), coverage files it produced (`RuntimeLinker`), and an upload of the run's files (`PlatformClient`).

- **An add-on only proposes.** The kit checks every answer the way it checks a person's input, and only the kit's own runs set an evidence tier or a result. A proposed expected behavior is written as "proposed" and nothing runs until a person approves it. Coverage files from an add-on are recorded with their source and are not counted.
- **Nothing is sent anywhere unless you ask.** The upload point is called only when `ORANGEPRO_UPLOAD=1` is set.
- **With no add-on installed, nothing changes**: the same output, the same files, the same exit codes. `opro doctor` prints `pro add-on: not installed`.
- **An add-on that cannot be used is skipped** with one line that says why. A missing or broken add-on never stops a command.
- **An add-on inside the repository being scanned is never loaded.**
- **`ORANGEPRO_PRO=off`** turns an installed add-on off.
- When an add-on's answer was used, the run profile, the receipt and the reports name it with its version.

The types are in `dist/local/pluginApi.d.ts` (`PLUGIN_API_VERSION` 1.1.0). An add-on built for another major version is not used; one built for 1.0 works unchanged.

### A fault given as its own edit

Besides the two named operators, `probe-fault` takes a fault as one edit: `--fault-edit <file.json>` with `{ "location": { … }, "original_text": "..." }`. `location` is the target's place in the one exact-position format (`orangepro.location.v1`: the file, its sha256, the route, the name, the statement, function and body byte spans, the function's sha256), with its `edit` (`start`, `end`, `original_sha256`, `replacement`); every value comes from the target record. A person can pass it, and an add-on can propose the same object (`edit`) in place of an operator. The kit checks it before anything runs:

- the location is the target's own, as the kit reads it from the file;

- the text at that place is the original text named, and the place lies strictly inside the target function's body;
- the result is a different program, not only different comments or spacing;
- outside the smallest statement or expression that holds the whole edit, the file parses exactly as before;
- a text control can be written for it, so a new test for it can be verified later.

The fault record holds the whole edit. `verify-test` and `export-tests` plan it again from that record alone, with no add-on installed.

### Several proposed faults

An add-on may propose a list of faults, best first, each with its own expected behavior and witness. `probe-fault --max-candidates <n>` (1 to 20) tries them in that order, each as an ordinary run with every check, and stops at the first one that ran and that the tests missed. Without the flag only the first is used.

- **Refused candidates and test runs are counted apart**, and both count toward the cap. The run profile and the receipt record the offered count, the cap, each earlier candidate's outcome, and the runs to the first hit.
- **The scope is always named:** "missed by the selected tests", or "missed by the whole suite" with `--full-suite`. Only a whole-suite result says the suite missed a fault.
- **Approvals.** An expected behavior that comes with a candidate is used only with `--accept-supplied-approvals`, and only when it says who approved it, when and where. The run profile and the receipt then record that approval with the sha256 of the expected behavior and of the witness as accepted; a later change to either stops `test-brief`, `verify-test` and `export-tests`. Without the flag nothing runs: the draft is written as "proposed" for a person to approve. With `--oracle`, the person's own expected behavior is used for every candidate.
- **Outcomes** use four words that are never merged: caught, ran but missed, not exercised, reach unknown. Only "ran but missed" is a fault the tests miss.

### A fault against the whole suite alone

`probe-fault --full-suite` may be run with no `--tests`, so a function no test file is linked to can still be faulted. The whole suite is run once on each copy; it must be the suite the fixture recorded; the result's scope is the whole suite. To add a test for such a fault, name the existing test file it goes into: `test-brief --from-run <run> --add-to <test file>`. Without `--full-suite`, `--tests` is required as before.

### Where an expected behavior came from

- **"Matches current behavior."** An expected behavior can say its expected result is what the code does today with a basis entry of kind `current_behavior` (`ref`: the commit and the input observed; `note`: what was observed). The export summary then says so.
- **Drafted by an add-on.** When the kit writes a draft that an add-on proposed, it adds `drafted_by` (the add-on's name and version, and the sha256 of the draft's content). A person approves it as before. The run profile and the receipt then record `oracle_draft` beside the approval: who drafted it, the draft's hash, and whether the content that ran is still the content that was drafted. A hand-written file has no such field, and nothing changes for it. A person who deletes the field removes the link: the kit cannot tell a hand-written file from a draft with its origin removed.
