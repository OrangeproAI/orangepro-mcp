import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { preloadTreeSitter } from "../../src/local/analyze/treeSitter/engine.js";
import { verifyRunFolder } from "../../src/local/contracts/io.js";
import { opSystemProbe, overrideFor, parseComposePs, startedServices, systemReady, SystemProbeRefusal, type SystemProbeOptions } from "../../src/local/system/systemProbe.js";
import { readSystemProfile } from "../../src/local/contracts/systemProfile.js";
import { SYSTEM_MARK_ENV } from "../../src/local/system/marker.js";
import { fakeHost, junit, makeStandIn, makeWorld, SERVICE_IMAGE, type StandIn, type World } from "./systemProbeHarness.js";

const FAULT = { original_text: "if (!valid)", replacement_text: "if (valid)" };

function probe(standIn: StandIn, world: World, over: Partial<SystemProbeOptions> = {}) {
  const host = fakeHost(world);
  const opts: SystemProbeOptions = {
    profile: standIn.profileBytes(),
    repositories: { "svc-pay": standIn.service.path, "svc-web": standIn.web.path, "system-tests": standIn.tests.path },
    file: "charge.js",
    function: "charge",
    fault_edit: FAULT,
    assisted: true,
    expected_behavior: "A valid card is charged.",
    ...over
  };
  // A clock that only moves when the run waits, so a deadline is reached without real time passing.
  let clock = 1_800_000_000_000;
  return { host, run: () => opSystemProbe(standIn.root, opts, { host, now: () => clock, sleep: (ms) => void (clock += ms), runId: () => "run_test_000001" }) };
}

function refusal(fn: () => unknown): SystemProbeRefusal {
  try {
    fn();
  } catch (error) {
    if (error instanceof SystemProbeRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

const failing = (type: string, message: string) => junit([{ suite: "checkout", name: "places an order", failure: { type, message } }]);

describe("system-probe: the four outcomes", () => {
  it("caught: a test that passed on the original twice fails at its assertion on the fault", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, { testRun: ({ faulted }) => ({ documents: [faulted ? failing("AssertionError", "expected 500 to equal 200") : junit([{ suite: "checkout", name: "places an order" }])], functionRuns: true }) });
    const result = probe(standIn, world).run();
    expect(result.verdict.outcome).toBe("caught");
    expect(result.verdict.caught_by.map((test) => test.id)).toEqual(["cypress/e2e/checkout.cy.js › checkout › places an order"]);
    expect(Object.keys(result.record.runs)).toEqual(["original_1", "original_2", "fault"]);
    expect(result.record.image.label).toBe("published image + replaced `charge.js`, hash-tied to the repository");
    expect(result.record.assisted).toBe(true);
    expect(result.lines.join("\n")).toContain("Outcome: caught");
    expect(result.lines.join("\n")).toContain("Assisted:");
    expect(verifyRunFolder(result.run_dir)).toMatchObject({ ok: true });
    for (const file of ["system-run.json", "verdict.json", "summary.md", "static-links.json", "diagnostic-fault.patch", "inputs/profile.json"]) expect(existsSync(join(result.run_dir, file))).toBe(true);
  });

  it("ran but missed: the function ran with the fault and every test still passed", () => {
    const standIn = makeStandIn();
    const result = probe(standIn, makeWorld(standIn)).run();
    expect(result.verdict.outcome).toBe("ran_but_missed");
    expect(result.verdict.reach).toBe("ran");
  });

  it("not exercised: the marked file was loaded and the function never ran", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, { testRun: () => ({ documents: [junit([{ suite: "home", name: "shows" }], "cypress/e2e/home.cy.js")], functionRuns: false }) });
    const result = probe(standIn, world, { tests: ["cypress/e2e/home.cy.js"] }).run();
    expect(result.verdict.outcome).toBe("not_exercised");
    expect(world.calls.find((argv) => argv.includes("run") && argv.includes("e2e"))!.slice(-4)).toEqual(["--reporter", "junit", "--spec", "cypress/e2e/home.cy.js"]);
  });

  it("can't tell, never missed: the function did not run and the service could not write a marker", () => {
    const standIn = makeStandIn();
    const result = probe(standIn, makeWorld(standIn, { markerWorks: false })).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.verdict.reach).toBe("unknown");
  });

  it("can't tell: the only failure on the fault is not at an assertion", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, { testRun: ({ faulted }) => ({ documents: [faulted ? failing("CypressError", "Timed out retrying after 4000ms: cy.click() failed") : junit([{ suite: "checkout", name: "places an order" }])], functionRuns: true }) });
    const result = probe(standIn, world).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.verdict.failed_elsewhere).toHaveLength(1);
    expect(result.verdict.caught_by).toEqual([]);
  });

  it("can't tell, not caught: the system does not come up with the fault (S12)", () => {
    const standIn = makeStandIn();
    const result = probe(standIn, makeWorld(standIn, { healthy: (run) => run !== "fault" })).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.record.runs.fault!.healthy_before_tests).toBe(false);
    expect(result.record.runs.fault!.tests).toEqual([]);
  });

  it("a service that is slow to become healthy has its files read once, then is restarted once, and the run records both", () => {
    const standIn = makeStandIn();
    standIn.profile.deploy.health_deadline_seconds = 300;
    const world = makeWorld(standIn);
    world.healthy = () => world.aided.includes("restart");
    const result = probe(standIn, world).run();
    expect(world.aided.slice(0, 2)).toEqual(["export", "restart"]);
    expect(result.record.runs.original_1!.deploy_aids.map((aid) => `${aid.service} ${aid.action}`)).toEqual(["web files_read_once", "web restarted_once"]);
    expect(result.record.runs.original_1!.healthy_before_tests).toBe(true);
    expect(result.lines.join("\n")).toContain("had its files read once");
    expect(result.verdict.outcome).toBe("ran_but_missed");
  });

  it("a start that gives up on a slow service is asked again, at most twice, and the run records it", () => {
    const standIn = makeStandIn();
    standIn.profile.deploy.health_deadline_seconds = 300;
    const once = makeWorld(standIn, { upFailures: 1 });
    const result = probe(standIn, once).run();
    expect(result.record.runs.original_1!.deploy_aids.map((aid) => aid.action)).toEqual(["start_retried"]);
    expect(result.record.runs.original_1!.healthy_before_tests).toBe(true);
    expect(result.verdict.outcome).toBe("ran_but_missed");
    expect(result.lines.join("\n")).toContain("the start was asked again");
    const other = makeStandIn();
    other.profile.deploy.health_deadline_seconds = 300;
    const never = makeWorld(other, { upFailures: 99 });
    const failed = probe(other, never).run();
    expect(failed.verdict.outcome).toBe("cant_tell");
    expect(failed.record.runs.original_1!.problems.join(" ")).toContain("the system did not start");
    expect(failed.record.runs.original_1!.deploy_aids.filter((aid) => aid.action === "start_retried")).toHaveLength(2);
  });

  it("can't tell: the running target is not the image that was made (S11)", () => {
    const standIn = makeStandIn();
    const result = probe(standIn, makeWorld(standIn, { runningImage: "sha256:someother" })).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.verdict.reasons[0]).toContain("could not be shown to be the image that was made");
  });

  it("a test the two original runs disagree on is left out as unstable; with no steady test left the case is can't tell, never caught", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, { testRun: ({ run }) => ({ documents: [run === "original_2" || run === "fault" ? failing("AssertionError", "flaky") : junit([{ suite: "checkout", name: "places an order" }])], functionRuns: true }) });
    const result = probe(standIn, world).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.verdict.reasons.join(" ")).toContain("no test that is steady on the original is left");
    expect(result.verdict.caught_by).toEqual([]);
    expect(result.verdict.left_out).toEqual([{ id: "cypress/e2e/checkout.cy.js › checkout › places an order", why: "unstable on the original: passed in one run, failed in the other" }]);
    expect(result.lines.join("\n")).toContain("left out: cypress/e2e/checkout.cy.js › checkout › places an order (unstable on the original: passed in one run, failed in the other)");
  });

  it("can't tell: the tests did not end inside their time limit", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, { testRun: ({ faulted }) => ({ documents: [], functionRuns: true, timedOut: faulted }) });
    const result = probe(standIn, world).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.record.runs.fault!.tests_ended).toBe(false);
  });
});

describe("system-probe: isolation and refusals", () => {
  it("deploys only with the network off, and reads the mounts back", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn);
    const result = probe(standIn, world).run();
    expect(world.outerNetworks).toEqual(["none"]);
    expect(world.networkAtUp).toEqual(["none", "none", "none"]);
    expect(result.record.network).toEqual({ fetch_phase: false, pulled: [], run_phase: "none", off_from_first_container_to_last_test: true });
    expect(result.record.isolation.readback_problems).toEqual([]);
  });

  it("refuses, and deploys nothing, when Docker reports a mount beyond the run folder and the store volume", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, { extraMounts: [{ Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" }] });
    const error = refusal(probe(standIn, world).run);
    expect(error.code).toBe("isolation_failed");
    expect(error.message).toContain("socket");
    expect(world.calls.some((argv) => argv.includes("up"))).toBe(false);
  });

  it("never pulls without --allow-pull: a missing image is a refusal", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn);
    world.store.delete(SERVICE_IMAGE);
    const error = refusal(probe(standIn, world).run);
    expect(error.code).toBe("images_missing");
    expect(world.outerNetworks).toEqual(["none"]);
    expect(world.calls.some((argv) => argv[1] === "pull")).toBe(false);
  });

  it("with --allow-pull, pulls in a separate fetch phase and deploys only after the network is off again", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn);
    world.store.delete(SERVICE_IMAGE);
    const result = probe(standIn, world, { allow_pull: true }).run();
    expect(world.outerNetworks).toEqual(["none", "bridge", "none"]);
    expect(world.networkAtUp).toEqual(["none", "none", "none"]);
    expect(result.record.network.fetch_phase).toBe(true);
    expect(result.record.network.pulled).toEqual([SERVICE_IMAGE]);
    expect(result.lines.join("\n")).toContain("A separate fetch phase, with nothing deployed, had the network on and pulled 1 image(s) by digest");
  });

  it("refuses when the outer image is not on the machine", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, { hostImagePresent: false });
    expect(refusal(probe(standIn, world).run).code).toBe("outer_image_missing");
    expect(world.outerNetworks).toEqual([]);
  });

  it("refuses to start on what an earlier run left behind, and removes it only when asked", () => {
    const standIn = makeStandIn();
    expect(refusal(probe(standIn, makeWorld(standIn, { leftovers: ["abc123"] })).run).code).toBe("leftover_from_earlier_run");
    const other = makeStandIn();
    expect(probe(other, makeWorld(other, { leftovers: ["abc123"] }), { remove_leftovers: true }).run().verdict.outcome).toBe("ran_but_missed");
  });

  it("refuses when the published image does not hold the repository's file (the hash tie)", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn);
    const other = join(standIn.root, "other.js");
    writeFileSync(other, "module.exports.charge = function charge() { return 1; };\n");
    world.imageFiles.set(`${SERVICE_IMAGE}:/usr/src/app/charge.js`, other);
    const error = refusal(probe(standIn, world).run);
    expect(error.code).toBe("image_not_tied");
    expect(world.calls.some((argv) => argv.includes("up"))).toBe(false);
  });

  it("refuses when a tied test folder differs from the test image", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn);
    const copy = join(standIn.root, "image-cypress");
    mkdirSync(join(copy, "e2e"), { recursive: true });
    writeFileSync(join(copy, "e2e", "checkout.cy.js"), "// changed\n");
    world.imageFiles.set([...world.imageFiles.keys()].find((key) => key.endsWith(":/app/cypress"))!, copy);
    expect(refusal(probe(standIn, world).run).message).toContain("file(s) differ or are missing");
  });

  it("refuses a repository that is not at the profile's commit, and one the profile does not list", () => {
    const standIn = makeStandIn();
    standIn.profile.repositories["svc-pay"].commit = "0".repeat(40);
    expect(refusal(probe(standIn, makeWorld(standIn)).run).code).toBe("invalid_repository");
    const other = makeStandIn();
    expect(refusal(probe(other, makeWorld(other), { repositories: { "svc-pay": other.service.path, "system-tests": other.tests.path, stranger: other.web.path } }).run).message).toContain("stranger is not one of the profile's repositories");
  });

  it("refuses a fault outside the function, a fault that is there twice, and a function that is not there", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn);
    expect(refusal(probe(standIn, world, { fault_edit: { original_text: "nowhere", replacement_text: "x" } }).run).code).toBe("invalid_fault");
    expect(refusal(probe(standIn, world, { fault_edit: { original_text: "request.card", replacement_text: "request.x" } }).run).message).toContain("more than once");
    expect(refusal(probe(standIn, world, { function: "refund" }).run).code).toBe("invalid_target");
    expect(world.outerNetworks).toEqual([]);
    expect(existsSync(join(standIn.root, ".orangepro", "system-runs")) ? readdirSync(join(standIn.root, ".orangepro", "system-runs")) : []).toEqual([]);
  });

  it("refuses, before deploying, a mount whose source the deploy repository does not hold", () => {
    const standIn = makeStandIn();
    const dir = "/opro-run/inputs/repos/system-tests";
    const world = makeWorld(standIn, { webVolumes: [{ type: "bind", source: `${dir}/compose.yaml`, target: "/a" }, { type: "bind", source: `${dir}/config/missing.yml`, target: "/b" }, { type: "bind", source: "/", target: "/hostfs" }] });
    const error = refusal(probe(standIn, world).run);
    expect(error.code).toBe("missing_mount_source");
    expect(error.message).toContain("web: config/missing.yml");
    expect(error.message).not.toContain("compose.yaml,");
    expect(world.calls.some((argv) => argv.includes("up"))).toBe(false);
  });

  it("refuses a profile whose service would start with no pinned image", () => {
    const standIn = makeStandIn();
    delete standIn.profile.images.web;
    expect(refusal(probe(standIn, makeWorld(standIn)).run).code).toBe("unknown_service");
  });
});

describe("system-probe: a build from the repository", () => {
  const built = (standIn: StandIn): void => {
    standIn.profile.target.image_mode = "built_from_repository";
    standIn.profile.target.build = { dockerfile: "svc-pay:Dockerfile", context: [{ repository: "svc-pay", from: ".", to: "." }], lockfiles: ["svc-pay:package-lock.json"] };
  };

  it("builds both images in the fetch phase and records the lockfile's hash", () => {
    const standIn = makeStandIn();
    built(standIn);
    const world = makeWorld(standIn);
    const result = probe(standIn, world, { allow_pull: true }).run();
    expect(world.outerNetworks).toEqual(["none", "bridge", "none"]);
    expect(world.networkAtUp).toEqual(["none", "none", "none"]);
    expect(result.record.image.mode).toBe("built_from_repository");
    expect(result.record.image.lockfiles).toHaveLength(1);
    expect(result.verdict.outcome).toBe("ran_but_missed");
  });

  it("refuses the build before the outer container starts when the lockfile is missing or the base image is not pinned (S18)", () => {
    const standIn = makeStandIn();
    built(standIn);
    standIn.profile.target.build.lockfiles = ["svc-pay:yarn.lock"];
    const world = makeWorld(standIn);
    const error = refusal(probe(standIn, world, { allow_pull: true }).run);
    expect(error.code).toBe("unpinned_build");
    expect(error.message).toContain("svc-pay:yarn.lock is missing");
    expect(world.outerNetworks).toEqual([]);
  });

  it("is refused without --allow-pull: it needs the network", () => {
    const standIn = makeStandIn();
    built(standIn);
    expect(refusal(probe(standIn, makeWorld(standIn)).run).code).toBe("images_missing");
  });
});

describe("system-probe: small parts", () => {
  it("reads compose ps in both shapes and judges readiness", () => {
    const lines = '{"Service":"a","State":"running","Health":"healthy","ExitCode":0}\n{"Service":"init","State":"exited","Health":"","ExitCode":0}';
    expect(systemReady(parseComposePs(lines), ["a"])).toBe(true);
    expect(systemReady(parseComposePs('[{"Service":"a","State":"running","Health":"starting","ExitCode":0}]'), ["a"])).toBe(false);
    expect(systemReady(parseComposePs('[{"Service":"a","State":"exited","Health":"","ExitCode":1}]'), [])).toBe(false);
    expect(systemReady(parseComposePs(lines), ["b"])).toBe(false);
    expect(systemReady(parseComposePs(""), [])).toBe(false);
  });

  it("starts the named services and what they depend on", () => {
    const config = { services: { a: { depends_on: { b: {} } }, b: { depends_on: ["c"] }, c: {}, d: {} } };
    expect(startedServices(config, ["a"])).toEqual(["a", "b", "c"]);
    expect(startedServices(config, undefined)).toEqual(["a", "b", "c", "d"]);
    expect(startedServices(null, undefined)).toBeNull();
  });

  it("writes an override that pins every image and adds only the marker, the results folder and the profile's variables", () => {
    const standIn = makeStandIn();
    const profile = readSystemProfile(standIn.profileBytes());
    const override = overrideFor(profile, ["pay", "web"], "fault", "opro-system-target:x-fault") as { services: Record<string, Record<string, unknown>> };
    expect(Object.keys(override.services).sort()).toEqual(["e2e", "pay", "web"]);
    expect(override.services.pay).toEqual({ image: "opro-system-target:x-fault", pull_policy: "never", environment: { [SYSTEM_MARK_ENV]: "/opro-mark" }, volumes: ["/opro-run/runs/fault/mark:/opro-mark"] });
    expect(override.services.web).toEqual({ image: profile.images.web, pull_policy: "never", environment: { AUTOSTART: "false" } });
    expect(override.services.e2e!.volumes).toEqual(["/opro-run/runs/fault/tests:/results"]);
    expect(JSON.stringify(override)).not.toContain("docker.sock");
  });

  it("copies the repositories into the run folder instead of mounting them", () => {
    const standIn = makeStandIn();
    const { host, run } = probe(standIn, makeWorld(standIn));
    const result = run();
    expect(host.request!.runDir).toBe(result.run_dir);
    expect(readFileSync(join(result.run_dir, "inputs", "repos", "svc-pay", "charge.js"), "utf8")).toContain("module.exports.charge");
    expect(readFileSync(join(result.run_dir, "inputs", "target", "fault", "charge.js"), "utf8")).toContain("if (valid)");
    expect(readFileSync(join(result.run_dir, "inputs", "target", "original", "charge.js"), "utf8")).toContain(SYSTEM_MARK_ENV);
  });
});

describe("system-probe: a Python target", () => {
  const SERVER_PY = `"""Recommends items."""
import os


def use_cache(flag_name):
    client = os.environ
    return client.get(flag_name, "") == "on"


if __name__ == "__main__":
    print(use_cache("itemCache"))
`;
  const EDIT = { original_text: 'return client.get(flag_name, "") == "on"', replacement_text: 'return not client.get(flag_name, "") == "on"' };
  const py = (over: Partial<SystemProbeOptions> = {}) => ({ file: "server.py", function: "use_cache", fault_edit: EDIT, expected_behavior: "The cache is used only when its flag is on.", ...over });

  beforeAll(async () => {
    await preloadTreeSitter(["python"]);
  });

  it("ran but missed: the Python function ran with the fault and every test still passed; the run holds marked Python files", () => {
    const standIn = makeStandIn({ "server.py": SERVER_PY });
    const result = probe(standIn, makeWorld(standIn), py()).run();
    expect(result.verdict.outcome).toBe("ran_but_missed");
    expect(result.verdict.reach).toBe("ran");
    const original = readFileSync(join(result.run_dir, "inputs", "target", "original", "server.py"), "utf8");
    const fault = readFileSync(join(result.run_dir, "inputs", "target", "fault", "server.py"), "utf8");
    expect(original).toContain('"/loaded", o.O_WRONLY | o.O_CREAT');
    expect(original).toContain('        (lambda o: o.environ.get("OPRO_SYSTEM_MARK") and o.close(o.open(o.environ["OPRO_SYSTEM_MARK"] + "/ran"');
    expect(original).not.toContain("return not client");
    expect(fault).toContain("    return not client.get(flag_name");
    expect(readFileSync(join(result.run_dir, "diagnostic-fault.patch"), "utf8")).toContain('+    return not client.get(flag_name, "") == "on"');
  });

  it("caught: a test fails at its assertion on the Python fault", () => {
    const standIn = makeStandIn({ "server.py": SERVER_PY });
    const world = makeWorld(standIn, { testRun: ({ faulted }) => ({ documents: [faulted ? failing("AssertionError", "expected 3 to equal 4") : junit([{ suite: "checkout", name: "places an order" }])], functionRuns: true }) });
    expect(probe(standIn, world, py()).run().verdict.outcome).toBe("caught");
  });

  it("refuses a built-in operator on a Python file, and says what to give", () => {
    const standIn = makeStandIn({ "server.py": SERVER_PY });
    const e = refusal(() => probe(standIn, makeWorld(standIn), py({ fault: "negation_removal@10", fault_edit: undefined })).run());
    expect(e.code).toBe("invalid_fault");
    expect(e.message).toContain("--fault-edit");
  });

  it("refuses a function that is not in the file, and an edit that does not parse", () => {
    const standIn = makeStandIn({ "server.py": SERVER_PY });
    expect(refusal(() => probe(standIn, makeWorld(standIn), py({ function: "missing" })).run()).code).toBe("invalid_target");
    expect(refusal(() => probe(standIn, makeWorld(standIn), py({ fault_edit: { original_text: '== "on"', replacement_text: '== "on' } })).run()).code).toBe("invalid_fault");
  });

  it("can't tell, never caught: the service loaded the original and not the faulted Python file", () => {
    const standIn = makeStandIn({ "server.py": SERVER_PY });
    const world = makeWorld(standIn, {
      markerWorksIn: (run) => run !== "fault",
      testRun: ({ faulted }) => ({ documents: [faulted ? failing("AssertionError", "expected 500 to equal 200") : junit([{ suite: "checkout", name: "places an order" }])], functionRuns: true })
    });
    const result = probe(standIn, world, py()).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.verdict.reasons.join(" ")).toContain("may not be valid Python");
  });

  it("the same marker loss on a JavaScript target is judged as before", () => {
    const standIn = makeStandIn();
    const world = makeWorld(standIn, {
      markerWorksIn: (run) => run !== "fault",
      testRun: ({ faulted }) => ({ documents: [faulted ? failing("AssertionError", "expected 500 to equal 200") : junit([{ suite: "checkout", name: "places an order" }])], functionRuns: true })
    });
    expect(probe(standIn, world).run().verdict.outcome).toBe("caught");
  });

  it("can't tell, never caught: a test fails on the Python fault, the file is loaded only on demand, and the function did not run with the fault", () => {
    const standIn = makeStandIn({ "server.py": SERVER_PY });
    const world = makeWorld(standIn, {
      markerWorksIn: () => false,
      testRun: ({ faulted }) => ({ documents: [faulted ? failing("AssertionError", "expected 500 to equal 200") : junit([{ suite: "checkout", name: "places an order" }])], functionRuns: !faulted })
    });
    const result = probe(standIn, world, py()).run();
    expect(result.verdict.outcome).toBe("cant_tell");
    expect(result.verdict.caught_by).toEqual([]);
    expect(result.verdict.reasons.join(" ")).toContain("did not run with the fault");
  });

  it("refuses a Python fault that turns the function's first statement into a documentation string", () => {
    const standIn = makeStandIn({ "server.py": SERVER_PY });
    const e = refusal(() => probe(standIn, makeWorld(standIn), py({ fault_edit: { original_text: "client = os.environ", replacement_text: '"now a doc"' } })).run());
    expect(e.code).toBe("invalid_fault");
  });
});
