import { describe, expect, it } from "vitest";

import * as localConfig from "../../src/local/localConfig.js";
import { resolveProviderConfig } from "../../src/local/localConfig.js";

describe("provider settings come only from the environment", () => {
  it("offers no .env file loader: keys, provider, base URLs and models are never read from a file", () => {
    expect(Object.keys(localConfig)).not.toContain("loadProviderEnv");
    expect(Object.keys(localConfig)).not.toContain("PROVIDER_ENV_FILES");
  });

  it("resolves the provider, model, base URL and key from the environment it is given", () => {
    const cfg = resolveProviderConfig({ OPENAI_API_KEY: "env-key", OPENAI_MODEL: "env-model", OPENAI_BASE_URL: "http://127.0.0.1:9/v1/" });

    expect(cfg).toMatchObject({ provider: "openai", model: "env-model", baseUrl: "http://127.0.0.1:9/v1" });
    expect(cfg?.apiKey).toBe("env-key");
  });

  it("defaults OpenAI generation to GPT-5.3 Codex", () => {
    const cfg = resolveProviderConfig({ OPENAI_API_KEY: "env-key" });

    expect(cfg).toMatchObject({ provider: "openai", model: "gpt-5.3-codex" });
  });

  it("defaults Anthropic generation to Claude Sonnet 5", () => {
    const cfg = resolveProviderConfig({ ANTHROPIC_API_KEY: "env-key" });

    expect(cfg).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5" });
  });
});

describe("item 67: the Anthropic address is taken with or without /v1", () => {
  const key = { ANTHROPIC_API_KEY: "test-key" };
  it("adds /v1 when the address lacks it, as the Claude app sets it", () => {
    expect(resolveProviderConfig({ ...key, ANTHROPIC_BASE_URL: "https://api.anthropic.com" })?.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(resolveProviderConfig({ ...key, ANTHROPIC_BASE_URL: "https://api.anthropic.com/" })?.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(resolveProviderConfig({ ...key, ANTHROPIC_BASE_URL: "http://127.0.0.1:8787/proxy" })?.baseUrl).toBe("http://127.0.0.1:8787/proxy/v1");
  });
  it("keeps an address that already ends in /v1, and the default", () => {
    expect(resolveProviderConfig({ ...key, ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1" })?.baseUrl).toBe("https://api.anthropic.com/v1");
    expect(resolveProviderConfig({ ...key, ANTHROPIC_BASE_URL: "https://gw.example/anthropic/v1/" })?.baseUrl).toBe("https://gw.example/anthropic/v1");
    expect(resolveProviderConfig({ ...key })?.baseUrl).toBe("https://api.anthropic.com/v1");
  });
  it("leaves the OpenAI address as it is", () => {
    expect(resolveProviderConfig({ OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://api.openai.com/v1" })?.baseUrl).toBe("https://api.openai.com/v1");
  });
});
