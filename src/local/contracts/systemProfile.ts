// The system profile: what one system-level proof run deploys and tests. A system is several
// repositories (one per service, and one that holds the system tests and what deploys them),
// started together by compose files inside one outer container. The profile names the
// repositories and their commits, every image by digest, the service a fault goes into, and
// the tests. It holds no host path and no secret: repositories are given on the command line
// and copied into the run folder.

export const SYSTEM_PROFILE_VERSION = "orangepro.system_profile.v1" as const;

export const IMAGE_MODES = ["layer_over_published", "built_from_repository"] as const;
export type ImageMode = (typeof IMAGE_MODES)[number];

export const RESULT_FLAVORS = ["cypress", "pytest"] as const;
export type ResultFlavor = (typeof RESULT_FLAVORS)[number];

export interface SystemProfile {
  version: typeof SYSTEM_PROFILE_VERSION;
  name: string;
  /** Repository id → the commit it must be checked out at. */
  repositories: Record<string, { commit: string }>;
  outer: {
    /** The outer container's image, pinned by digest: one that holds a Docker daemon, its client and compose. */
    image: string;
    platform: string;
    memory: string;
    cpus: string;
    /** What starts the inner daemon. */
    command: string[];
  };
  deploy: {
    /** The repository that holds the compose files. */
    repository: string;
    compose_files: string[];
    env_file?: string;
    /** The services `up` starts; omitted, compose decides. */
    services?: string[];
    /** Variables added to a service for the run (for example, to keep a load generator idle). */
    environment?: Record<string, Record<string, string>>;
    health_deadline_seconds: number;
  };
  /** Compose service → its image, pinned by digest. Every service that starts is here. */
  images: Record<string, string>;
  target: {
    service: string;
    repository: string;
    image_mode: ImageMode;
    /** The folder inside the image that holds the repository's files. */
    source_root: string;
    build?: {
      /** `<repository>:<path>` of the Dockerfile, unchanged. */
      dockerfile: string;
      /** How the build folder is assembled: repository folders copied to places in it. */
      context: Array<{ repository: string; from: string; to: string }>;
      /** `<repository>:<path>` of every lockfile a dependency install reads. */
      lockfiles: string[];
    };
  };
  tests: {
    service: string;
    repository: string;
    /** Arguments after the service's entry point. */
    command: string[];
    /** How chosen test files are passed: one flag, the files joined by the separator. */
    select?: { flag: string; separator: string };
    results: { format: "junit"; flavor: ResultFlavor; dir: string };
    deadline_seconds: number;
  };
  /** A repository folder that must be found, byte for byte, inside a service's published image. */
  ties: Array<{ service: string; repository: string; repository_path: string; image_path: string }>;
  /** A service whose image holds Node: the isolation probe runs in a container of it, on the system's network. */
  isolation_probe?: { service: string };
  limits: { stage_deadline_seconds: number; session_deadline_seconds: number };
}

export class SystemProfileRefusal extends Error {
  constructor(message: string) {
    super(`system profile: ${message}`);
    this.name = "SystemProfileRefusal";
  }
}

const DIGEST_REF = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_PART = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|AUTH|CREDENTIAL|CREDENTIALS|COOKIE)(?:_|$)/i;
const SIZE = /^[1-9]\d*[mg]$/;
const CPUS = /^[1-9]\d*(?:\.\d+)?$|^0\.\d*[1-9]\d*$/;

/** A path inside a repository: relative, no `..`, no leading dash, forward slashes. */
export function insideRepository(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !value.startsWith("/") && !value.startsWith("-") && !value.includes("\\") && !value.split("/").some((part) => part === ".." || part === "");
}

/** An absolute path inside an image, with no `..`. */
function imagePath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && value.length > 1 && !value.split("/").includes("..") && !/[\s,"']/.test(value);
}

export function isDigestRef(value: unknown): value is string {
  return typeof value === "string" && DIGEST_REF.test(value);
}

/** `<repository>:<path>`. */
export function splitRepositoryPath(value: string): { repository: string; path: string } | null {
  const at = value.indexOf(":");
  if (at <= 0) return null;
  const repository = value.slice(0, at);
  const path = value.slice(at + 1);
  return NAME.test(repository) && insideRepository(path) ? { repository, path } : null;
}

/**
 * Reads and checks a profile. Refuses, by name, anything it does not know or cannot hold to:
 * an unknown field (so nothing can ask for a mount, a socket or the host's own daemon), an
 * image that is not pinned by digest, a path that leaves its repository, a secret-looking variable.
 */
export function readSystemProfile(bytes: Uint8Array): SystemProfile {
  const refuse = (message: string): never => {
    throw new SystemProfileRefusal(message);
  };
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return refuse("not valid JSON.");
  }
  const obj = (v: unknown, where: string, known: string[], required: string[] = known): Record<string, unknown> => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return refuse(`${where} must be an object.`);
    const o = v as Record<string, unknown>;
    const unknown = Object.keys(o).filter((key) => !known.includes(key));
    if (unknown.length > 0) refuse(`${where} has unknown field(s): ${unknown.join(", ")}.`);
    const missing = required.filter((key) => o[key] === undefined);
    if (missing.length > 0) refuse(`${where} is missing: ${missing.join(", ")}.`);
    return o;
  };
  const str = (v: unknown, where: string): string => (typeof v === "string" && v.trim() !== "" ? v : refuse(`${where} must be a non-empty string.`));
  const name = (v: unknown, where: string): string => (typeof v === "string" && NAME.test(v) ? v : refuse(`${where} must be a plain name (letters, digits, dot, dash, underscore).`));
  const strings = (v: unknown, where: string, min = 0): string[] => {
    if (!Array.isArray(v) || v.length < min || v.some((item) => typeof item !== "string" || item === "")) return refuse(`${where} must be a list of ${min > 0 ? "at least " + min + " " : ""}non-empty strings.`);
    return v as string[];
  };
  const seconds = (v: unknown, where: string): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 86_400 ? v : refuse(`${where} must be a whole number of seconds, 1 to 86400.`));
  const repoPath = (v: unknown, where: string): string => (insideRepository(v) ? v : refuse(`${where} must be a path inside its repository.`));
  const variables = (v: unknown, where: string): Record<string, string> => {
    const o = obj(v, where, Object.keys((v as object) ?? {}), []);
    for (const [key, val] of Object.entries(o)) {
      if (!ENV_NAME.test(key)) refuse(`${where}: ${key} is not a variable name.`);
      if (SECRET_PART.test(key)) refuse(`${where}: ${key} looks like a secret; a profile holds none.`);
      if (typeof val !== "string" || /[\n\r\0]/.test(val)) refuse(`${where}: ${key} must be a one-line string.`);
    }
    return o as Record<string, string>;
  };

  const p = obj(value, "the profile", ["version", "name", "repositories", "outer", "deploy", "images", "target", "tests", "ties", "isolation_probe", "limits"], ["version", "name", "repositories", "outer", "deploy", "images", "target", "tests", "ties", "limits"]);
  if (p.version !== SYSTEM_PROFILE_VERSION) refuse(`version must be ${SYSTEM_PROFILE_VERSION}.`);
  const profileName = name(p.name, "name");

  const reposIn = obj(p.repositories, "repositories", Object.keys((p.repositories as object) ?? {}), []);
  const repositories: SystemProfile["repositories"] = {};
  for (const [id, v] of Object.entries(reposIn)) {
    name(id, `repositories: ${JSON.stringify(id)}`);
    const r = obj(v, `repositories.${id}`, ["commit"]);
    if (typeof r.commit !== "string" || !/^[0-9a-f]{40}$/.test(r.commit)) refuse(`repositories.${id}.commit must be a full 40-character commit id.`);
    repositories[id] = { commit: r.commit as string };
  }
  if (Object.keys(repositories).length === 0) refuse("repositories names no repository.");
  const knownRepo = (v: unknown, where: string): string => {
    const id = name(v, where);
    if (!Object.prototype.hasOwnProperty.call(repositories, id)) refuse(`${where}: ${id} is not one of the profile's repositories.`);
    return id;
  };

  const o = obj(p.outer, "outer", ["image", "platform", "memory", "cpus", "command"]);
  if (!isDigestRef(o.image)) refuse("outer.image must be pinned by digest (name@sha256:…).");
  if (typeof o.platform !== "string" || !/^linux\/(amd64|arm64)$/.test(o.platform)) refuse("outer.platform must be linux/amd64 or linux/arm64.");
  if (typeof o.memory !== "string" || !SIZE.test(o.memory)) refuse("outer.memory must look like 6g or 4096m.");
  if (typeof o.cpus !== "string" || !CPUS.test(o.cpus)) refuse("outer.cpus must be a positive number.");
  const outerCommand = strings(o.command, "outer.command", 1);

  const d = obj(p.deploy, "deploy", ["repository", "compose_files", "env_file", "services", "environment", "health_deadline_seconds"], ["repository", "compose_files", "health_deadline_seconds"]);
  const composeFiles = strings(d.compose_files, "deploy.compose_files", 1).map((file, i) => repoPath(file, `deploy.compose_files[${i}]`));
  const deployEnvironment: Record<string, Record<string, string>> = {};
  if (d.environment !== undefined) {
    const e = obj(d.environment, "deploy.environment", Object.keys((d.environment as object) ?? {}), []);
    for (const [service, vars] of Object.entries(e)) deployEnvironment[name(service, `deploy.environment: ${JSON.stringify(service)}`)] = variables(vars, `deploy.environment.${service}`);
  }

  const imagesIn = obj(p.images, "images", Object.keys((p.images as object) ?? {}), []);
  const images: Record<string, string> = {};
  for (const [service, ref] of Object.entries(imagesIn)) {
    name(service, `images: ${JSON.stringify(service)}`);
    if (!isDigestRef(ref)) refuse(`images.${service} must be pinned by digest (name@sha256:…).`);
    images[service] = ref as string;
  }
  const knownService = (v: unknown, where: string): string => {
    const service = name(v, where);
    if (!Object.prototype.hasOwnProperty.call(images, service)) refuse(`${where}: ${service} has no image in the profile's images.`);
    return service;
  };

  const t = obj(p.target, "target", ["service", "repository", "image_mode", "source_root", "build"], ["service", "repository", "image_mode", "source_root"]);
  if (!(IMAGE_MODES as readonly unknown[]).includes(t.image_mode)) refuse(`target.image_mode must be one of: ${IMAGE_MODES.join(", ")}.`);
  if (!imagePath(t.source_root)) refuse("target.source_root must be an absolute folder inside the image.");
  let build: SystemProfile["target"]["build"];
  if (t.image_mode === "built_from_repository") {
    const b = obj(t.build, "target.build", ["dockerfile", "context", "lockfiles"]);
    const located = (v: unknown, where: string): string => {
      const parts = typeof v === "string" ? splitRepositoryPath(v) : null;
      if (!parts) return refuse(`${where} must be <repository>:<path>.`);
      knownRepo(parts.repository, where);
      return v as string;
    };
    if (!Array.isArray(b.context) || b.context.length === 0) refuse("target.build.context must list at least one folder.");
    const context = (b.context as unknown[]).map((entry, i) => {
      const c = obj(entry, `target.build.context[${i}]`, ["repository", "from", "to"]);
      const from = c.from === "." ? "." : repoPath(c.from, `target.build.context[${i}].from`);
      const to = c.to === "." ? "." : repoPath(c.to, `target.build.context[${i}].to`);
      return { repository: knownRepo(c.repository, `target.build.context[${i}].repository`), from, to };
    });
    build = { dockerfile: located(b.dockerfile, "target.build.dockerfile"), context, lockfiles: strings(b.lockfiles, "target.build.lockfiles").map((entry, i) => located(entry, `target.build.lockfiles[${i}]`)) };
  } else if (t.build !== undefined) {
    refuse("target.build is only for image_mode built_from_repository.");
  }

  const ts = obj(p.tests, "tests", ["service", "repository", "command", "select", "results", "deadline_seconds"], ["service", "repository", "command", "results", "deadline_seconds"]);
  const res = obj(ts.results, "tests.results", ["format", "flavor", "dir"]);
  if (res.format !== "junit") refuse("tests.results.format must be junit.");
  if (!(RESULT_FLAVORS as readonly unknown[]).includes(res.flavor)) refuse(`tests.results.flavor must be one of: ${RESULT_FLAVORS.join(", ")}.`);
  if (!imagePath(res.dir)) refuse("tests.results.dir must be an absolute folder inside the test container.");
  let select: SystemProfile["tests"]["select"];
  if (ts.select !== undefined) {
    const s = obj(ts.select, "tests.select", ["flag", "separator"]);
    if (typeof s.flag !== "string" || !/^--?[A-Za-z][A-Za-z0-9-]*$/.test(s.flag)) refuse("tests.select.flag must be one flag, such as --spec.");
    if (typeof s.separator !== "string" || s.separator.length !== 1) refuse("tests.select.separator must be one character.");
    select = { flag: s.flag as string, separator: s.separator as string };
  }

  if (!Array.isArray(p.ties)) refuse("ties must be a list.");
  const ties = (p.ties as unknown[]).map((entry, i) => {
    const tie = obj(entry, `ties[${i}]`, ["service", "repository", "repository_path", "image_path"]);
    if (!imagePath(tie.image_path)) refuse(`ties[${i}].image_path must be an absolute path inside the image.`);
    return {
      service: knownService(tie.service, `ties[${i}].service`),
      repository: knownRepo(tie.repository, `ties[${i}].repository`),
      repository_path: tie.repository_path === "." ? "." : repoPath(tie.repository_path, `ties[${i}].repository_path`),
      image_path: tie.image_path as string
    };
  });

  const l = obj(p.limits, "limits", ["stage_deadline_seconds", "session_deadline_seconds"]);
  const profile: SystemProfile = {
    version: SYSTEM_PROFILE_VERSION,
    name: profileName,
    repositories,
    outer: { image: o.image as string, platform: o.platform as string, memory: o.memory as string, cpus: o.cpus as string, command: outerCommand },
    deploy: {
      repository: knownRepo(d.repository, "deploy.repository"),
      compose_files: composeFiles,
      ...(d.env_file !== undefined ? { env_file: repoPath(d.env_file, "deploy.env_file") } : {}),
      ...(d.services !== undefined ? { services: strings(d.services, "deploy.services", 1).map((s, i) => name(s, `deploy.services[${i}]`)) } : {}),
      ...(Object.keys(deployEnvironment).length > 0 ? { environment: deployEnvironment } : {}),
      health_deadline_seconds: seconds(d.health_deadline_seconds, "deploy.health_deadline_seconds")
    },
    images,
    target: {
      service: knownService(t.service, "target.service"),
      repository: knownRepo(t.repository, "target.repository"),
      image_mode: t.image_mode as ImageMode,
      source_root: (t.source_root as string).replace(/\/+$/, ""),
      ...(build ? { build } : {})
    },
    tests: {
      service: knownService(ts.service, "tests.service"),
      repository: knownRepo(ts.repository, "tests.repository"),
      command: strings(ts.command, "tests.command"),
      ...(select ? { select } : {}),
      results: { format: "junit", flavor: res.flavor as ResultFlavor, dir: (res.dir as string).replace(/\/+$/, "") },
      deadline_seconds: seconds(ts.deadline_seconds, "tests.deadline_seconds")
    },
    ties,
    ...(p.isolation_probe !== undefined ? { isolation_probe: { service: knownService(obj(p.isolation_probe, "isolation_probe", ["service"]).service, "isolation_probe.service") } } : {}),
    limits: { stage_deadline_seconds: seconds(l.stage_deadline_seconds, "limits.stage_deadline_seconds"), session_deadline_seconds: seconds(l.session_deadline_seconds, "limits.session_deadline_seconds") }
  };
  if (profile.target.service === profile.tests.service) refuse("the target service and the tests service must differ.");
  if (profile.deploy.services?.includes(profile.tests.service)) refuse("deploy.services must not start the tests service; the run starts it.");
  return profile;
}

/** The words every report uses for how the target's image was made. */
export function imageModeLabel(mode: ImageMode, files: string[]): string {
  const named = files.map((file) => `\`${file}\``).join(", ");
  return mode === "layer_over_published" ? `published image + replaced ${named}, hash-tied to the repository` : `built from the repository by its own Dockerfile, with ${named} changed`;
}
