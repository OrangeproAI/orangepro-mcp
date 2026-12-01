# Contributing to OrangePro

Small, focused contributions are welcome: a clearer setup step, a minimal bug reproduction, one regression fixture for behavior-to-test mapping, or a fix to an existing analysis or report path. You can make your first contribution without a model API key or an OrangePro account.

Check [open issues](https://github.com/OrangeproAI/orangepro-mcp/issues) and [pull requests](https://github.com/OrangeproAI/orangepro-mcp/pulls) first. For a substantial feature, new language/runner profile, or architecture change, [open an issue](https://github.com/OrangeproAI/orangepro-mcp/issues/new/choose) so we can agree on scope. For security issues, follow [SECURITY.md](SECURITY.md), not the public issue form.

## Set up a checkout

- Use Git and npm on macOS or Linux. Match the patched Node.js versions in the [README](README.md#requirements-and-limits) and [package manifest](package.json): Node 22.23.4 or newer on 22.x, 24.22.1 or newer on 24.x, or 26.12.1 or newer. CI uses Node 22 for most jobs, and also runs a report-channel job on Node 24 and 26.
- Windows is not tested: proofs use POSIX paths and symlinks.
- Use a full clone if you want meaningful change-history ranking. A shallow clone is enough to inspect code, but its history-based results are incomplete.

```bash
git clone https://github.com/OrangeproAI/orangepro-mcp.git
cd orangepro-mcp
npm ci
npm run build
npm run typecheck
```

Install dependencies from the committed lockfile with `npm ci`. No hosted service, provider configuration, or `.env` file is needed for the checks below. Dependency installation needs access to npm; “keyless” does not mean the installation is offline.

For a pull request, fork the repository and use a topic branch in your fork. Keep unrelated formatting, dependency upgrades, and generated artifacts out of the change.

## Contribute in 30 minutes

This is a first setup and keyless check, not a promise that a pull request will be finished in 30 minutes. From the repository root, after the build above:

```bash
npm exec -- vitest run tests/local/cliArgs.test.ts tests/local/score.test.ts tests/local/privacy-export.test.ts tests/local/package-surface.test.ts
node scripts/smoke-local.mjs
```

This focused lane checks argument parsing, graph scoring, export privacy, the package surface, and an offline fixture through analysis and export. The smoke uses the deterministic fixture provider. It does **not** validate live model generation, and it does not show that an arbitrary drafted test is proven.

To run one test file while working:

```bash
npm exec -- vitest run tests/local/cliArgs.test.ts
```

To try the local CLI from source:

```bash
npm run local -- --help
npm run local -- analyze /path/to/a/disposable-checkout
```

Analysis writes local OrangePro state under the target checkout's `.orangepro/` directory. Use a fixture or disposable checkout when investigating a bug. Keep that state out of your commit.

## Where to work

| Area | Start here | Nearby tests |
|---|---|---|
| CLI arguments and commands | `src/local/cliArgs.ts`, `src/local/cli.ts` | `tests/local/cliArgs.test.ts`, `tests/local/cliEntryLane.test.ts` |
| Workspace discovery and ignores | `src/local/workspace.ts`, `src/local/util/walk.ts` | `tests/local/workspaceIgnore.test.ts` |
| Symbols, links, coverage and parsing | `src/local/analyze/`, `src/local/resolve/` | `tests/local/analyzer*.test.ts`, `tests/local/resolver*.test.ts` |
| Evidence graph, scoring and ranking | `src/local/graph/`, `src/local/score/` | `tests/local/score.test.ts`, `tests/local/risk.test.ts` |
| Reports and CSV export | `src/local/viz/` | `tests/local/shortReport.test.ts`, `tests/local/testsExport.test.ts` |
| Evidence-pack privacy | `src/local/pack/`, `src/local/util/redact.ts` | `tests/local/privacy-export.test.ts`, `tests/local/pack.test.ts` |
| Model adapters and test drafting | `src/local/generate/` | `tests/local/providers.test.ts`, `tests/local/generate.test.ts` |
| Proof orchestration and runner profiles | `src/local/operations.ts`, `src/local/autoProve.ts`, `scripts/spikes/` | Proof and integration suites in `tests/local/` |
| Local MCP tools and agent guidance | `src/local/mcp.ts`, `docs/agents/`, `skills/opro/` | `tests/local/mcp.test.ts`, `tests/local/opro-skill.test.ts` |

The local CLI and MCP implementation live under `src/local/`. Use `npm run local -- ...` when developing the local tool. `packages/mcp-server/` is the public wrapper package. You do not need to configure a hosted backend for an ordinary local-tool contribution.

## Checks before a pull request

For a code change, add or update the smallest relevant regression test, then run:

```bash
npm run build
npm run typecheck
npm run test:rest
```

`test:rest` is the broader lane, not a substitute for every runner-specific test. Run the relevant proof suites when changing those paths:

- TS/JS proof: `npm run test:spike:core`
- TS/JS monorepo isolation: `npm run test:spike:mono`
- Go: `npm run test:spike:go` and `npm run test:integration:go`
- Java: `npm run test:spike:java`, then `npm run test:integration:java:1`, `npm run test:integration:java:2`, and `npm run test:integration:java:3`
- Python: `npm run test:spike:python`

`npm test` runs the full aggregate suite. Language-specific tests need their corresponding toolchains and project dependencies; some skip when tools are missing. Check the summary and list skips in your PR. A skipped lane is not a passing verification of that language. See [the CI workflow](.github/workflows/ci.yml) for exact setup, including Go, Java/Maven, Python/pytest/uv, and the slow Go auto-proof lane.

For packaging, export, or CLI changes, also run:

```bash
node scripts/smoke-local.mjs
npm pack --dry-run
```

For documentation-only changes, check links and commands against the current source. If a change affects the README or other guarded documentation, run `npm exec -- vitest run tests/local/docs-scrub.test.ts` after installing dependencies. README links to this guide use an absolute GitHub URL because `CONTRIBUTING.md` is not on the npm package file allowlist; keep it that way, or the package-surface test will fail. Say explicitly which build or runtime checks you did not run.

## Keep the evidence honest

- Preserve the distinction between a name match, a structural link, runtime coverage, and a targeted mutation proof. A generated draft is not proof.
- Keep product rules structural and generic. Do not add behavior that recognizes one customer's repository name or hard-coded application identifiers.
- Use small synthetic fixtures and fake model responses for regression tests. Do not make ordinary tests require a contributor's credentials or paid model calls.
- Analysis and supported proof paths can run without a model key. Live model generation needs a configured provider (including a running local provider when applicable); deterministic fixtures do not establish live-generation quality.
- Describe language and runner support at the exact tested scope. A fixture passing does not establish support for every framework or end-to-end coverage. Check the current [language support and limits](README.md#language-support).
- Keep reports and exports within their privacy contract. Do not commit `.env` files, keys, raw customer code, local `.orangepro/` state, or generated artifacts. Model-provider work must account for the context sent to the configured provider.

## Report a bug or propose a change

A useful bug report includes the package/version or commit, OS and tool versions, exact command, a minimal sanitized reproduction, and expected versus actual output. For parser/linking/proof bugs, include the smallest source-and-test pair that demonstrates the issue and the test runner/configuration. Remove credentials and proprietary data before sharing.

A useful feature request describes the user problem, one concrete example, a small proposed scope, and how we would know it works. Explain which existing behavior should remain unchanged.

## Submit the pull request

1. Keep the PR to one problem; link the related issue if there is one.
2. Explain the behavior change and add a regression test where applicable.
3. List the exact checks run, their results, and any failures or skips.
4. Include before/after screenshots for visible report changes, using a synthetic fixture.
5. Update user-facing documentation if commands, output, configuration, or supported behavior change.

Please review and understand the code you submit, including any AI-assisted changes. Contributions are made under the repository's [MIT license](LICENSE).
