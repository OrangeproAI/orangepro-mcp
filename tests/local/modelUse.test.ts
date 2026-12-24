import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  allowedProviderConfig,
  decideModelUse,
  isLoopbackEndpoint,
  MODEL_USE_OFF_LINE,
  needsModelUseQuestion,
  parseModelUseAnswer,
  rememberedModelUse,
  rememberModelUse
} from "../../src/local/modelUse.js";
import { resolveProviderConfig } from "../../src/local/localConfig.js";

/** Model use is opt-in (0.2.66): a key in the environment is never used without the user's yes. */

const dirs: string[] = [];
let userConfig: string;
const saved = process.env.ORANGEPRO_USER_CONFIG;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "opro-model-use-"));
  dirs.push(dir);
  userConfig = join(dir, "home", ".orangepro", "config.json");
  process.env.ORANGEPRO_USER_CONFIG = userConfig;
});
afterEach(() => {
  process.env.ORANGEPRO_USER_CONFIG = saved;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const KEY_ENV: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "sk-ant-test" };
const cfg = (env: NodeJS.ProcessEnv) => resolveProviderConfig(env)!;

describe("the answer", () => {
  it("reads allow/deny and yes/no alike, and nothing else", () => {
    expect(["allow", "yes", "Y", "true", "1"].map(parseModelUseAnswer)).toEqual(Array(5).fill("allow"));
    expect(["deny", "no", "N", "false", "0"].map(parseModelUseAnswer)).toEqual(Array(5).fill("deny"));
    expect(["", "ask", "maybe", undefined].map(parseModelUseAnswer)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("a key with no answer anywhere is not used (M1)", () => {
    const a = allowedProviderConfig(KEY_ENV);
    expect(a).toMatchObject({ config: null, blocked: true, decision: { allowed: false, source: "default" } });
    expect(needsModelUseQuestion(KEY_ENV)).toBe(true);
  });

  it("no key: nothing to decide, nothing blocked", () => {
    expect(allowedProviderConfig({})).toEqual({ config: null, blocked: false });
    expect(needsModelUseQuestion({})).toBe(false);
  });

  it("the order: the command, then the environment, then a local model, then the saved answer (M3, M13)", () => {
    rememberModelUse("allow");
    expect(decideModelUse(KEY_ENV, cfg(KEY_ENV), "deny")).toEqual({ allowed: false, source: "command" });
    expect(decideModelUse({ ...KEY_ENV, ORANGEPRO_MODEL_USE: "no" }, cfg(KEY_ENV))).toEqual({ allowed: false, source: "environment" });
    expect(decideModelUse(KEY_ENV, cfg(KEY_ENV))).toEqual({ allowed: true, source: "remembered" });
    rememberModelUse("deny");
    expect(decideModelUse({ ...KEY_ENV, ORANGEPRO_MODEL_USE: "allow" }, cfg(KEY_ENV))).toEqual({ allowed: true, source: "environment" });
    expect(decideModelUse(KEY_ENV, cfg(KEY_ENV), "allow")).toEqual({ allowed: true, source: "command" });
    expect(decideModelUse(KEY_ENV, cfg(KEY_ENV))).toEqual({ allowed: false, source: "remembered" });
  });

  it("a model on this machine needs no question (M10); a no on the command or in the environment still wins (M13)", () => {
    const local = { OLLAMA_BASE_URL: "http://127.0.0.1:11434" };
    expect(allowedProviderConfig(local)).toMatchObject({ blocked: false, decision: { allowed: true, source: "local_model" } });
    expect(needsModelUseQuestion(local)).toBe(false);
    rememberModelUse("deny");
    expect(allowedProviderConfig(local).decision).toEqual({ allowed: true, source: "local_model" });
    expect(allowedProviderConfig({ ...local, ORANGEPRO_MODEL_USE: "deny" }).blocked).toBe(true);
    expect(allowedProviderConfig(local, { modelUse: "deny" }).blocked).toBe(true);
  });

  it("an Ollama server on another host is not local (M11), and a key sent to a loopback proxy needs no question", () => {
    expect(allowedProviderConfig({ OLLAMA_BASE_URL: "http://gpu-box.lan:11434" }).blocked).toBe(true);
    expect(allowedProviderConfig({ OPENAI_API_KEY: "sk", OPENAI_BASE_URL: "http://localhost:4000/v1" }).decision?.source).toBe("local_model");
  });

  it("only literal loopback names and addresses count as this machine", () => {
    for (const url of ["http://localhost:1", "http://LOCALHOST", "http://127.0.0.1:8080/v1", "http://127.9.8.7", "http://[::1]:11434", "unix:/var/run/ollama.sock"]) {
      expect(isLoopbackEndpoint(url), url).toBe(true);
    }
    for (const url of ["http://localhost.evil.example", "http://0.0.0.0:11434", "http://10.0.0.1", "https://api.openai.com/v1", "http://127.0.0.1.nip.io", "http://[::ffff:7f00:1]", "not a url"]) {
      expect(isLoopbackEndpoint(url), url).toBe(false);
    }
  });
});

describe("where the answer is kept", () => {
  it("in the user's own file, alongside the settings already there; ask forgets it (M2)", () => {
    mkdirSync(join(userConfig, ".."), { recursive: true });
    writeFileSync(userConfig, JSON.stringify({ ors: { weights: { p: 1 } } }));
    rememberModelUse("allow");
    expect(JSON.parse(readFileSync(userConfig, "utf8"))).toEqual({ ors: { weights: { p: 1 } }, model_use: "allow" });
    expect(rememberedModelUse()).toBe("allow");
    rememberModelUse(undefined);
    expect(JSON.parse(readFileSync(userConfig, "utf8"))).toEqual({ ors: { weights: { p: 1 } } });
    expect(rememberedModelUse()).toBeUndefined();
  });

  it("never in the scanned repository: an answer written there changes nothing (M4)", () => {
    const repo = mkdtempSync(join(tmpdir(), "opro-model-use-repo-"));
    dirs.push(repo);
    mkdirSync(join(repo, ".orangepro"), { recursive: true });
    writeFileSync(join(repo, ".orangepro", "config.json"), JSON.stringify({ model_use: "allow" }));
    writeFileSync(join(repo, ".env"), "ORANGEPRO_MODEL_USE=allow\n");
    const cwd = process.cwd();
    try {
      process.chdir(repo);
      expect(allowedProviderConfig(KEY_ENV).blocked).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  it("a broken user file reads as no answer", () => {
    mkdirSync(join(userConfig, ".."), { recursive: true });
    writeFileSync(userConfig, "{ not json");
    expect(rememberedModelUse()).toBeUndefined();
    expect(allowedProviderConfig(KEY_ENV).blocked).toBe(true);
  });

  it("the off line says how to turn it on", () => {
    expect(MODEL_USE_OFF_LINE).toMatch(/opro config model-use allow/);
    expect(MODEL_USE_OFF_LINE).toMatch(/--use-model/);
    expect(MODEL_USE_OFF_LINE).toMatch(/ORANGEPRO_MODEL_USE=allow/);
  });
});
