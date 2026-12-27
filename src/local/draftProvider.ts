import { resolveProviderConfig, type ProviderName } from "./localConfig.js";
import { decideModelUse } from "./modelUse.js";

/**
 * Which model provider `opro draft-test` will use, by the same rules it applies (0.2.67, case G item 1):
 * a provider named with `--provider` or ORANGEPRO_PROVIDER; else the one provider whose key (or Ollama address) is set;
 * more than one set and none named is ambiguous, and draft-test will refuse until one is named. `test-brief` reports
 * this up front, so a chain never learns about it after its first model call.
 */
export const DRAFT_PROVIDERS: ProviderName[] = ["anthropic", "openai", "ollama"];

export const providerVariable = (p: ProviderName): string => (p === "ollama" ? "OLLAMA_BASE_URL" : `${p.toUpperCase()}_API_KEY`);

/** The providers whose key or address is set in this environment. */
export function providersPresent(env: NodeJS.ProcessEnv): ProviderName[] {
  return DRAFT_PROVIDERS.filter((p) => Boolean(env[providerVariable(p)]));
}

export type DraftProvider =
  | { state: "chosen"; provider: ProviderName; named: boolean; model_use: "allowed" | "off" }
  | { state: "ambiguous"; set: string[] }
  | { state: "none" }
  | { state: "unknown_name"; name: string };

export function draftProviderFor(env: NodeJS.ProcessEnv, named?: string): DraftProvider {
  const name = (named || env.ORANGEPRO_PROVIDER || "").trim().toLowerCase();
  const present = providersPresent(env);
  let provider: ProviderName;
  if (name) {
    if (!DRAFT_PROVIDERS.includes(name as ProviderName)) return { state: "unknown_name", name };
    provider = name as ProviderName;
  } else if (present.length === 0) return { state: "none" };
  else if (present.length > 1) return { state: "ambiguous", set: present.map(providerVariable) };
  else provider = present[0]!;
  const config = resolveProviderConfig(env, { provider });
  const allowed = config ? decideModelUse(env, config).allowed : false;
  return { state: "chosen", provider, named: Boolean(name), model_use: allowed ? "allowed" : "off" };
}

/** One line for `opro test-brief`'s output. */
export function draftProviderLine(d: DraftProvider): string {
  switch (d.state) {
    case "chosen":
      return `Drafting: opro draft-test would use ${d.provider}${d.named ? " (named)" : ""}; model use is ${d.model_use === "allowed" ? "allowed" : "off (opro config model-use allow, or --use-model)"}.`;
    case "ambiguous":
      return `Drafting: ${d.set.join(" and ")} are both set, so opro draft-test needs --provider ${d.set.map((v) => v.split("_")[0]!.toLowerCase()).join(" or --provider ")}; use the same provider for every step of this chain.`;
    case "unknown_name":
      return `Drafting: the provider named (${JSON.stringify(d.name)}) is not one of anthropic, openai or ollama; opro draft-test would refuse.`;
    case "none":
      return "Drafting: no model key in this environment; opro draft-test needs one (or a coding agent writes the test from this brief).";
  }
}
