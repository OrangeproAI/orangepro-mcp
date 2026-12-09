import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSystemProfile, SystemProfileRefusal, imageModeLabel } from "../../src/local/contracts/systemProfile.js";
import { describeTarget } from "../../src/local/contracts/targetRecord.js";
import { crossRepoLinks, fileSystemRoutes, requestsIn, staticPathSentence } from "../../src/local/system/crossRepoLinks.js";
import { failedAtAssertion, readJunit } from "../../src/local/system/junit.js";
import { lockfileProblems, unpinnedBases } from "../../src/local/system/lockfiles.js";
import { entryOffset, markedBytes, SYSTEM_MARK_ENV } from "../../src/local/system/marker.js";
import { DEFAULT_STORE_VOLUME, outerArgsProblems, outerReadbackProblems, outerRunArgs, RUN_FOLDER_MARK, RUN_MOUNT, runFolderProblems, STORE_MOUNT, type OuterRequest } from "../../src/local/system/outer.js";
import { classifySystemFault, type SystemRunObservation } from "../../src/local/system/verdict.js";
import { CHARGE_JS, DIGEST, makeStandIn, OUTER_IMAGE } from "./systemProbeHarness.js";

function runFolder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "opro-outer-")));
  writeFileSync(join(dir, RUN_FOLDER_MARK), "");
  return dir;
}

const request = (runDir: string, over: Partial<OuterRequest> = {}): OuterRequest => ({ image: OUTER_IMAGE, platform: "linux/arm64", memory: "6g", cpus: "4", command: ["dockerd"], runDir, storeVolume: DEFAULT_STORE_VOLUME, network: "none", ...over });

describe("the outer container's command line", () => {
  it("as built, mounts the run folder and the store volume and nothing else", () => {
    const req = request(runFolder());
    const argv = outerRunArgs("outer", req);
    expect(outerArgsProblems(argv, req)).toEqual([]);
    expect(argv.filter((token) => token === "--mount")).toHaveLength(2);
    expect(argv).toContain(`type=bind,src=${req.runDir},dst=${RUN_MOUNT}`);
    expect(argv).toContain(`type=volume,src=${DEFAULT_STORE_VOLUME},dst=${STORE_MOUNT}`);
    expect(argv[argv.indexOf("--network") + 1]).toBe("none");
    expect(argv.slice(0, argv.indexOf(req.image)).join(" ")).not.toContain(".sock");
    expect(outerRunArgs("outer", req, true).join(" ")).not.toContain(req.runDir);
    // The inner daemon's own socket, named in the command that runs inside the container, is not the host's.
    const inner = request(req.runDir, { command: ["dockerd", "--host=unix:///var/run/docker.sock"] });
    expect(outerArgsProblems(outerRunArgs("outer", inner), inner)).toEqual([]);
  });

  const withExtra = (extra: string[]): string[] => {
    const req = request(runFolder());
    const argv = outerRunArgs("outer", req);
    argv.splice(argv.indexOf(req.image), 0, ...extra);
    return outerArgsProblems(argv, req);
  };

  it("refuses the host's Docker socket, however it is passed", () => {
    expect(withExtra(["--mount", "type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock"]).join(" ")).toContain("socket");
    expect(withExtra(["-v", "/var/run/docker.sock:/var/run/docker.sock"]).join(" ")).toContain("-v is never passed");
    expect(withExtra(["--volume=/var/run/docker.sock:/var/run/docker.sock"]).join(" ")).toContain("--volume is never passed");
  });

  it("refuses a home folder, or any other folder, as a third mount", () => {
    expect(withExtra(["--mount", `type=bind,src=${homedir()},dst=/home`]).join(" ")).toContain("mounts are not exactly the run folder and the image store volume");
    expect(withExtra(["--mount", "type=bind,src=/tmp,dst=/host-tmp"])).not.toEqual([]);
    expect(withExtra(["--volumes-from", "other"])).not.toEqual([]);
  });

  it("refuses the host's network, process space, published ports, devices and extra variables", () => {
    for (const extra of [["--pid", "host"], ["--publish", "8080:8080"], ["-p", "80:80"], ["--device", "/dev/sda"], ["--env-file", "/x/.env"], ["--ipc=host"], ["--add-host", "a:1.2.3.4"]]) expect(withExtra(extra), extra.join(" ")).not.toEqual([]);
    expect(withExtra(["--env", "ANTHROPIC_API_KEY=x"]).join(" ")).toContain("variables outside the allow-list");
    const req = request(runFolder());
    const argv = outerRunArgs("outer", req);
    argv[argv.indexOf("--network") + 1] = "host";
    expect(outerArgsProblems(argv, req).join(" ")).toContain("only none or bridge is allowed");
  });

  it("refuses a network that is not the phase's", () => {
    const req = request(runFolder());
    const argv = outerRunArgs("outer", { ...req, network: "bridge" });
    expect(outerArgsProblems(argv, req).join(" ")).toContain("is not the phase's (none)");
  });

  it("refuses a store that is a path, and a folder that is not a run folder", () => {
    const req = request(runFolder(), { storeVolume: "/Users/someone/docker" });
    expect(outerArgsProblems(outerRunArgs("outer", req), req).join(" ")).toContain("named Docker volume");
    const plain = realpathSync(mkdtempSync(join(tmpdir(), "opro-plain-")));
    expect(runFolderProblems(plain).join(" ")).toContain("not a run folder OrangePro made");
    expect(runFolderProblems(join(plain, "missing")).join(" ")).toContain("does not exist");
    const link = join(plain, "link");
    symlinkSync(runFolder(), link);
    expect(runFolderProblems(link).join(" ")).toContain("real path");
  });

  it("refuses a folder that is a home folder or holds one", () => {
    const home = runFolder();
    mkdirSync(join(home, "me"));
    writeFileSync(join(home, "me", RUN_FOLDER_MARK), "");
    expect(runFolderProblems(home, join(home, "me")).join(" ")).toContain("home folder");
    expect(runFolderProblems(join(home, "me"), join(home, "me")).join(" ")).toContain("home folder");
    expect(runFolderProblems(join(home, "me"), home)).toEqual([]);
  });
});

describe("the outer container, read back from Docker", () => {
  const good = (req: OuterRequest) => ({ Mounts: [{ Type: "bind", Source: req.runDir, Destination: RUN_MOUNT }, { Type: "volume", Name: req.storeVolume, Destination: STORE_MOUNT }], HostConfig: { NetworkMode: req.network, PidMode: "" } });

  it("accepts exactly the run folder and the store volume, also under Docker Desktop's prefix", () => {
    const req = request("/Users/x/ws/.orangepro/system-runs/run_1");
    expect(outerReadbackProblems([good(req)], req)).toEqual([]);
    const desktop = good(req);
    desktop.Mounts[0]!.Source = `/host_mnt${req.runDir}`;
    expect(outerReadbackProblems(desktop, req)).toEqual([]);
  });

  it("names a third mount, a socket, another folder, another network and a shared process space", () => {
    const req = request("/Users/x/ws/.orangepro/system-runs/run_1");
    const third = good(req);
    third.Mounts.push({ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" });
    expect(outerReadbackProblems(third, req).join(" ")).toMatch(/3 mount\(s\).*socket/s);
    const other = good(req);
    other.Mounts[0]!.Source = "/Users/x";
    expect(outerReadbackProblems(other, req).join(" ")).toContain("not the run folder");
    expect(outerReadbackProblems(good({ ...req, network: "bridge" }), req).join(" ")).toContain("network is bridge, not none");
    const pid = good(req);
    pid.HostConfig.PidMode = "host";
    expect(outerReadbackProblems(pid, req).join(" ")).toContain("process namespace");
    expect(outerReadbackProblems(null, req)).not.toEqual([]);
    expect(outerReadbackProblems({}, req)).not.toEqual([]);
  });
});

describe("the system profile", () => {
  const refused = (change: (profile: Record<string, any>) => void): string => {
    const standIn = makeStandIn();
    change(standIn.profile);
    try {
      readSystemProfile(standIn.profileBytes());
    } catch (error) {
      if (error instanceof SystemProfileRefusal) return error.message;
      throw error;
    }
    return "";
  };

  it("reads the stand-in profile", () => {
    const profile = readSystemProfile(makeStandIn().profileBytes());
    expect(profile.target.image_mode).toBe("layer_over_published");
    expect(imageModeLabel("layer_over_published", ["charge.js"])).toBe("published image + replaced `charge.js`, hash-tied to the repository");
  });

  it("refuses unknown fields, so nothing can ask for a mount, a socket or the host's daemon", () => {
    expect(refused((p) => (p.outer.mounts = ["/var/run/docker.sock"]))).toContain("outer has unknown field(s): mounts");
    expect(refused((p) => (p.outer.privileged_host = true))).toContain("unknown field");
    expect(refused((p) => (p.deploy.daemon = "host"))).toContain("deploy has unknown field(s): daemon");
    expect(refused((p) => (p.extra = 1))).toContain("unknown field");
  });

  it("refuses an image by tag, a path that leaves its repository, a short commit and a secret-looking variable", () => {
    expect(refused((p) => (p.images.web = "registry.test/web:latest"))).toContain("pinned by digest");
    expect(refused((p) => (p.outer.image = "docker:dind"))).toContain("pinned by digest");
    expect(refused((p) => (p.deploy.compose_files = ["../compose.yaml"]))).toContain("inside its repository");
    expect(refused((p) => (p.deploy.compose_files = ["/etc/compose.yaml"]))).toContain("inside its repository");
    expect(refused((p) => (p.repositories["svc-pay"].commit = "abc123"))).toContain("40-character");
    expect(refused((p) => (p.deploy.environment = { web: { API_TOKEN: "x" } }))).toContain("looks like a secret");
    expect(refused((p) => (p.ties[0].repository = "elsewhere"))).toContain("not one of the profile's repositories");
    expect(refused((p) => (p.target.service = "nothing"))).toContain("has no image");
    expect(refused((p) => (p.deploy.services = ["web", "e2e"]))).toContain("must not start the tests service");
    expect(refused((p) => (p.target.image_mode = "built_from_repository"))).toContain("target.build must be an object");
  });
});

describe("the JUnit reader", () => {
  const mocha = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="Mocha Tests" time="12.3" tests="3" failures="2">
  <testsuite name="Root Suite" timestamp="2026-12-04T00:00:00" tests="0" file="cypress/e2e/Checkout.cy.ts" time="0" failures="0"></testsuite>
  <testsuite name="Checkout Flow" timestamp="2026-12-04T00:00:00" tests="3" time="12.3" failures="2">
    <testcase name="Checkout Flow should create an order with two items" time="8.1" classname="should create an order with two items">
      <failure message="Timed out retrying after 4000ms: expected &apos;http://frontend:8080/cart&apos; to match /\\/checkout\\//" type="AssertionError"><![CDATA[AssertionError: Timed out retrying after 4000ms: expected 'http://frontend:8080/cart' to match /\\/checkout\\//
    at Context.eval (webpack://frontend/./cypress/e2e/Checkout.cy.ts:30:22)]]></failure>
    </testcase>
    <testcase name="Checkout Flow should click" time="4" classname="should click">
      <failure message="Timed out retrying after 4000ms: Expected to find element: \`[data-cy=x]\`, but never found it." type="CypressError"><![CDATA[CypressError: Timed out retrying]]></failure>
    </testcase>
    <testcase name="Checkout Flow passes" time="0.2" classname="passes"></testcase>
  </testsuite>
</testsuites>`;

  it("reads Mocha's report, ties each test to its spec file, and tells an assertion from a command that timed out", () => {
    const report = readJunit([mocha], "cypress");
    expect(report.problems).toEqual([]);
    expect(report.tests.map((test) => [test.status, test.failure?.at_assertion ?? null])).toEqual([["failed", true], ["failed", false], ["passed", null]]);
    expect(report.tests[0]!.id).toBe("cypress/e2e/Checkout.cy.ts › should create an order with two items › Checkout Flow should create an order with two items");
    expect(report.tests[0]!.failure!.message).toContain("expected 'http://frontend:8080/cart' to match");
  });

  it("does not count a failing hook as an assertion", () => {
    expect(failedAtAssertion("cypress", "failure", "AssertionError", "x", "x", '"before each" hook for "places an order"')).toEqual({ at_assertion: false, hook: true });
    expect(failedAtAssertion("cypress", "failure", "AssertionError", "x", "Because this error occurred during a `before all` hook we are skipping the remaining tests", "t")).toEqual({ at_assertion: false, hook: true });
    expect(failedAtAssertion("cypress", "failure", "TypeError", "x is not a function", "", "t").at_assertion).toBe(false);
  });

  it("reads pytest's report: an assertion in the test body counts, a setup error does not", () => {
    const pytest = `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="1" failures="1" skipped="1" tests="4" time="3.2">
<testcase classname="test.telemetry.test_traces" name="test_payment_traces" time="0.1"><failure message="AssertionError: no traces for payment&#10;assert 0 &gt; 0">def test(): ...</failure></testcase>
<testcase classname="test.telemetry.test_traces" name="test_setup" time="0.1"><error message="failed on setup with &quot;ConnectionError&quot;">trace</error></testcase>
<testcase classname="test.telemetry.test_traces" name="test_skip" time="0"><skipped message="no"/></testcase>
<testcase classname="test.telemetry.test_traces" name="test_ok" time="0.1"/>
</testsuite></testsuites>`;
    const report = readJunit([pytest], "pytest");
    expect(report.problems).toEqual([]);
    expect(report.tests.map((test) => test.status)).toEqual(["failed", "failed", "skipped", "passed"]);
    expect(report.tests[0]!.failure).toMatchObject({ at_assertion: true, hook: false });
    expect(report.tests[1]!.failure).toMatchObject({ at_assertion: false, hook: true, kind: "error" });
    expect(failedAtAssertion("pytest", "failure", null, "requests.exceptions.ConnectionError: refused", "", "t").at_assertion).toBe(false);
    expect(failedAtAssertion("pytest", "failure", null, "assert 1 == 2", "", "t").at_assertion).toBe(true);
  });

  it("accepts Mocha's way of reporting a failing hook: an entry of its own, with the tests it stopped stated and not listed", () => {
    const hooked = `<testsuites name="Mocha Tests" tests="2" failures="2"><testsuite name="Root Suite" tests="0" file="e2e/a.cy.ts"></testsuite><testsuite name="api" tests="0" failures="2">
<testcase name="api &quot;before all&quot; hook for &quot;returns 422&quot;" classname="&quot;before all&quot; hook for &quot;returns 422&quot;"><failure message="cy.request() failed" type="CypressError">x</failure></testcase>
<testcase name="api &quot;after all&quot; hook for &quot;returns 422&quot;" classname="&quot;after all&quot; hook for &quot;returns 422&quot;"><failure message="cy.request() failed" type="CypressError">x</failure></testcase>
</testsuite></testsuites>`;
    const report = readJunit([hooked], "cypress");
    expect(report.problems).toEqual([]);
    expect(report.tests.map((test) => [test.status, test.failure?.hook, test.failure?.at_assertion])).toEqual([["failed", true, false], ["failed", true, false]]);
    expect(readJunit([hooked.replace('tests="2" failures="2"', 'tests="1" failures="2"').replace("</testsuite></testsuites>", '<testcase name="a" classname="a"></testcase><testcase name="b" classname="b"></testcase></testsuite></testsuites>')], "cypress").problems.join(" ")).toContain("test(s) and lists 2");
  });

  it("names a report whose totals do not match its list, an empty one, and no report at all", () => {
    expect(readJunit([mocha.replace('tests="3" time="12.3" failures="2"', 'tests="5" time="12.3" failures="2"')], "cypress").problems.join(" ")).toContain("states 5 test(s) and lists 3");
    expect(readJunit(["<html></html>"], "cypress").problems.join(" ")).toContain("no <testsuite>");
    expect(readJunit([], "cypress").problems.join(" ")).toContain("wrote no result file");
    expect(readJunit([mocha, mocha], "cypress").problems.join(" ")).toContain("two tests have the same name");
  });
});

describe("the verdict", () => {
  const test = (id: string, status: "passed" | "failed" | "skipped" = "passed", atAssertion = true) => ({ id, suite: "s", name: id, file: null, status, ...(status === "failed" ? { failure: { kind: "failure" as const, type: null, message: "m", at_assertion: atAssertion, hook: false } } : {}) });
  const run = (over: Partial<SystemRunObservation> = {}): SystemRunObservation => ({ image_checked: true, healthy_before_tests: true, target_stable: true, tests_ended: true, report_problems: [], tests: [test("a"), test("b")], marker_loaded: true, marker_before_tests: false, marker_ran: true, problems: [], ...over });
  const verdict = (fault: Partial<SystemRunObservation>, one: Partial<SystemRunObservation> = {}, two: Partial<SystemRunObservation> = one) => classifySystemFault({ original_1: run(one), original_2: run(two), fault: run(fault), function_name: "charge" });

  it("caught: judged test by test, and a second failure elsewhere does not undo it", () => {
    const v = verdict({ tests: [test("a", "failed"), test("b", "failed", false)] });
    expect(v.outcome).toBe("caught");
    expect(v.caught_by.map((t) => t.id)).toEqual(["a"]);
    expect(v.failed_elsewhere.map((t) => t.id)).toEqual(["b"]);
  });

  it("ran but missed, and not exercised, by the marker", () => {
    expect(verdict({}).outcome).toBe("ran_but_missed");
    expect(verdict({ marker_ran: false }, { marker_ran: false }).outcome).toBe("not_exercised");
  });

  it("a test that fails on the original is left out and named; nothing left is can't tell, never missed", () => {
    const v = verdict({ tests: [test("a"), test("b", "failed")] }, { tests: [test("a"), test("b", "failed")] });
    expect(v.outcome).toBe("ran_but_missed");
    expect(v.selected_tests).toEqual(["a"]);
    expect(v.left_out).toEqual([{ id: "b", why: "fails on the original" }]);
    const none = verdict({ tests: [test("a", "failed")] }, { tests: [test("a", "failed")] });
    expect(none.outcome).toBe("cant_tell");
    expect(none.reasons.join(" ")).toContain("no test that is steady on the original is left");
    const nothingRan = verdict({ tests: [] }, { tests: [] });
    expect(nothingRan.outcome).toBe("cant_tell");
    expect(nothingRan.reasons.join(" ")).toContain("the original runs reported no test");
  });

  it("an unstable test is read from the original runs only, is listed, and never gives a catch", () => {
    // b passes in one original and fails in the other: left out, and the case is judged by a alone.
    const flaky = { tests: [test("a"), test("b", "failed")] };
    const steady = verdict({}, {}, flaky);
    expect(steady.outcome).toBe("ran_but_missed");
    expect(steady.selected_tests).toEqual(["a"]);
    expect(steady.left_out).toEqual([{ id: "b", why: "unstable on the original: passed in one run, failed in the other" }]);
    // b failing at an assertion on the fault is not a catch: it was unstable before the fault.
    const notCaught = verdict({ tests: [test("a"), test("b", "failed")] }, {}, flaky);
    expect(notCaught.outcome).toBe("ran_but_missed");
    expect(notCaught.caught_by).toEqual([]);
    // a failing at an assertion on the fault is a catch, with b still listed.
    const caught = verdict({ tests: [test("a", "failed"), test("b")] }, {}, flaky);
    expect(caught.outcome).toBe("caught");
    expect(caught.caught_by.map((t) => t.id)).toEqual(["a"]);
    expect(caught.left_out.map((t) => t.id)).toEqual(["b"]);
    // Reported in one original only, and skipped in one: unstable too.
    expect(verdict({}, {}, { tests: [test("a")] }).left_out).toEqual([{ id: "b", why: "unstable on the original: reported in one run and not in the other" }]);
    expect(verdict({}, {}, { tests: [test("a"), test("b", "skipped")] }).left_out[0]!.why).toBe("unstable on the original: passed in one run, skipped in the other");
    // A test that is steady on the original and fails only on the fault is not unstable: the fault run names nobody unstable.
    expect(verdict({ tests: [test("a"), test("b", "failed", false)] }).left_out).toEqual([]);
    // Every test unstable: nothing steady is left, so "can't tell", never "caught".
    const allFlaky = verdict({ tests: [test("a", "failed"), test("b", "failed")] }, { tests: [test("a"), test("b")] }, { tests: [test("a", "failed"), test("b", "failed")] });
    expect(allFlaky.outcome).toBe("cant_tell");
    expect(allFlaky.caught_by).toEqual([]);
    expect(allFlaky.left_out).toHaveLength(2);
  });

  it("can't tell: an invalid run, originals that disagree on whether the function ran, a marker that was there before the tests, runs that are not alike", () => {
    for (const fault of [{ image_checked: false }, { healthy_before_tests: false }, { target_stable: false }, { tests_ended: false }, { report_problems: ["x"] }, { marker_before_tests: true }, { tests: [test("a")] }, { tests: [test("a"), test("b", "skipped")] }, { marker_ran: false }, { marker_ran: false, marker_loaded: false }] as Array<Partial<SystemRunObservation>>) {
      expect(verdict(fault).outcome, JSON.stringify(fault)).toBe("cant_tell");
    }
    expect(verdict({}, { marker_ran: true }, { marker_ran: false }).outcome).toBe("cant_tell");
    expect(verdict({}, { healthy_before_tests: false }).outcome).toBe("cant_tell");
    expect(verdict({ marker_ran: true }, { marker_ran: false }).outcome).toBe("cant_tell");
    expect(verdict({ marker_ran: false, tests: [test("a", "failed"), test("b")] }, {}).outcome).toBe("cant_tell");
  });
});

describe("the run marker", () => {
  it("goes after a directive and before the first statement, and adds a load marker at the end", () => {
    const source = Buffer.from('module.exports.f = function f(a) {\n  "use strict";\n  return a + 1;\n};\n');
    const described = describeTarget(source, "f");
    if (!described.ok) throw new Error(described.refused);
    const at = entryOffset("f.js", source, described.target)!;
    expect(source.subarray(at).toString()).toMatch(/^return a \+ 1;/);
    const marked = markedBytes("f.js", source, at);
    if (!marked.ok) throw new Error(marked.reason);
    const text = marked.bytes.toString();
    expect(text).toContain(`"use strict";\n  {try{`);
    expect(text.trimEnd().endsWith('"/loaded","")}catch{}}')).toBe(true);
    expect(text).toContain(SYSTEM_MARK_ENV);
  });

  it("writes both files when the function runs, and never throws when it cannot", () => {
    const described = describeTarget(Buffer.from(CHARGE_JS), "charge");
    if (!described.ok) throw new Error(described.refused);
    const marked = markedBytes("charge.js", Buffer.from(CHARGE_JS), entryOffset("charge.js", Buffer.from(CHARGE_JS), described.target)!);
    if (!marked.ok) throw new Error(marked.reason);
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "opro-mark-")));
    const load = (env: string | undefined): { charge(request: { card: string }): { id: string } } => {
      const mod = { exports: {} as any };
      const saved = process.env[SYSTEM_MARK_ENV];
      if (env === undefined) delete process.env[SYSTEM_MARK_ENV];
      else process.env[SYSTEM_MARK_ENV] = env;
      try {
        new Function("module", "exports", marked.bytes.toString())(mod, mod.exports);
        mod.exports.charge({ card: "4111111111111111" });
      } finally {
        if (saved === undefined) delete process.env[SYSTEM_MARK_ENV];
        else process.env[SYSTEM_MARK_ENV] = saved;
      }
      return mod.exports;
    };
    load(dir);
    expect([require("node:fs").existsSync(join(dir, "ran")), require("node:fs").existsSync(join(dir, "loaded"))]).toEqual([true, true]);
    expect(() => load(undefined)).not.toThrow();
    expect(() => load(join(dir, "no", "such", "folder"))).not.toThrow();
  });

  it("in a TypeScript file each marker line sits alone under @ts-ignore, and the file still parses", () => {
    const source = Buffer.from("const handler = async (req: Request, res: Response) => {\n  switch (req.method) {\n    default:\n      return res;\n  }\n};\nexport default handler;\n");
    const described = describeTarget(source, "handler");
    if (!described.ok) throw new Error(described.refused);
    const marked = markedBytes("pages/api/cart.ts", source, entryOffset("pages/api/cart.ts", source, described.target)!);
    if (!marked.ok) throw new Error(marked.reason);
    const lines = marked.bytes.toString().split("\n");
    const at = lines.findIndex((line) => line.startsWith("{try{"));
    expect(lines[at - 1]).toBe("// @ts-ignore");
    expect(lines[at + 1]!.trim()).toMatch(/^switch/);
    expect(lines[lines.length - 3]).toBe("// @ts-ignore");
    expect(lines[lines.length - 2]!.startsWith(";{try{")).toBe(true);
  });

  it("refuses a function with no block body", () => {
    const source = Buffer.from("export const f = (a) => a + 1;\n");
    const described = describeTarget(source, "f");
    expect(described.ok ? entryOffset("f.js", source, described.target) : null).toBeNull();
  });
});

describe("lockfiles and base images", () => {
  it("accepts a pinned npm lockfile and names a missing, empty, unpinned or unknown one", () => {
    const lock = (packages: object): Buffer => Buffer.from(JSON.stringify({ lockfileVersion: 3, packages }));
    expect(lockfileProblems("a:package-lock.json", lock({ "": {}, "node_modules/x": { resolved: "https://r/x.tgz", integrity: "sha512-a" } }))).toEqual([]);
    expect(lockfileProblems("a:package-lock.json", lock({ "node_modules/x": { resolved: "https://r/x.tgz" } })).join(" ")).toContain("no integrity hash");
    expect(lockfileProblems("a:package-lock.json", Buffer.from(JSON.stringify({ lockfileVersion: 1 }))).join(" ")).toContain("version 2 or 3");
    expect(lockfileProblems("a:package-lock.json", null)).toEqual(["a:package-lock.json is missing."]);
    expect(lockfileProblems("a:yarn.lock", Buffer.alloc(0))).toEqual(["a:yarn.lock is empty."]);
    expect(lockfileProblems("a:deps.txt", Buffer.from("x"))[0]).toContain("not a lockfile OrangePro knows");
  });

  it("accepts pinned requirements and names loose ones", () => {
    expect(lockfileProblems("t:requirements.txt", Buffer.from("# tests\nrequests==2.32.3\npytest==8.3.4 ; python_version > '3.8'\n"))).toEqual([]);
    expect(lockfileProblems("t:requirements.txt", Buffer.from("requests>=2\npytest\n")).join(" ")).toContain("2 requirement(s) not pinned");
  });

  it("finds base images that are not pinned by digest, and knows a stage name is not an image", () => {
    const dockerfile = `FROM node:22@${DIGEST("a")} AS builder\nRUN npm ci\nFROM builder AS second\nFROM gcr.io/distroless/nodejs22\nFROM scratch\nFROM --platform=linux/arm64 alpine:3\n`;
    expect(unpinnedBases(dockerfile)).toEqual(["gcr.io/distroless/nodejs22", "alpine:3"]);
  });
});

describe("static links between repositories", () => {
  it("links a test's request to the one route of that path another repository serves, and draws nothing else", () => {
    const standIn = makeStandIn();
    const links = crossRepoLinks({ tests: { repository: "system-tests", root: standIn.tests.path }, services: [{ repository: "svc-web", root: standIn.web.path }, { repository: "svc-pay", root: standIn.service.path }, { repository: "system-tests", root: standIn.tests.path }] });
    expect(links.routes.map((route) => `${route.repository}:${route.path}`).sort()).toEqual(["svc-web:/api/cart", "svc-web:/api/checkout"]);
    expect(links.requests).toEqual([{ repository: "system-tests", file: "cypress/e2e/checkout.cy.js", line: 3, method: "post", path: "/api/checkout", to: { repository: "svc-web", file: "pages/api/checkout.ts", route: "/api/checkout" }, why: "linked" }]);
    expect(links.reached).toEqual({ "svc-web": { routes: 2, requested: 1 }, "svc-pay": { routes: 0, requested: 0 } });
    expect(staticPathSentence(links, "svc-pay")).toContain("not followed");
    expect(staticPathSentence(links, "svc-pay")).toContain("shown by the run");
    expect(staticPathSentence(links, "svc-web")).toContain("1 of this repository's 2 HTTP route(s)");
  });

  it("reads the request shapes tests write: method first, an options object, a constant, a query string, a template", () => {
    const text = [
      "const READ = '/feature/api/read';",
      "cy.request('GET', READ);",
      "cy.request({ method: 'POST', url: '/api/checkout?currencyCode=USD', failOnStatusCode: false });",
      "cy.request(`/api/products/${id}`);",
      "fetch('/api/cart', { method: 'DELETE' });",
      "axios.post('https://example.test/api/x');",
      "cy.request(buildUrl());"
    ].join("\n");
    const found = requestsIn("t", "a.cy.ts", text);
    expect(found.map((request) => request.method)).toEqual(["get", "post", "get", "delete", "post", "get"]);
    expect(found.map((request) => request.line)).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it("reads file-system routes: index files, one-segment and catch-all parameters, and method exports", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "opro-routes-")));
    for (const [file, text] of Object.entries({ "pages/api/products/index.ts": "", "pages/api/products/[productId]/index.ts": "", "src/pages/api/files/[...path].js": "", "app/api/orders/(group)/[id]/route.ts": "export async function GET() {}\nexport const POST = async () => {};", "pages/index.tsx": "", "app/api/empty/route.ts": "const x = 1;" })) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), text);
    }
    expect(fileSystemRoutes("web", root).map((route) => `${route.path} ${route.methods.join(",")}`).sort()).toEqual(["/api/files/* all", "/api/orders/:id get,post", "/api/products all", "/api/products/:productId all"]);
  });

  it("counts a path that is not a literal, an absolute address, and a request no repository serves", () => {
    const standIn = makeStandIn();
    writeFileSync(join(standIn.tests.path, "cypress", "e2e", "more.cy.js"), "cy.request(url());\ncy.request('http://other.test/api/checkout');\ncy.request('/api/nothing');\n");
    const links = crossRepoLinks({ tests: { repository: "system-tests", root: standIn.tests.path }, services: [{ repository: "svc-web", root: standIn.web.path }] });
    expect(links.counts).toEqual({ requests: 4, linked: 1, no_route: 1, several_routes: 0, path_not_literal: 1, absolute_url: 1 });
  });
});
