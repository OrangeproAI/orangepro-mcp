# OrangePro for ChatGPT desktop

This is the separately packaged **desktop-only** stdio plugin. It does not replace the existing Codex, Claude Code or Cursor entry points in `plugins/orangepro`.

## Build and try a local install

From the desired OrangePro release checkout, on macOS or Linux:

```bash
bash scripts/package-openai-plugin.sh
```

Building needs Node.js satisfying the repository's `engines.node` range, npm, tar and zip. The script compiles the current checkout and packages its npm distribution, build stamp, required scripts, and lockfile-pinned production dependencies, including WASM. A compatible `node` must also be on the desktop execution environment's PATH. The plugin does not use npm or download packages at launch.

The build prints two paths: a local marketplace folder and a submission ZIP. Rebuild after changing the source; move or remove the previous output first. Do not add the generated runtime or ZIP to git.

1. Add the generated marketplace locally, e.g. `codex plugin marketplace add ./build/openai-plugin/marketplace`. Restart ChatGPT desktop, open its Plugin Directory, select **OrangePro Desktop**, and install **OrangePro**. If it was already installed, refresh or reinstall so the cached copy uses the new bundle. Use a thread running on your computer, not a cloud thread.
2. Open a trusted, merged checkout and ask OrangePro to scan that absolute path without AI, then show one ranked gap. Confirm it discovers the MCP tools and writes its local artifacts under that checkout, not the installed plugin cache.
3. With your approval, try one known-positive proof on a trusted fixture with the required runner dependencies and Docker where the selected proof needs it. Verify that the actual execution evidence lands under the fixture. Missing prerequisites and incomplete runs must not be presented as proven. Repeat on the platform(s) you plan to support.

## Submit for public distribution

1. Confirm that your submitting OpenAI organization has approved-partner access for local MCP. Request allowlisting through your OpenAI representative using the organization ID from [organization settings](https://platform.openai.com/settings/organization/general). Wait for confirmation and complete the portal's developer or business identity verification.
2. In the [plugin submission portal](https://platform.openai.com/plugins), choose **Create plugin → Skills only → Upload ZIP** for this local stdio route. Upload `build/openai-plugin/orangepro-desktop.zip`. It includes the local MCP configuration and server; do not submit the engine npm tarball or an HTTPS endpoint.
3. Complete the listing metadata and review materials requested by the portal before submitting. Prepare the product/support, privacy and terms links, a reviewer-accessible walkthrough, and concrete positive and negative cases using non-sensitive fixture data. Never put credentials or private repository data in the ZIP.
4. Resolve validation findings, select **Submit for review**, and complete the required attestations. After approval, use **Publish plugin**. A merged GitHub PR, ZIP upload or review approval alone does not make the listing public.

[OpenAI desktop-only submission instructions](https://developers.openai.com/plugins/deploy/desktop-only) · [Packaging and local marketplace instructions](https://developers.openai.com/plugins/build/plugins) · [Submission and review instructions](https://developers.openai.com/plugins/deploy/submission)
