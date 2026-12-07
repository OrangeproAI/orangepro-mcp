import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { assertMountablePath, dockerImageEnsurer, resolveDocker, type ImageCheck } from "../boundary.js";
import { isStaticOnly, STATIC_ONLY_REFUSAL } from "../staticOnly.js";

// The outer container of a system-level proof run. A whole system (many services, started by
// compose) runs inside ONE container that holds its own Docker daemon; every service is a
// container of that inner daemon. The host's daemon only ever sees the outer container.
//
// What the outer container gets from the host, and nothing else:
//   - one folder: the run folder, made new for this run (inputs are copied into it first);
//   - one Docker volume (not a host folder) that keeps the inner daemon's images between runs;
//   - a network only in the fetch phase (image pulls and pinned installs); none while the
//     system or its tests run.
// It is privileged, because a Docker daemon inside a container needs that. The rules above are
// what limit it, so they are checked twice: on the command line before the container starts
// (`outerArgsProblems`), and on what Docker reports once it runs (`outerReadbackProblems`).

export const RUN_MOUNT = "/opro-run";
export const STORE_MOUNT = "/var/lib/docker";
/** A file the run creates in its own folder before anything is mounted: only a folder holding it is ever mounted. */
export const RUN_FOLDER_MARK = ".opro-system-run";
export const DEFAULT_STORE_VOLUME = "opro-system-images";

export type OuterNetwork = "none" | "bridge";

export interface OuterRequest {
  image: string;
  platform: string;
  memory: string;
  cpus: string;
  command: string[];
  /** Host path of the run folder. */
  runDir: string;
  storeVolume: string;
  network: OuterNetwork;
}

/** The only variables the outer container is given. Nothing is copied from the shell. */
export const OUTER_ENV: Readonly<Record<string, string>> = { DOCKER_TLS_CERTDIR: "" };

export function outerRunArgs(name: string, request: OuterRequest, forRecord = false): string[] {
  const args = [
    "run",
    "--detach",
    "--rm",
    "--name",
    forRecord ? "<name>" : name,
    "--privileged",
    "--platform",
    request.platform,
    "--pull",
    "never",
    "--memory",
    request.memory,
    "--memory-swap",
    request.memory,
    "--cpus",
    request.cpus,
    "--hostname",
    "opro-system",
    "--network",
    request.network
  ];
  for (const [key, value] of Object.entries(OUTER_ENV)) args.push("--env", `${key}=${value}`);
  args.push("--mount", `type=bind,src=${forRecord ? "<run>" : request.runDir},dst=${RUN_MOUNT}`);
  args.push("--mount", `type=volume,src=${request.storeVolume},dst=${STORE_MOUNT}`);
  return [...args, request.image, ...request.command];
}

const VOLUME_NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

/** Why this folder may not be mounted; empty when it may. */
export function runFolderProblems(runDir: string, home: string = homedir()): string[] {
  const problems: string[] = [];
  let real: string;
  try {
    real = realpathSync(runDir);
  } catch {
    return [`the run folder ${runDir} does not exist.`];
  }
  if (real !== runDir) problems.push("the run folder is not given by its real path (a link stands in its way).");
  if (!lstatSync(real).isDirectory()) problems.push("the run folder is not a folder.");
  try {
    assertMountablePath(real);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  if (!existsSync(join(real, RUN_FOLDER_MARK))) problems.push(`the folder is not a run folder OrangePro made (it has no ${RUN_FOLDER_MARK}).`);
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {
    // An unreadable home folder cannot be an ancestor we mount by mistake; the other checks still hold.
  }
  const under = (child: string, parent: string): boolean => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  if (real === sep || under(realHome, real)) problems.push("the run folder is a home folder or holds one.");
  return problems;
}

// Flags that would hand the outer container something of the host beyond the two mounts.
const FORBIDDEN_FLAGS = new Set(["-v", "--volume", "--volumes-from", "--device", "--pid", "--ipc", "--uts", "--userns", "--cgroupns", "-p", "--publish", "-P", "--publish-all", "--env-file", "--add-host", "--cap-add", "--security-opt", "--group-add", "--link", "--dns"]);

/**
 * Checks the command line itself, whatever built it. Empty means it may run. Anything else is a
 * refusal: the container is not started.
 */
export function outerArgsProblems(argv: string[], request: OuterRequest): string[] {
  const problems: string[] = [];
  const at = argv.indexOf(request.image);
  const flags = at < 0 ? argv : argv.slice(0, at);
  if (at < 0) problems.push("the command line does not name the profile's outer image.");
  const mounts: string[] = [];
  const envNames: string[] = [];
  let network: string | null = null;
  for (let i = 0; i < flags.length; i++) {
    const token = flags[i]!;
    const [flag, inline] = token.startsWith("--") && token.includes("=") ? [token.slice(0, token.indexOf("=")), token.slice(token.indexOf("=") + 1)] : [token, undefined];
    const value = inline ?? flags[i + 1];
    if (FORBIDDEN_FLAGS.has(flag)) problems.push(`${flag} is never passed to the outer container.`);
    if (flag === "--mount" && value !== undefined) mounts.push(value);
    if ((flag === "--env" || flag === "-e") && value !== undefined) envNames.push(value.split("=")[0]!);
    if ((flag === "--network" || flag === "--net") && value !== undefined) network = value;
  }
  // Only what comes before the image is given to Docker on the host. What comes after is the command run inside
  // the outer container, where the inner daemon's own socket path may be named.
  for (const token of flags) {
    if (/docker\.sock|containerd\.sock|podman\.sock/i.test(token)) problems.push("a container-runtime socket is named among the host's options; the host's socket is never mounted.");
  }
  const expected = [`type=bind,src=${request.runDir},dst=${RUN_MOUNT}`, `type=volume,src=${request.storeVolume},dst=${STORE_MOUNT}`];
  if (mounts.length !== expected.length || mounts.some((mount, i) => mount !== expected[i])) {
    problems.push(`the mounts are not exactly the run folder and the image store volume (${mounts.length} mount(s) given).`);
  }
  if (!VOLUME_NAME.test(request.storeVolume)) problems.push("the image store must be a named Docker volume, not a path.");
  if (network !== "none" && network !== "bridge") problems.push(`the network is ${network ?? "not set"}; only none or bridge is allowed.`);
  if (network !== request.network) problems.push(`the network on the command line (${network ?? "not set"}) is not the phase's (${request.network}).`);
  const strangers = envNames.filter((key) => !Object.prototype.hasOwnProperty.call(OUTER_ENV, key));
  if (strangers.length > 0) problems.push(`variables outside the allow-list are passed: ${strangers.join(", ")}.`);
  problems.push(...runFolderProblems(request.runDir));
  return [...new Set(problems)];
}

/**
 * Compares what Docker reports about the running outer container with what was asked. Empty
 * means the mounts are exactly the run folder and the store volume, and the network is the
 * phase's. Checked before anything is deployed.
 */
export function outerReadbackProblems(inspected: unknown, request: OuterRequest): string[] {
  const one = Array.isArray(inspected) ? inspected[0] : inspected;
  if (typeof one !== "object" || one === null) return ["Docker reported nothing about the outer container."];
  const c = one as { Mounts?: unknown; HostConfig?: { NetworkMode?: unknown; Binds?: unknown; PidMode?: unknown; VolumesFrom?: unknown } };
  const problems: string[] = [];
  const mounts = Array.isArray(c.Mounts) ? (c.Mounts as Array<Record<string, unknown>>) : null;
  if (!mounts) return ["Docker reported no mount list for the outer container."];
  const binds = mounts.filter((mount) => mount.Type === "bind");
  const volumes = mounts.filter((mount) => mount.Type === "volume");
  if (mounts.length !== 2 || binds.length !== 1 || volumes.length !== 1) {
    problems.push(`the outer container has ${mounts.length} mount(s): ${mounts.map((mount) => `${String(mount.Type)} ${String(mount.Source ?? mount.Name)} -> ${String(mount.Destination)}`).join("; ")}. Expected the run folder and the image store volume only.`);
  }
  const bind = binds[0];
  if (bind) {
    const source = String(bind.Source ?? "");
    // Docker Desktop may report the folder under its own prefix (/host_mnt/…); the path must still end in the run folder.
    if (!(source === request.runDir || source.endsWith(request.runDir))) problems.push(`the bound folder is ${source}, not the run folder.`);
    if (bind.Destination !== RUN_MOUNT) problems.push(`the run folder is mounted at ${String(bind.Destination)}, not ${RUN_MOUNT}.`);
  }
  const volume = volumes[0];
  if (volume && (volume.Name !== request.storeVolume || volume.Destination !== STORE_MOUNT)) problems.push(`the volume is ${String(volume.Name)} at ${String(volume.Destination)}, not ${request.storeVolume} at ${STORE_MOUNT}.`);
  for (const mount of mounts) {
    if (/\.sock$/.test(String(mount.Source ?? "")) || /\.sock$/.test(String(mount.Destination ?? ""))) problems.push("a socket is mounted into the outer container.");
  }
  const host = c.HostConfig ?? {};
  if (host.NetworkMode !== request.network) problems.push(`the outer container's network is ${String(host.NetworkMode)}, not ${request.network}.`);
  if (typeof host.PidMode === "string" && host.PidMode !== "") problems.push(`the outer container shares a process namespace (${host.PidMode}).`);
  if (Array.isArray(host.VolumesFrom) && host.VolumesFrom.length > 0) problems.push("the outer container takes volumes from another container.");
  return problems;
}

export interface ExecResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type StartOuter = { ok: true; name: string; argv: string[] } | { ok: false; refused: string[]; argv: string[] } | { ok: false; detail: string; argv: string[] };

/** Everything the run does on the host's daemon. Injectable, so tests need no Docker. */
export interface SystemHost {
  /** Makes sure the outer image is on the host's daemon; pulls it (by digest) only when `allowPull`. */
  ensureOuterImage(image: string, platform: string, allowPull: boolean, deadlineMs: number): ImageCheck;
  startOuter(request: OuterRequest): StartOuter;
  inspectOuter(name: string): unknown;
  /** Runs one command inside the outer container. */
  exec(name: string, argv: string[], deadlineMs: number): ExecResult;
  /** Stops and removes the outer container; false when Docker cannot confirm it is gone. */
  stopOuter(name: string): boolean;
}

/** The real host: the docker client, found on a trusted PATH. */
export function dockerSystemHost(dockerBin: string | null = resolveDocker()): SystemHost {
  const missing = "docker was not found on a trusted PATH (set ORANGEPRO_DOCKER to its absolute path).";
  const run = (args: string[], deadlineMs: number): ExecResult => {
    const started = Date.now();
    if (!dockerBin) return { exitCode: null, timedOut: false, stdout: "", stderr: missing, durationMs: 0 };
    const child = spawnSync(dockerBin, args, { encoding: "utf8", timeout: Math.max(1, deadlineMs), killSignal: "SIGKILL", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    const code = (child.error as NodeJS.ErrnoException | undefined)?.code;
    return { exitCode: child.status, timedOut: code === "ETIMEDOUT", stdout: child.stdout ?? "", stderr: code && code !== "ETIMEDOUT" ? `${child.stderr ?? ""}${code}` : (child.stderr ?? ""), durationMs: Date.now() - started };
  };
  return {
    ensureOuterImage(image, platform, allowPull, deadlineMs) {
      if (allowPull) return dockerImageEnsurer(dockerBin)(image, platform, deadlineMs);
      const base = { image, platform, present_before: false, pulled: false, present: false, exit_code: null, duration_ms: 0 };
      if (!dockerBin) return { ...base, detail: missing };
      const present = run(["image", "inspect", "--format", "{{.Id}}", image], 30_000).exitCode === 0;
      return { ...base, present_before: present, present, detail: present ? null : `${image} is not on this machine, and this run may not pull (pass --allow-pull).` };
    },
    startOuter(request) {
      const name = `opro-system-${process.pid}-${randomBytes(4).toString("hex")}`;
      const argv = outerRunArgs(name, request);
      const recorded = ["docker", ...outerRunArgs(name, request, true)];
      // Item 34 backstop: the outer container runs a repository's code.
      if (isStaticOnly()) return { ok: false, detail: STATIC_ONLY_REFUSAL, argv: recorded };
      const refused = outerArgsProblems(argv, request);
      if (refused.length > 0) return { ok: false, refused, argv: recorded };
      const started = run(argv, 120_000);
      if (started.exitCode !== 0) return { ok: false, detail: (started.stderr || "docker run failed").trim().split("\n")[0]!, argv: recorded };
      return { ok: true, name, argv: recorded };
    },
    inspectOuter(name) {
      const result = run(["inspect", "--type", "container", name], 30_000);
      if (result.exitCode !== 0) return null;
      try {
        return JSON.parse(result.stdout);
      } catch {
        return null;
      }
    },
    exec(name, argv, deadlineMs) {
      return run(["exec", name, ...argv], deadlineMs);
    },
    stopOuter(name) {
      if (!dockerBin) return false;
      run(["kill", name], 30_000);
      for (let attempt = 0; attempt < 10; attempt++) {
        run(["rm", "-f", name], 30_000);
        if (run(["inspect", "--type", "container", name], 30_000).exitCode !== 0) return true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
      return false;
    }
  };
}
