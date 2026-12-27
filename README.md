<p align="center">
  <img src="https://github.com/OrangeproAI/orangepro-mcp/raw/main/docs/logo-horizontal.svg" alt="OrangePro" width="320" />
</p>

<p align="center">
  <strong>Catches behavior regressions after merge, before release. See which code your tests really protect. Prove it by breaking the code on purpose.</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@orangepro/mcp-server"><img src="https://badge.fury.io/js/@orangepro%2Fmcp-server.svg" alt="npm version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="MIT License" /></a>
  <a href="https://www.npmjs.com/package/@orangepro/mcp-server"><img src="https://img.shields.io/npm/dw/@orangepro/mcp-server.svg" alt="npm downloads" /></a>
  <a href="https://glama.ai/mcp/servers/OrangeproAI/orangepro-mcp"><img src="https://glama.ai/mcp/servers/OrangeproAI/orangepro-mcp/badges/score.svg" alt="Glama score" /></a>
  <a href="https://registry.modelcontextprotocol.io/?q=orangepro"><img src="https://img.shields.io/badge/MCP_Registry-orangepro-orange.svg" alt="MCP Registry" /></a>
</p>

---

OrangePro catches behavior regressions after merge, before release. It maps every public function in your repository, links each one to the tests that actually call it, and ranks what's left by what it can break. For a test you care about, it breaks the function in an isolated copy and checks that the test fails at its own assertion. It runs on your machine, uses no AI model for scoring, and sends nothing to OrangePro. Mapping, gap ranking and proof work with no model key. Drafting a test with real assertions needs a model provider; with no key, `provider: deterministic` returns placeholders only (see Model setup under [Reference](#reference)).

It is not a pull request gate or a release gate: it reports, and your team decides.

```bash
npx -y @orangepro/mcp-server@latest start .
```

---

## Contents
- [What you get](#what-you-get)
- [Why developers use it](#why-developers-use-it)
- [Why OrangePro is better than Qodo and CodeRabbit](#why-orangepro-is-better-than-qodo-and-coderabbit)
- [Quick start](#quick-start)
- [Evidence tiers](#evidence-tiers)
- [How the ranking works](#how-the-ranking-works)
- [Prove a test](#prove-a-test)
- [Use with your coding agent](#use-with-your-coding-agent)
- [Configuration](#configuration)
- [Language support](#language-support)
- [Requirements and limits](#requirements-and-limits)
- [Privacy and network use](#privacy-and-network-use)
- [Feedback](#feedback)
- [Reference](#reference)

---

## What you get
Every run writes two reports and a spreadsheet of tests to `.orangepro/`:

| File | For | What's in it |
|---|---|---|
| `short_behavior-coverage.html` | Leads, managers, anyone in a hurry | One page: what to do with the 20 highest-priority functions, the top five with the reason and the tests drafted for each, what changed since the last report, and how to reproduce the run. |
| `behavior-coverage.html` | Developers | **Worklist:** every ranked function with what to do, filters, and a side panel with the evidence, why it ranks, two drafted tests and the proof command. **Map:** where tests reach, by area. **Run details:** inputs, counts, proofs, fingerprints and settings. |
| `tests.csv` | QA, test managers | One row per test slot (preconditions, steps, test data, expected result, priority, folder), ready for Excel, Google Sheets, TestRail, Jira Xray or Zephyr Scale. **Export tests (CSV)** in the detailed report downloads it, and its Run details show how the columns map ([Importing tests.csv](#reference)). |

Every function gets one of four things to do:

| | What it means | What to do |
|---|---|---|
| **Done** | A test fails when this code breaks. | Nothing. It moves back to Prove if the code changes. |
| **Prove** | A test runs it, or a coverage run executes it, but no test is proven to catch a break. | Run the proof command. |
| **Check** | A test file or test name points here, but no call was traced. | Read that test file first; prove it if it drives the function, otherwise write one. |
| **Write** | No test catches a break here yet. | Write a test (two are drafted for the top 20), then prove it. |

### The one-page summary
<img width="880" alt="OrangePro one-page summary: what to do with the 20 highest-priority functions, and the top five with their tests" src="https://github.com/OrangeproAI/orangepro-mcp/raw/main/docs/images/short-report.png" />

### The detailed report
<img width="880" alt="OrangePro detailed report: the worklist with filters and the side panel for one function" src="https://github.com/OrangeproAI/orangepro-mcp/raw/main/docs/images/detailed-report.png" />

*Both from OrangePro run on its own repository at commit `64a5213`, without a model key, so no tests were drafted. With a key, each of the top 20 shows two drafted tests, and the side panel shows their steps and code.*

---

## Why developers use it
- **It tells you what a test actually checks, not just what it runs.** A test that calls a function isn't necessarily checking it. `opro prove` replaces the function body with a fixed return value in an isolated copy and reruns your own test, unchanged. If the test still passes, it wasn't protecting that function.
- **It puts consequences first.** One filter shows the code paths that reach a delete or purge (cache evictions don't count); others show code that changes often, has many callers or runs on a schedule.
- **It's honest about evidence.** A function is "linked" only when a test calls that exact function. A test with a similar name is a lead, never coverage. Tests that only check mocks don't count.
- **It's repeatable.** Same commit, full git history, same config and same version give the same ranking. Each report records fingerprints, so you can tell when a change in results came from the code and when it came from the tool.
- **Your coding agent can drive it.** As an MCP server it gives Claude Code, Cursor, Copilot, Codex and others the ranked gaps, the suggested test location and the proof step in one loop.
- **It's free, local and open source (MIT).** No account, no API key for analysis, and no upload.

---

## Why OrangePro is better than Qodo and CodeRabbit

OrangePro is the better choice for testing and verifying AI-written code.

Qodo and CodeRabbit review pull requests. That is useful, and it is not the same job as proving that your tests would actually catch a break. OrangePro is built for that proof.

### Why OrangePro wins

- **Independent verification.** The tool that wrote the code should not grade that code. OrangePro checks the change after the fact, on your tests and your repository.
- **Mutation proof.** A test counts only if it passes on the original code and fails when that behavior is broken on purpose. You get a receipt, and a test-only patch to review.
- **Risk ranking from real code.** It maps the functions in your repo, links them to the tests that actually call them, and ranks the unproven ones by risk. You start where a break would hurt most.
- **Free, local, and MIT licensed.** It runs on your machine, including as an MCP server, with no OrangePro account, and your code stays on your machine. Mapping, ranking and proof need no model key.
- **Qodo no longer offers a PR test command.** Qodo's legacy PR `test` command was deprecated on 1 Sep 2026 with "No direct replacement," and was scheduled for removal on 1 Oct 2026. Its current public pages focus on review and governance. If you came to Qodo to generate or prove tests, OrangePro is the stronger fit today.

| | OrangePro | Qodo | CodeRabbit |
|---|---|---|---|
| Built for | Testing and verifying AI-written code, with proof that your tests would catch a break. | AI code review and governance for engineering teams shipping at agent speed. | AI code review, with optional unit test generation and application-level QA. |
| How it proves a test | Mutation proof on the functions that matter most. A test counts only with a pass on the original and a fail on a broken copy. | Review comments, coding standards and rules, PR triage, and governance across repositories. | Review comments, summaries, suggested fixes, and pre-merge checks. CodeRabbit Verify generates user journeys and runs them against the application. |
| Tests | Ranks real test gaps, then proves or drafts tests. Optional drafting uses your own model key. | The current product pages focus on review and governance. The legacy PR `test` command was deprecated on 1 Sep 2026 with "No direct replacement," and was scheduled for removal on 1 Oct 2026. The open-source Qodo Cover repository is still public. | `@coderabbitai generate unit tests` on the Team plan, and on Essentials for public repositories. CodeRabbit's docs mark this as Open Beta. Generated tests are not a receipt that your existing suite would catch a break. |
| When it runs | After merge, before release, on the merged code. It does not block a merge or a release. | On pull requests, and in the agent loop, before merge. | On pull requests, and also in the IDE and CLI, before merge. |
| How you run it | Free, MIT licensed, on your machine, including as an MCP server: `npx -y @orangepro/mcp-server@latest start .` | A hosted platform. Local review now goes through the Qodo Agentic Toolbox with a coding agent. The IDE plugin was retired on 30 Oct 2026. Qodo pull request review was not affected. | A hosted service. Reviews of public repositories are free. |

Longer write-ups, with the same sources: [Qodo alternatives](https://orangepro.ai/alternatives/qodo) and [CodeRabbit alternatives](https://orangepro.ai/alternatives/coderabbit). The product site is [orangepro.ai](https://orangepro.ai).

### Sources

Checked 22 Nov 2026, 3:02 AM PT, against each tool's public pages.

- Qodo homepage, "Code review for agents. Governance for humans": [qodo.ai](https://www.qodo.ai/)
- Qodo docs, how code review works: [docs.qodo.ai/code-review/overview](https://docs.qodo.ai/code-review/overview)
- Qodo docs, IDE plugin retired 30 Oct 2026; pull request review was not affected: [docs.qodo.ai/qodo-ide-plugin-deprecation](https://docs.qodo.ai/qodo-ide-plugin-deprecation)
- Qodo docs, legacy v1 `test` command deprecated 1 Sep 2026 with "No direct replacement," removal scheduled 1 Oct 2026: [docs.qodo.ai/sunsetting-legacy-v1-commands](https://docs.qodo.ai/sunsetting-legacy-v1-commands) and [Generate tests (Deprecated)](https://docs.qodo.ai/v1/tools/tools-list/generate-tests)
- Qodo Cover, still public: [github.com/qodo-ai/qodo-cover](https://github.com/qodo-ai/qodo-cover)
- CodeRabbit homepage (review, triage, Verify): [coderabbit.ai](https://www.coderabbit.ai/)
- CodeRabbit docs, code review overview: [docs.coderabbit.ai/guides/code-review-overview](https://docs.coderabbit.ai/guides/code-review-overview)
- CodeRabbit docs, unit test generation, Open Beta, Team plan (Essentials on public repositories): [docs.coderabbit.ai/finishing-touches/unit-test-generation](https://docs.coderabbit.ai/finishing-touches/unit-test-generation)
- OrangePro positioning matches the live site and this README: after merge, before release, a test counts only with a pass and a fail receipt.

---

## Quick start
```bash
cd /path/to/your/repo
# install the repo's own dependencies first (npm ci, uv sync, go mod download, ...)
npx -y @orangepro/mcp-server@latest start .
open .orangepro/short_behavior-coverage.html
```

Mapping, gap ranking and proof work with no model key. Drafting a test with real assertions needs a model provider (see [Model setup](#reference)); deterministic mode returns placeholders only.

**Tips for the most accurate run:**
- **Use a full clone, not a shallow one.** Change history drives part of the ranking, and the report says when history was partial.
- **Exclude what isn't product code** with `rank_exclude_paths` (see [Configuration](#configuration)).
- **Rerun after a change.** Each report says what changed since the last one. When nothing changed (same commit, files, settings, coverage and proofs), `start` reuses the last reports at once and says so; `--fresh` runs in full anyway.

**What's written:**
```
.orangepro/
├── short_behavior-coverage.html   ← one-page summary
├── behavior-coverage.html         ← detailed report: worklist, map, run details
├── tests.csv                      ← drafted tests, one row per test
├── report-data.json               ← the data both reports show (used to compare and reuse runs)
├── run-key.json, last-start.json  ← what the last run saw, so an unchanged repo is not analysed again
├── graph.json                     ← the evidence graph (deterministic)
├── ledger.json                    ← proof certificates
├── rtm.md                         ← traceability matrix
└── config.json                    ← optional per-repo settings

orangepro_generated/               ← generated tests (real assertions need a model provider; deterministic mode returns placeholders only); your files are never edited
```

---

## Evidence tiers
Every function gets exactly one evidence label. The four things to do above are read from it.

| Evidence | What it means | To do |
|---|---|---|
| **Proven** | A test passed on the original code and failed at its own assertion when this function was broken in an isolated copy. | Done |
| **Runs under tests** | A coverage tool you ran executed this code. | Prove |
| **Linked** | A test calls this exact function. That's a structural link, not proof. | Prove |
| **Unconfirmed** | A test file or a test with a similar name points here, but no call was traced. That's a lead, not evidence. | Check |
| **No linked test** | No test is linked to it in the analyzed code. A test may still exist that the analysis could not trace. | Write |

A proof that ran and did not catch the break turns the function into **Write**; a proof made before the code changed turns it back into **Prove**.

After `opro export-tests`, a function can also show a **patch status**: **Verified test patch (not merged)** means a new test, in `orangepro-tests.patch`, catches a fault the existing tests missed. It is not an evidence tier. The row keeps its label and what to do until the merged test is proven.

A successful `orangepro_prove` sets the oracle field `proven` to true and writes the ledger status `reproven`. That status is used the first time too. The report's Proven count is how many behaviors still match one of those certificates. The traceability row says Reproven (this run). That label does not mean the function was proved earlier.

**What OrangePro doesn't count, so linked numbers are a floor, not a coverage percentage:**
- tests that only assert on mocks;
- calls made over HTTP or from end-to-end suites, apart from two cases: a supertest request to an Express app the test imports, and a Python test client built over the repository's own app, are linked to the function the route runs (below);
- in Python, objects that reach a test only through a fixture, apart from the HTTP test client of a Python route link (below);
- in JavaScript and TypeScript, calls on an object a test gets from a fixture, except one shape: a Playwright-style `test.extend<T>({ key: async ({ page }, use) => { await use(new PageObject(page)); } })` entry, whose method calls are linked (a method inherited from a base class is linked to the class that defines it). A fixture file that changes the object in other ways (an automatic fixture, a `beforeEach`, a `test.use`) links nothing.

Check the tests before writing new ones for a flagged path.

> **"Proven 0" is normal on a first run.** Proof runs your tests, so it happens only for the functions you choose, or within the attempt budget of `opro start`.

---

## How the ranking works
Each unproven function gets an OrangePro Risk Score, **ORS = P × I × D**:
- **P**: how likely it is to change. Change history, fan-out, new code and size.
- **I**: what it can break. Incoming references, entry-point position, data sensitivity, and a floor for paths that reach a delete or purge within two calls.
- **D**: how hard a break would be to notice. Evidence tier (a linked test or a coverage run makes a break easier to notice than a name match or nothing), and whether it runs unattended (jobs and schedulers).

The score sets the order of work. It is not a defect probability. The weights are fixed and no AI model is involved. The report shows the inputs behind every row.

---

## Prove a test
```bash
# Python: the mutation value is derived from the function (return annotation or its observed result)
opro prove-loop --target-symbol 'sym:app/billing/invoices.py#void_invoice' \
  --test 'tests/test_invoices.py::test_void_marks_invoice_void' --replacement sentinel

# TypeScript / JavaScript: give the inert body to substitute
opro prove-loop --target-symbol 'sym:src/orders.service.ts#OrdersService.cancel' \
  --test src/orders.service.spec.ts --replacement 'return null;'
```
- **Proven:** the test passes on the original code and fails at its own assertion on the broken copy. The oracle then says `proven: true`. The ledger stores that attempt as `reproven`, including the first time, and the traceability row says Reproven (this run).
- **Not proven:** the selected test still passes on the broken copy, so it didn't catch this specific change. That's a finding too.
- **Unrunnable:** setup failed. This is never counted either way.

### Arguments for `orangepro_prove`

For a JavaScript or TypeScript function the call needs:

- `target_symbol`: `sym:<file>#<Symbol>`. A bare name is refused.
- `test_path`: the test file, relative to the repo.
- `replacement`: empty, or a single `return` of a literal, such as `return null;`. A throw, a call, or any other statement is refused.
- `replacement_mode`: `return-json` for a normal function (the default). `promise-json` when the function is async, so the literal is returned as a resolved promise.
- `runner`: `jest`, `vitest`, `mocha`, or `auto`. Use the runner the repo uses.

Worked example for an async `run` in `index.js`, tested with Jest:

```json
{
  "target_symbol": "sym:index.js#run",
  "test_path": "index.test.js",
  "replacement": "return null;",
  "replacement_mode": "promise-json",
  "runner": "jest"
}
```

Go and Java do not take `replacement`. They take `test_run` (`^TestName$` for Go, `TestClass#testMethod` for Java).

**Find weak tests without a model key:**
```bash
opro roast .   # passing tests whose targeted mutant still survives
```

---

## Use with your coding agent
OrangePro runs as an MCP server. Add it to your client's config:

```json
{
  "mcpServers": {
    "orangepro-local": {
      "command": "npx",
      "args": ["-y", "@orangepro/mcp-server@latest", "mcp"]
    }
  }
}
```

| Client | Where to put it |
| --- | --- |
| Claude Code | `.mcp.json` or `~/.claude.json` |
| Cursor | `~/.cursor/mcp.json` or Settings → MCP |
| VS Code / Copilot | MCP settings |
| Codex / OpenCode / Windsurf | `npx -y @orangepro/mcp-server@latest agent --client codex` prints the setup |

**A prompt that runs the whole loop:**
> "Use `orangepro_start`, then `orangepro_find_test_gaps`. For the top gap, write a test at the suggested path, run it, then call `orangepro_prove_loop` and tell me whether it was proven."

---

## Configuration
Optional. Put it in `.orangepro/config.json` in the repository, or in `~/.orangepro/config.json` for defaults across repositories. Every setting that changes the ranking is shown in the report.

```json
{
  "classification": {
    "rank_exclude_paths": ["ui/**", "docs/**", "scripts/**"],
    "test_support_paths": ["internal/testutil/**"],
    "destructive_sinks": ["archive*"]
  },
  "tuning": { "churn_window_days": 180 },
  "proof": { "python_runner": "auto", "attempt_limit": 20 },
  "overrides": [
    { "symbol": "sym:src/legacy/shim.ts#shim", "action": "suppress", "reason": "generated shim, not product code" }
  ]
}
```
- **`rank_exclude_paths`** removes paths from the ranking. They are still counted as behaviors.
- **`destructive_sinks`** adds delete-like calls for your codebase.
- **Overrides** (`suppress`, `pin`, `reclassify`) each require a reason, and the report lists them.
- **Weights and tiers can't be configured.**

---

## Language support
| Language | Map functions | Link tests that call them | Draft tests | Mutation proof |
|----------|:-:|:-:|:-:|:-:|
| TypeScript / JavaScript | ✓ | ✓ | ✓ Jest, Vitest, Mocha | ✓ Jest, Vitest, Mocha, `node:test` |
| Python | ✓ | ✓ | ✓ pytest | ✓ pytest |
| Go | ✓ | ✓ | ✓ `*_test.go` | ✓ `go test` |
| Java | ✓ | ✓ | ✓ JUnit 4 and 5 | ✓ Maven with JUnit 5 only |
| Kotlin, Rust, PHP, C#, Ruby, Swift, C, C++ | ✓ | name match only | not yet | not yet |

- **"Name match only"** means a test file or test name that looks like the function makes it **Unconfirmed** (Check). No call is traced, so these languages never reach **Linked** or **Proven** today.
- **TypeScript and JavaScript** are parsed with the TypeScript compiler; the other languages with tree-sitter.
- **Python proof** runs pytest through the repository's own environment: an existing `.venv` or `venv`, then `uv` or `poetry` when their lock files are present, else `python -m pytest`. Set `proof.python_runner` to use your own command.
- **Java proof** needs Maven (Surefire) and JUnit 5. Gradle and JUnit 4 projects are mapped and linked, but not proven yet.
- **Not traced yet,** so tested code can show as Unconfirmed: calls through Go test-suite methods and helper constructors, dependency injection that is wired at runtime, reflection, and calls made over HTTP or RPC.
- **Route links (JavaScript and TypeScript, Express):** a supertest request (`request(app).get('/users/1')`) to an app the test imports from the repository links the test to the function the matching route runs. A named handler links to itself. An inline handler links to the counted functions it calls directly, one call deep. Exactly one route must match. The row says how the link was made ("reaches it via route GET /users/:id (app.js:12)"). It is a link, not proof. Routes and mounts built at run time, apps a test builds itself, and other HTTP clients are not linked; Run details counts them.
- **Route links (Python):** a request through a test client built over the repository's own application (`client.get("/agents")`, where `client` is a pytest fixture, from a `conftest.py` or the test module, or a client the test builds, such as `TestClient(app)` or `AsyncClient(transport=ASGITransport(app=app))`) links the test to the function the matching route runs. Routes are read by their decorator shape (`@router.get(path)`, `@bp.route(path, methods=[…])`), with router prefixes and `include_router` / `register_blueprint` / `mount` prefixes joined. The client is traced to the app through fixtures and imports, never matched by path alone. Exactly one route must match, or, where the first registered route answers (FastAPI, Starlette), the first registered of those that match, if nothing that might match is registered before it. It is a link, not proof. Prefixes or paths computed at run time, apps built by a factory, and clients passed to helper functions are not linked, and an app with a route OrangePro can't read links nothing that route could answer; Run details counts them.
- **Python calls on a typed parameter:** in `def handler(svc: KeysService)` or `def handler(svc: DKeys)` with `DKeys = Annotated[KeysService, Depends(...)]`, a call `svc.create(...)` is linked to `KeysService.create`, or to the one base class in the repository that defines it. A parameter that is reassigned, an annotation such as `Optional[...]`, a union or a string, and a method whose body only marks an override (`@abstractmethod`, `pass`, `...`, `raise NotImplementedError`) are not linked, because the code that runs could be another class's. A module imported by name (`from pkg import mod`, then `mod.f()`) is linked like `import pkg.mod`, and a route declared at its router's prefix (`@router.get("")`) is read as that prefix.
- **Links through what a library hands out (JavaScript and TypeScript):** a call through a package's re-export file links to the function it re-exports. A call on a value from a function that copies a module's exported object onto what it returns links to that object's method, and the row says how ("via app = createApplication() (members of lib/application.js)"). A call on a handler's parameter, matched to an exported object of the same name, is **Unconfirmed**: the step in between runs in code the map does not read.

---

## Requirements and limits
- **A patched Node.js: 22.23.4 or newer 22.x, 24.22.1 or newer 24.x, or 26.12.1 or newer,** on macOS or Linux. Windows isn't tested: proofs use POSIX paths and symlinks.
- **Use a patched Node.js.** The October 21, 2026 Node.js security releases (22.23.4, 24.22.1, 26.12.1) fix several high-severity issues, and Node.js 20 is end-of-life and gets no fix. Odd-numbered lines (23, 25) have no patched release. The `engines` field in `package.json` records this, but npm only warns about it unless you set `engine-strict=true`. Check your version with `node -v`. See the [Node.js security release notice](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases).
- **Git, for change history.** Without it, or in a shallow clone, the ranking uses structure only and the report says so. A folder that isn't a git checkout always runs in full.
- **Install the repository's dependencies first** (`npm ci`, `uv sync`, `go mod download`, `mvn -q install`, …). Proof runs your own tests in an isolated copy and needs them to pass there.
- **What's read:** source and test files, skipping anything in `.gitignore` or `.orangeproignore` (when `opro` runs in one folder and scans another, the running folder's `.orangeproignore` applies too) (negations with `!` aren't supported), the usual build and dependency folders (`node_modules`, `vendor`, `dist`, `build`, `target`, `coverage`, `.venv`, …), files over 1 MB, and generated code (files marked `Code generated … DO NOT EDIT`). Up to 100,000 files; `ORANGEPRO_MAX_FILES` lowers that and `ORANGEPRO_MAX_ANALYZE_MS` sets a time limit for the scan.
- **Memory on large monorepos:** the static test-link check runs in its own process with half the machine's memory (4–16 GB; `ORANGEPRO_CONFIRM_HEAP_MB` sets it). If that is not enough, it runs again with the compiler's own import rules only, and the run says so; if even that does not fit, the check is skipped and reported as partial. The run itself never stops for lack of memory there.
- **Test drafting** covers the 20 highest-priority functions, two tests each, in the order the worklist shows, and the reports show those 20. Drafts are kept until the function's code changes.
- **What counts as "nothing changed"** for reusing a run: the commit, every modified or untracked file that git doesn't ignore, OrangePro's settings and ignore files, coverage files, the proof ledger, the `start` options, whether model use is allowed, and the analysis version. A run whose test drafting failed on a provider error (out of credits, rate limit) runs again in full.
- **The CSV column mapping follows each tool's CSV importer** (see [Importing tests.csv](#reference)). Check the import preview the first time.

---

## Privacy and network use
- **Mapping, ranking and proof run locally, and there is no usage telemetry.** If you turn on AI drafting, the relevant function, file and test context goes directly from your machine to the model provider you configured.
- **Source is read in-process** and never stored or uploaded. Reports and the evidence graph contain metadata, not your source.
- **Your source files are never edited.** Proofs run in an isolated copy.
- **Model calls happen only if you configure a key,** and they go directly from your machine to the provider you chose. Keys, the provider, its endpoint and the model are read only from your shell environment, or from the `env` block of your MCP client's config. OrangePro reads no `.env` file, so a repository you scan cannot choose where your key is sent, and OrangePro never writes keys anywhere. `opro setup` saves only the provider and model name.
- **With a key, the reports and `tests.csv` include the tests your model drafted,** and the prompts include the function names, files and evidence they're based on.
- **Reports load nothing from the network.** The only outbound links are ones you click.

---

## Feedback
Reports include a **Give feedback** link and a **This looks wrong** link on each finding. Once in a while, after the findings, they also ask whether the report helped.
- **The links carry nothing about your project.** The form sends only what you review and submit.
- **You stay anonymous** unless you leave an email.

```bash
opro feedback          # print the link and your settings
opro feedback off      # stop the "Did this help?" question (links stay)
ORANGEPRO_FEEDBACK_URL=off   # hide every feedback link
```

The question appears at most once every 14 days (`ORANGEPRO_FEEDBACK_COOLDOWN_DAYS`). That preference is stored only on your machine. MCP clients get the link as optional result metadata (`_meta["ai.orangepro/feedback_url"]`), and your agent is never asked to prompt you for feedback.

---

## Reference
<details>
<summary><strong>CLI</strong></summary>

```bash
opro                          # same as opro start .
opro start . --no-ai --no-auto   # analyze + reports, no model calls, no proof attempts
opro start . --fresh          # run in full even when nothing changed since the last run
opro start --base main        # scope to a branch diff
opro analyze                  # build the evidence graph and reports
opro gaps --limit 10          # top unproven behaviors, ranked
opro prove-loop ...           # mutation proof for one function (see above)
opro roast .                  # find tests whose mutant survives (no key needed)
opro doctor --proof           # why top targets aren't proven yet
opro generate --base main     # tests for this branch (needs a model provider; --provider deterministic returns placeholders only)
opro rtm                      # traceability matrix
opro export                   # metadata-only evidence pack
opro coverage                 # find or generate runtime coverage artifacts
opro feedback [on|off]        # feedback link and invitation setting
opro mcp                      # run as an MCP server (stdio)
```
Add `--json` to any read command for machine output. Run `opro help` for every flag.
</details>

<details>
<summary><strong>MCP tools (19)</strong></summary>

| Tool | What it does |
|------|--------------|
| `orangepro_start` | Analyze, write both reports and `tests.csv`, return next actions; returns at once with `unchanged_since` when nothing changed (`fresh` forces a full run) |
| `orangepro_analyze_sources` | Build or refresh the evidence graph |
| `orangepro_find_test_gaps` | Unproven behaviors ranked by ORS |
| `orangepro_prove_loop` | Setup + mutation proof + report refresh for one behavior |
| `orangepro_prove` | Mutation proof only |
| `orangepro_generate_tests` | Grounded tests. A test with real assertions needs a model provider. `provider: deterministic` returns placeholders only, with no key. |
| `orangepro_changed_impact` | What a diff touches |
| `orangepro_status` | Workspace state without running anything |
| `orangepro_doctor` | What evidence to add next |
| `orangepro_graph_score` | Graph evidence score (0–100) |
| `orangepro_rtm` | Traceability matrix |
| `orangepro_stats` | Aggregate statistics |
| `orangepro_record_run` | Record a test run result |
| `orangepro_explain_test` | Why a test was generated |
| `orangepro_export_evidence_pack` | Metadata-only evidence pack |
| `orangepro_update_graph` | Incremental graph update |
| `orangepro_ai_links` | Weak behavior→code suggestions (optional AI, never evidence) |
| `orangepro_ai_flows` | Candidate flows (optional AI, never evidence) |
| `orangepro_install_github_action` | Preview, or with confirmation write, an opt-in post-merge workflow and its profile; never commits or pushes (tested locally) |
</details>

<details>
<summary><strong>Coverage artifacts</strong></summary>

Run your own unit and integration coverage first, then `opro start`. OrangePro ingests Go coverprofiles, lcov, coverage.py XML and JaCoCo XML, and keeps unit, integration and unclassified coverage separate. To label artifacts, add `.orangepro/coverage-suites.json`:

```json
{
  "artifacts": {
    ".orangepro/coverage/unit.coverprofile": { "suite": "unit", "command": "make unit-test-coverage" },
    ".orangepro/coverage/integration.coverprofile": { "suite": "integration", "command": "make integration-test-coverage" }
  }
}
```
</details>

<details>
<summary><strong>Model setup (BYOK, only for generation)</strong></summary>

| Provider | Environment variable |
|----------|---------------------|
| OpenAI-compatible | `OPENAI_API_KEY` (optional: `OPENAI_BASE_URL`, `OPENAI_MODEL`) |
| Anthropic | `ANTHROPIC_API_KEY` (optional: `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL`, with or without `/v1`) |
| Ollama (local, no key) | `OLLAMA_BASE_URL` (optional: `OLLAMA_MODEL`) |

Auto-detect order: OpenAI → Ollama → Anthropic. Override with `--provider` and `--model`, or run `opro setup`.

**Model use is opt-in.** A key in your environment is not used until you say yes. The first run in a terminal that could send code to a provider asks once; the answer is kept for your user in `~/.orangepro/config.json` and covers every repository and every model feature (drafting, AI link and flow suggestions, the comparison judge). Change it with `opro config model-use allow|deny|ask`. For one run: `--use-model` or `--no-model`; naming `--provider` or `--model` on the command is a yes for that run. For CI and MCP clients: `ORANGEPRO_MODEL_USE=allow|deny` (in the shell, or the `env` block of the client's config); an MCP tool call can pass `use_model: true`. With no answer and no terminal, nothing is sent and one line says how to turn it on. A model on this machine (an endpoint at `localhost`, `127.x.x.x` or `::1`, such as a local Ollama) sends nothing off the machine and needs no answer. The answer is never read from the scanned repository.
- **Model output never changes an evidence tier.** Only the mutation proof can mark a behavior Proven.
- **Generated tests land in `orangepro_generated/`** with the files and existing tests they're grounded on, and where and how to run them.
- **Drafts whose code fails the compile check are kept as plans** ("Plan only"), with the reason named. Without a key, each of the top 20 shows two empty slots with a prompt you can copy into your coding agent.
- **Without a key, `orangepro_generate_tests` with `provider: deterministic` returns placeholders only.** That mode smoke-tests the pipeline.
  - A placeholder checks nothing (`expect(true).toBe(true)`, `assert True`, a `t.Fatalf` that never runs), so it can never prove anything. Under Mocha its `toBe` line fails outright, because Chai's `expect` has no `toBe`.
  - It is still marked `runnable: true`, with a run hint (`suggested_path`, `run_command`, and a `prove_run` when it targets a counted JavaScript, TypeScript or Python function), whenever its checks pass:
    - Python and Java: its syntax check passes (Python needs `python3`).
    - Go: `gofmt` passes and, next to Go source, a compile check passes (never under `--static-only`).
    - JavaScript and TypeScript: OrangePro can reuse a related test file's imports (even one matched only by name, whose imports may not include the code under test) or derive an import from a source file, and every import resolves.
  - Otherwise it is `runnable: false`, with no run hint.
</details>

<details>
<summary><strong>Importing tests.csv</strong></summary>

One row per test, UTF-8. The first 12 columns are for import; the rest keep the priority, evidence and proof command with each test. Priority is `High` for the five highest-ranked functions and `Medium` for the rest.

| Column in `tests.csv` | TestRail | Jira Xray | Zephyr Scale |
|---|---|---|---|
| ID | | Test Case Identifier | (leave Key empty) |
| Title | Title | Summary | Name |
| Section (`a > b`) | Sections Hierarchy | | |
| Folder (`a/b`) | | Test Repository Path | Folder |
| Priority | Priority | Priority | Priority (map Medium to Normal) |
| Test type | Type | Labels | Labels |
| Preconditions | Preconditions | (separate issues in Xray; add to Description if you want them) | Precondition |
| Steps | | Manual Test Step: Action | |
| Test data | | Manual Test Step: Data | |
| Steps with data | Steps | | Test Script (Steps) - Step |
| Expected result | Expected Result | Manual Test Step: Expected Result | Test Script (Steps) - Expected Result |
| References | References | Description | Objective |

- **TestRail:** Import from CSV with the **Test Case (Text)** template, one row per test case.
- **Jira Xray:** Test Case Importer; each test imports as one manual step.
- **Zephyr Scale:** it has no test-data field, so **Steps with data** carries it.
- **Check the importer's preview** before you confirm.
</details>

<details>
<summary><strong>PR workflow</strong></summary>

```bash
opro generate --base main     # tests for what this branch changed (read-only git diff)
opro generate --changed       # current branch vs its base
opro generate --pr 1234       # checks out PR #1234 (asks first; refuses on a dirty tree)
```
</details>

---

## Hosted platform
This repository is the free local tool. The [OrangePro platform](https://orangepro.ai) adds:
- a persistent graph of merged changes across repositories;
- post-merge behavior-based regression detection;
- requirement and incident correlation;
- team dashboards.

## Contributing
Small, focused PRs are welcome: reproducible bug fixes, regression tests, and clearer docs. You can start without a model API key.

See [CONTRIBUTING.md](https://github.com/OrangeproAI/orangepro-mcp/blob/main/CONTRIBUTING.md) for setup, a keyless first check, the code map, and the checks to run for your change. Please [open an issue](https://github.com/OrangeproAI/orangepro-mcp/issues/new/choose) before starting a large change.

---

<p align="center">
  MIT License · <a href="https://orangepro.ai">orangepro.ai</a>
</p>
