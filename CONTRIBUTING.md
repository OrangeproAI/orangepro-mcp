# Contributing to OrangePro

Small contributions are welcome: a clearer setup step, a minimal bug reproduction, or one regression fixture for behavior-to-test mapping, an evidence label, or a report. You do not need an OrangePro account or a model API key.

Check [open issues](https://github.com/OrangeproAI/orangepro-mcp/issues) and [pull requests](https://github.com/OrangeproAI/orangepro-mcp/pulls) first. Before starting a larger change, [open an issue](https://github.com/OrangeproAI/orangepro-mcp/issues/new/choose) to agree on scope. For security issues, follow [SECURITY.md](SECURITY.md), not the public issue form.

## Make your first change

1. Fork the repo, clone your fork, and create a topic branch. Use Git and npm on macOS or Linux. Match the patched Node.js versions in the [README](README.md#requirements-and-limits) and [package manifest](package.json): Node 22.23.4+ on 22.x, 24.22.1+ on 24.x, or 26.12.1+. A full clone is useful if your change exercises Git history.
2. From the checkout root, install the locked dependencies and run a small keyless check:

   ```bash
   npm ci
   npm exec -- vitest run tests/local/cliArgs.test.ts tests/local/score.test.ts tests/local/privacy-export.test.ts
   ```

3. Add one small synthetic fixture or targeted assertion, then run the relevant test file. If you want to try the CLI on a fixture, run `npm run local -- analyze /absolute/path/to/disposable-fixture`. Analysis writes local evidence to the target checkout; keep it out of your commit.
4. Open a PR with the problem, the smallest fix, and the exact checks you ran. For report changes, show before and after using a synthetic fixture.

## Where to work

| Area | Start here | Nearby test |
| --- | --- | --- |
| CLI arguments | `src/local/cliArgs.ts` | `tests/local/cliArgs.test.ts` |
| Workspace discovery and ignores | `src/local/workspace.ts` | `tests/local/workspaceIgnore.test.ts` |
| Scoring and ranking | `src/local/score/` | `tests/local/score.test.ts` |
| HTML reports | `src/local/viz/` | `tests/local/shortReport.test.ts` |
| MCP tools | `src/local/mcp.ts` | `tests/local/mcp.test.ts` |
| Export privacy and packaging | `src/local/`, `package.json` | `tests/local/privacy-export.test.ts`, `tests/local/package-surface.test.ts` |

## Before opening a PR

- For docs only, check the links and commands. For README changes, run `npm exec -- vitest run tests/local/docs-scrub.test.ts`.
- For code, add or update the relevant test, then run `npm run build`, `npm run typecheck`, and `npm run test:rest`. For proof or runner changes, also run the applicable profile in [CI](.github/workflows/ci.yml). Report failures and skips; a skipped check is not a pass.
- Keep drafts, test links, observed coverage and executed proof distinct. Never claim proof for a generated test that hasn't run. Use synthetic data and do not include credentials, private code, generated artifacts, or local `.orangepro/` state.
- Review and understand all submitted changes, including AI-assisted changes. Contributions are made under the [MIT license](LICENSE).
