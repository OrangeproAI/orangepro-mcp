import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveProviderConfig, type ProviderConfig, type ProviderOverride } from "./localConfig.js";
import { userConfigPath } from "./score/riskConfig.js";

/**
 * Model use is opt-in (0.2.66). A key found in the environment is never used without the user's yes.
 *
 * The answer, in this order:
 * 1. this command or tool call: `--use-model` / `--no-model`; `--provider` or `--model` on the command
 *    (a yes for that run); the MCP argument `use_model`;
 * 2. the environment: `ORANGEPRO_MODEL_USE=allow|deny` (`yes`/`no` mean the same), for CI and an MCP
 *    client's `env` block;
 * 3. a model whose endpoint is on this machine (a loopback address): nothing leaves the machine, so no
 *    question; configuring it was the user's choice;
 * 4. the answer the user gave once, kept in their own `~/.orangepro/config.json`. Never read from the
 *    scanned repository: a repository must not be able to switch on the use of the user's key;
 * 5. otherwise no: the run stays local and says, in one line, how to turn model use on.
 *
 * The answer is a named choice, not a flag, so a later choice (a free trial) can join it.
 */

export const MODEL_USE_ENV = "ORANGEPRO_MODEL_USE";
export type ModelUseAnswer = "allow" | "deny";
export type ModelUseSource = "command" | "environment" | "local_model" | "remembered" | "default";

export interface ModelUseDecision {
  allowed: boolean;
  source: ModelUseSource;
}

/** The one line printed when a key is present but model use is off. */
export const MODEL_USE_OFF_LINE =
  "Model use is off, so nothing was sent to a model provider. To draft tests with your key: opro config model-use allow (or --use-model for one run, or ORANGEPRO_MODEL_USE=allow).";

export function parseModelUseAnswer(value: unknown): ModelUseAnswer | undefined {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "allow" || v === "yes" || v === "y" || v === "true" || v === "1") return "allow";
  if (v === "deny" || v === "no" || v === "n" || v === "false" || v === "0") return "deny";
  return undefined;
}

/** The literal loopback names and addresses. A name that only resolves to one through DNS does not count. */
export function isLoopbackEndpoint(url: string): boolean {
  if (/^unix:/i.test(url)) return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  host = host.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return Boolean(v4 && Number(v4[1]) === 127 && v4.slice(2).every((o) => Number(o) <= 255));
}

function readUserConfig(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The answer the user gave once, from their own config file only. */
export function rememberedModelUse(path: string = userConfigPath()): ModelUseAnswer | undefined {
  return parseModelUseAnswer(readUserConfig(path).model_use);
}

/** Keep the answer in the user's own config file (`undefined` forgets it), leaving every other setting as it was. */
export function rememberModelUse(answer: ModelUseAnswer | undefined, path: string = userConfigPath()): void {
  const cfg = existsSync(path) ? readUserConfig(path) : {};
  if (answer) cfg.model_use = answer;
  else delete cfg.model_use;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** Whether this provider may be used for this run. */
export function decideModelUse(env: NodeJS.ProcessEnv, config: ProviderConfig, explicit?: ModelUseAnswer, userConfig?: string): ModelUseDecision {
  if (explicit) return { allowed: explicit === "allow", source: "command" };
  const fromEnv = parseModelUseAnswer(env[MODEL_USE_ENV]);
  if (fromEnv) return { allowed: fromEnv === "allow", source: "environment" };
  if (isLoopbackEndpoint(config.baseUrl)) return { allowed: true, source: "local_model" };
  const remembered = rememberedModelUse(userConfig);
  if (remembered) return { allowed: remembered === "allow", source: "remembered" };
  return { allowed: false, source: "default" };
}

export type ModelUseOverride = ProviderOverride;

export interface AllowedProvider {
  /** The provider to use, or null. */
  config: ProviderConfig | null;
  /** A provider is configured, and model use is off: say MODEL_USE_OFF_LINE. */
  blocked: boolean;
  decision?: ModelUseDecision;
}

/**
 * Every model feature asks here before any request is built. A configured provider comes back only
 * when model use is allowed; otherwise `blocked` says why nothing was sent.
 */
export function allowedProviderConfig(env: NodeJS.ProcessEnv, override: ModelUseOverride = {}): AllowedProvider {
  const config = resolveProviderConfig(env, override);
  if (!config) return { config: null, blocked: false };
  const decision = decideModelUse(env, config, override.modelUse);
  return decision.allowed ? { config, blocked: false, decision } : { config: null, blocked: true, decision };
}

/** True when a run should stop and ask: a provider that sends code off the machine, and no answer anywhere yet. */
export function needsModelUseQuestion(env: NodeJS.ProcessEnv, override: ModelUseOverride = {}): boolean {
  const config = resolveProviderConfig(env, override);
  if (!config || override.modelUse) return false;
  return decideModelUse(env, config).source === "default";
}

/** The question, with the second line saying what the one answer covers. */
export const MODEL_USE_QUESTION =
  "Use your model key to draft tests? This sends parts of your code to the provider you configured. [y/N] ";
export const MODEL_USE_QUESTION_SCOPE =
  "One answer for every repository and every model feature (test drafting, AI link and flow suggestions, the comparison judge). Change it any time: opro config model-use allow|deny|ask";
