/**
 * CLI argument parsing for the OrangePro Local Proof Kit.
 *
 * Extracted from cli.ts so it can be unit-tested without importing the CLI
 * entrypoint (cli.ts runs main() at module load).
 */

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

/**
 * Flags that consume the FOLLOWING token as their value (e.g. `--limit 10`).
 * Every other `--flag` is treated as a value-less boolean, so a trailing
 * positional after a boolean flag (e.g. `opro start --no-ai server/public`)
 * is preserved as a positional rather than swallowed as the flag's value.
 */
export const VALUE_FLAGS = new Set([
  "repos",
  "function",
  "file",
  "expected-behavior",
  "store-volume",
  "add-to",
  "fault-edit",
  "member",
  "max-candidates",
  "agent-pass",
  "assertion",
  "brief",
  "candidate",
  "auto-limit",
  "proof-limit",
  "generate-limit",
  "base",
  "build",
  "client",
  "coverage-timeout-ms",
  "entity",
  "event",
  "event-name",
  "deliver",
  "evidence-ids",
  "fault",
  "fixture",
  "format",
  "framework",
  "from-actions",
  "from-run",
  "include-markdown",
  "job-id",
  "limit",
  "jest-config",
  "max-behaviors",
  "max-prompt-tokens",
  "merged",
  "method",
  "min-priority",
  "model",
  "opro-version",
  "oracle",
  "out",
  "paths",
  "pr",
  "profile",
  "profile-from",
  "prompt-version",
  "provider",
  "rationale",
  "replacement",
  "replacement-mode",
  "repo",
  "runner",
  "run-id",
  "seed-field",
  "setup",
  "setup-timeout-ms",
  "source",
  "status",
  "summary",
  "symbols-per-behavior",
  "target",
  "target-file",
  "target-record",
  "target-symbol",
  "test",
  "tests",
  "test-env",
  "build",
  "build-timeout-ms",
  "test-run",
  "vitest-config",
  "witness",
  "timeout-ms"
]);

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      // `--flag=value` is `--flag value`. Everything after the first `=` is the value, so a
      // value may hold `=`, spaces, or a leading `--`. A flag that takes no value reads
      // `=false` / `=0` as off and anything else as its text (on).
      const eq = token.indexOf("=");
      if (eq > 2) {
        const name = token.slice(2, eq);
        const value = token.slice(eq + 1);
        flags[name] = VALUE_FLAGS.has(name) ? value : value === "false" || value === "0" ? false : value === "" || value === "true" ? true : value;
        continue;
      }
      const key = token.slice(2);
      const next = argv[i + 1];
      if (VALUE_FLAGS.has(key) && next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

/**
 * Split a `--setup "cmd arg arg"` value into an argv, respecting single/double
 * quotes so a space-bearing arg (e.g. `--schema "a b.prisma"` or `--schema="a b"`)
 * stays one token.
 *
 * ponytail: not a full shell parser — no backslash escapes, env expansion, or
 * unbalanced-quote recovery. For exotic args use the MCP structured setup_commands.
 */
export function tokenizeSetup(value: string): string[] {
  const tokens: string[] = [];
  const re = /(?:[^\s"']+|"[^"]*"|'[^']*')+/g;
  for (const raw of value.match(re) ?? []) {
    tokens.push(raw.replace(/"([^"]*)"|'([^']*)'/g, (_, dq, sq) => dq ?? sq));
  }
  return tokens;
}

/**
 * Collect repeatable `--setup "cmd arg arg"` flags into setup commands. Scans the
 * raw arg list (parseArgs collapses repeated flags to the last value), tokenizing
 * each value quote-aware into { command, args }.
 */
export function collectSetupCommands(rest: string[]): Array<{ command: string; args: string[] }> {
  const commands: Array<{ command: string; args: string[] }> = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--setup=")) {
      const [command, ...args] = tokenizeSetup(rest[i].slice("--setup=".length));
      if (command) commands.push({ command, args });
      continue;
    }
    if (rest[i] !== "--setup") continue;
    const value = rest[i + 1];
    if (typeof value !== "string" || value.startsWith("--")) continue;
    const [command, ...args] = tokenizeSetup(value);
    if (command) commands.push({ command, args });
    i++;
  }
  return commands;
}
