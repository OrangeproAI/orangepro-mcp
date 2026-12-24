import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RUN_MOUNT, STORE_MOUNT, type ExecResult, type OuterRequest, type SystemHost } from "../../src/local/system/outer.js";

// A stand-in system for the system-probe tests: two tiny repositories (one service, one tests
// repository that also holds the compose file) and a fake host that plays the outer container
// and its inner Docker daemon, so the suite needs no Docker and runs no outside code.

export const DIGEST = (letter: string): string => `sha256:${letter.repeat(64)}`;
export const OUTER_IMAGE = `registry.test/dind@${DIGEST("a")}`;
export const SERVICE_IMAGE = `registry.test/pay@${DIGEST("b")}`;
export const WEB_IMAGE = `registry.test/web@${DIGEST("c")}`;
export const TESTS_IMAGE = `registry.test/e2e@${DIGEST("d")}`;

export const CHARGE_JS = `"use strict";

module.exports.charge = function charge(request) {
  const valid = Boolean(request.card) && request.card.length === 16;
  if (!valid) {
    throw new Error("invalid card");
  }
  return { id: "tx-" + request.card.slice(-4) };
};
`;

export const SPEC = `describe("checkout", () => {
  it("places an order", () => {
    cy.request("POST", "/api/checkout", { card: "4111111111111111" }).its("status").should("eq", 200);
  });
});
`;

function run(cwd: string, args: string[]): string {
  const child = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
  if (child.status !== 0) throw new Error(`git ${args.join(" ")}: ${child.stderr}`);
  return child.stdout.trim();
}

export function makeRepo(parent: string, name: string, files: Record<string, string>): { path: string; commit: string } {
  const path = join(parent, name);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), text);
  }
  run(path, ["init", "-q"]);
  run(path, ["add", "-A"]);
  run(path, ["commit", "-q", "-m", "one"]);
  return { path, commit: run(path, ["rev-parse", "HEAD"]) };
}

export interface StandIn {
  root: string;
  service: { path: string; commit: string };
  tests: { path: string; commit: string };
  web: { path: string; commit: string };
  profile: Record<string, any>;
  profileBytes(): Buffer;
  /** Extra files of the service repository (a target in another language), also present in its published image. */
  extraServiceFiles: string[];
}

export function makeStandIn(extra: Record<string, string> = {}): StandIn {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "opro-system-")));
  const service = makeRepo(root, "svc-pay", { ...extra, "charge.js": CHARGE_JS, "index.js": 'require("./charge.js");\n', "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/x": { resolved: "https://registry.test/x.tgz", integrity: "sha512-abc" } } }), Dockerfile: `FROM registry.test/node@${DIGEST("e")}\nCOPY . .\nRUN npm ci\n` });
  const web = makeRepo(root, "svc-web", { "pages/api/checkout.ts": "export default function handler() {}\n", "pages/api/cart.ts": "export default function handler() {}\n" });
  const tests = makeRepo(root, "system-tests", {
    "compose.yaml": "services: {}\n",
    "cypress/e2e/checkout.cy.js": SPEC,
    "cypress/e2e/home.cy.js": 'describe("home", () => { it("shows", () => { cy.visit("/"); }); });\n'
  });
  const profile = {
    version: "orangepro.system_profile.v1",
    name: "stand-in",
    repositories: { "svc-pay": { commit: service.commit }, "svc-web": { commit: web.commit }, "system-tests": { commit: tests.commit } },
    outer: { image: OUTER_IMAGE, platform: "linux/arm64", memory: "6g", cpus: "4", command: ["dockerd", "--host=unix:///var/run/docker.sock", "--bip=10.201.0.1/24", "--default-address-pool", "base=10.202.0.0/16,size=24"] },
    deploy: { repository: "system-tests", compose_files: ["compose.yaml"], services: ["web", "pay"], environment: { web: { AUTOSTART: "false" } }, health_deadline_seconds: 60 },
    images: { pay: SERVICE_IMAGE, web: WEB_IMAGE, e2e: TESTS_IMAGE },
    target: { service: "pay", repository: "svc-pay", image_mode: "layer_over_published", source_root: "/usr/src/app" },
    tests: { service: "e2e", repository: "system-tests", command: ["--reporter", "junit"], select: { flag: "--spec", separator: "," }, results: { format: "junit", flavor: "cypress", dir: "/results" }, deadline_seconds: 60 },
    ties: [{ service: "e2e", repository: "system-tests", repository_path: "cypress", image_path: "/app/cypress" }],
    limits: { stage_deadline_seconds: 60, session_deadline_seconds: 600 }
  };
  return { root, service, tests, web, profile, profileBytes: () => Buffer.from(JSON.stringify(profile)), extraServiceFiles: Object.keys(extra) };
}

export function junit(tests: Array<{ suite: string; name: string; failure?: { type: string; message: string } }>, file = "cypress/e2e/checkout.cy.js"): string {
  const failures = tests.filter((test) => test.failure).length;
  const cases = tests.map((test) => `<testcase name="${test.name}" classname="${test.suite}" time="1">${test.failure ? `<failure message="${test.failure.message}" type="${test.failure.type}"><![CDATA[${test.failure.type}: ${test.failure.message}]]></failure>` : ""}</testcase>`).join("");
  return `<?xml version="1.0"?><testsuites name="Mocha Tests" tests="${tests.length}" failures="${failures}"><testsuite name="Root Suite" tests="0" file="${file}"></testsuite><testsuite name="checkout" tests="${tests.length}" failures="${failures}">${cases}</testsuite></testsuites>`;
}

export interface World {
  /** Image references in the inner daemon's store. */
  store: Set<string>;
  /** What a test run does: returns the JUnit documents, and whether the target function runs. */
  testRun(ctx: { run: string; faulted: boolean; args: string[] }): { documents: string[]; functionRuns: boolean; timedOut?: boolean };
  healthy(run: string): boolean;
  /** Whether the service loads the marked file and can write its marker. */
  markerWorks: boolean;
  /** When given, decides per run (original_1, original_2, fault) instead of `markerWorks`. */
  markerWorksIn?: (run: string) => boolean;
  leftovers: string[];
  /** Extra mounts Docker reports for the outer container. */
  extraMounts: Array<Record<string, unknown>>;
  /** The image a running target container reports; null = the one that was made. */
  runningImage: string | null;
  /** Files of the published images: `<ref>:<path>` → a host file or folder to copy out. */
  imageFiles: Map<string, string>;
  outerNetworks: OuterNetwork[];
  calls: string[][];
  networkAtUp: OuterNetwork[];
  hostImagePresent: boolean;
  /** Volumes the compose files give the web service, as `compose config` prints them. */
  webVolumes: Array<{ type: string; source: string; target: string }>;
  /** How many `up` calls fail before one succeeds, and how many were made. */
  upFailures: number;
  upCalls: number;
  /** The deploy aids the run asked for, in order. */
  aided: string[];
}
type OuterNetwork = "none" | "bridge";

export function makeWorld(standIn: StandIn, over: Partial<World> = {}): World {
  const imageFiles = new Map<string, string>([
    [`${SERVICE_IMAGE}:/usr/src/app/charge.js`, join(standIn.service.path, "charge.js")],
    [`${TESTS_IMAGE}:/app/cypress`, join(standIn.tests.path, "cypress")],
    ...standIn.extraServiceFiles.map((file): [string, string] => [`${SERVICE_IMAGE}:/usr/src/app/${file}`, join(standIn.service.path, file)])
  ]);
  return {
    store: new Set([SERVICE_IMAGE, WEB_IMAGE, TESTS_IMAGE]),
    testRun: () => ({ documents: [junit([{ suite: "checkout", name: "places an order" }])], functionRuns: true }),
    healthy: () => true,
    markerWorks: true,
    leftovers: [],
    extraMounts: [],
    runningImage: null,
    imageFiles,
    outerNetworks: [],
    calls: [],
    networkAtUp: [],
    hostImagePresent: true,
    webVolumes: [],
    aided: [],
    upFailures: 0,
    upCalls: 0,
    ...over
  };
}

const ok = (stdout = ""): ExecResult => ({ exitCode: 0, timedOut: false, stdout, stderr: "", durationMs: 1 });
const fail = (stderr = "failed"): ExecResult => ({ exitCode: 1, timedOut: false, stdout: "", stderr, durationMs: 1 });

/** The fake host: one outer container at a time, an inner daemon that keeps holders, tags and one deployed project. */
export function fakeHost(world: World): SystemHost & { request: OuterRequest | null } {
  let request: OuterRequest | null = null;
  const holders = new Map<string, { ref: string; file: Buffer | null }>();
  const tags = new Map<string, { id: string; file: Buffer }>();
  let deployed: { run: string; tag: string } | null = null;
  const toHost = (inner: string): string => join(request!.runDir, inner.slice(RUN_MOUNT.length + 1));
  const host: SystemHost & { request: OuterRequest | null } = {
    request: null,
    ensureOuterImage: (image, platform) => ({ image, platform, present_before: world.hostImagePresent, pulled: false, present: world.hostImagePresent, exit_code: null, duration_ms: 0, detail: world.hostImagePresent ? null : "not on this machine" }),
    startOuter(req) {
      request = req;
      host.request = req;
      world.outerNetworks.push(req.network);
      return { ok: true, name: "outer-1", argv: ["docker", "run", "<recorded>"] };
    },
    inspectOuter: () => [{ Mounts: [{ Type: "bind", Source: `/host_mnt${request!.runDir}`, Destination: RUN_MOUNT }, { Type: "volume", Name: request!.storeVolume, Destination: STORE_MOUNT }, ...world.extraMounts], HostConfig: { NetworkMode: request!.network } }],
    stopOuter: () => true,
    exec(_name, argv) {
      world.calls.push(argv);
      if (argv[0] === "sh") {
        if (argv[2]?.includes("docker export ")) {
          world.aided.push("export");
          return ok();
        }
        if (argv[2]?.includes("xargs")) {
          world.leftovers = [];
          return ok();
        }
        return ok("users=no\nnames=HOME PATH\nnetwork=unreachable\n");
      }
      const a = argv.slice(1);
      const joined = a.join(" ");
      if (a[0] === "info") return ok("29.0.0\n");
      if (joined === "ps -aq") return ok(world.leftovers.join("\n"));
      if (a[0] === "network" || a[0] === "volume") return ok("");
      if (a[0] === "pull") {
        if (request!.network !== "bridge") return fail("no network");
        world.store.add(a[a.length - 1]!);
        return ok();
      }
      if (a[0] === "build") {
        if (request!.network !== "bridge") return fail("no network");
        const tag = a[a.indexOf("--tag") + 1]!;
        const ctx = toHost(a[a.length - 1]!);
        const file = readFileSync(join(ctx, "charge.js"));
        tags.set(tag, { id: `sha256:${createHash("sha256").update(file).digest("hex")}`, file });
        return ok();
      }
      if (a[0] === "image" && a[1] === "inspect") {
        const ref = a[a.length - 1]!;
        if (tags.has(ref)) return ok(`${tags.get(ref)!.id}\n`);
        return world.store.has(ref) ? ok("sha256:published\n") : fail("No such image");
      }
      if (a[0] === "create") {
        holders.set(a[2]!, { ref: a[3]!, file: null });
        return ok();
      }
      if (a[0] === "cp") {
        const [from, to] = [a[1]!, a[2]!];
        if (from.startsWith(RUN_MOUNT)) {
          holders.get(to.slice(0, to.indexOf(":")))!.file = readFileSync(toHost(from));
          return ok();
        }
        const holder = from.slice(0, from.indexOf(":"));
        const path = from.slice(from.indexOf(":") + 1);
        if (holder === "cid-target") {
          mkdirSync(dirname(toHost(to)), { recursive: true });
          writeFileSync(toHost(to), tags.get(deployed!.tag)!.file);
          return ok();
        }
        const source = world.imageFiles.get(`${holders.get(holder)!.ref}:${path}`);
        if (!source || !existsSync(source)) return fail("no such path");
        cpSync(source, toHost(to), { recursive: true });
        return ok();
      }
      if (a[0] === "commit") {
        const file = holders.get(a[1]!)!.file!;
        tags.set(a[2]!, { id: `sha256:${createHash("sha256").update(file).digest("hex")}`, file });
        return ok();
      }
      if (a[0] === "rm") return ok();
      if (a[0] === "export" || a[0] === "restart") {
        world.aided.push(a[0]);
        return ok();
      }
      if (a[0] === "inspect") return ok(`${world.runningImage ?? tags.get(deployed!.tag)!.id}|0|2026-01-01T00:00:00Z|true\n`);
      if (a[0] === "compose") {
        const overrideAt = a.findIndex((token) => token.endsWith("/override.yml"));
        const run = overrideAt >= 0 ? a[overrideAt]!.split("/").slice(-2)[0]! : "";
        const override = overrideAt >= 0 ? (JSON.parse(readFileSync(toHost(a[overrideAt]!), "utf8")) as { services: Record<string, { image: string }> }) : null;
        if (a.includes("config")) return ok(JSON.stringify({ services: { web: { depends_on: { pay: {} }, volumes: world.webVolumes }, pay: {}, e2e: { depends_on: ["web"] } } }));
        if (a.includes("up")) {
          world.networkAtUp.push(request!.network);
          world.upCalls++;
          if (world.upCalls <= world.upFailures) return fail("dependency failed to start: container web is unhealthy");
          deployed = { run, tag: override!.services.pay!.image };
          if (world.markerWorksIn ? world.markerWorksIn(run) : world.markerWorks) writeFileSync(join(request!.runDir, "runs", run, "mark", "loaded"), "");
          return ok();
        }
        if (a.includes("ps") && a.includes("-q")) return ok(a[a.length - 1] === "pay" ? "cid-target\n" : "0123456789ab\n");
        if (a.includes("ps")) {
          const state = world.healthy(run) ? { State: "running", Health: "healthy" } : { State: "running", Health: "unhealthy" };
          return ok(["web", "pay"].map((Service) => JSON.stringify({ Service, ...state, ExitCode: 0 })).join("\n"));
        }
        if (a.includes("run")) {
          const faulted = !tags.get(deployed!.tag)!.file.equals(tags.get([...tags.keys()].find((tag) => tag.endsWith("-original"))!)!.file);
          const result = world.testRun({ run, faulted, args: a.slice(a.indexOf("e2e") + 1) });
          result.documents.forEach((xml, i) => writeFileSync(join(request!.runDir, "runs", run, "tests", `junit-${i}.xml`), xml));
          if (result.functionRuns && (world.markerWorksIn ? world.markerWorksIn(run) : world.markerWorks)) writeFileSync(join(request!.runDir, "runs", run, "mark", "ran"), "");
          return result.timedOut ? { exitCode: null, timedOut: true, stdout: "", stderr: "", durationMs: 1 } : ok();
        }
        return ok();
      }
      return fail(`fake host: unhandled docker ${joined}`);
    }
  };
  return host;
}
