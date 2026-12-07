// Checks made before an image is built from a repository in the fetch phase (the only phase
// with a network). A build may install dependencies only from a lockfile that pins them, and
// may start only from base images pinned by digest. Anything else is refused before the build.

/** Why this lockfile does not pin what it installs; empty when it does. `bytes` is null when the file is missing. */
export function lockfileProblems(path: string, bytes: Buffer | null): string[] {
  const name = path.split(/[/:]/).pop() ?? path;
  if (bytes === null) return [`${path} is missing.`];
  if (bytes.length === 0) return [`${path} is empty.`];
  const text = bytes.toString("utf8");
  if (name === "package-lock.json" || name === "npm-shrinkwrap.json") {
    let lock: { lockfileVersion?: unknown; packages?: Record<string, { resolved?: unknown; integrity?: unknown; link?: unknown }> };
    try {
      lock = JSON.parse(text);
    } catch {
      return [`${path} is not valid JSON.`];
    }
    if (typeof lock.lockfileVersion !== "number" || lock.lockfileVersion < 2 || typeof lock.packages !== "object" || lock.packages === null) return [`${path} is not a version 2 or 3 npm lockfile.`];
    const loose = Object.entries(lock.packages).filter(([key, entry]) => key !== "" && key.includes("node_modules/") && entry.link !== true && typeof entry.resolved === "string" && /^https?:/.test(entry.resolved) && typeof entry.integrity !== "string");
    return loose.length > 0 ? [`${path} has ${loose.length} package(s) with no integrity hash (first: ${loose[0]![0]}).`] : [];
  }
  if (/^requirements[\w.-]*\.txt$/.test(name)) {
    const loose = text
      .split("\n")
      .map((line) => line.replace(/\s+#.*$/, "").trim())
      .filter((line) => line !== "" && !line.startsWith("#") && !line.startsWith("--hash") && !/^(-r|-c|--requirement|--constraint|--index-url|--extra-index-url|-i|--find-links|-f|--no-binary|--only-binary|--require-hashes)\b/.test(line))
      .filter((line) => !/^[A-Za-z0-9][A-Za-z0-9._-]*(\[[^\]]*\])?\s*==\s*[^\s;*]+(\s*;.*)?(\s*\\)?$/.test(line) && !/@\s*\S+#sha256=[0-9a-f]{64}/.test(line));
    return loose.length > 0 ? [`${path} has ${loose.length} requirement(s) not pinned to one version (first: ${loose[0]}).`] : [];
  }
  // Lockfiles whose format already pins every entry by version and hash: being there, and not empty, is the check.
  if (["yarn.lock", "pnpm-lock.yaml", "go.sum", "Cargo.lock", "poetry.lock", "uv.lock", "Gemfile.lock", "composer.lock", "packages.lock.json", "mix.lock", "gradle.lockfile"].includes(name)) return [];
  return [`${path} is not a lockfile OrangePro knows how to check.`];
}

/** Base images a Dockerfile starts from that are not pinned by digest. A stage name, or `scratch`, is not an image. */
export function unpinnedBases(dockerfile: string): string[] {
  const stages = new Set<string>();
  const loose: string[] = [];
  for (const raw of dockerfile.replace(/\\\r?\n/g, " ").split("\n")) {
    const match = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(raw);
    if (!match) continue;
    const ref = match[1]!;
    if (ref !== "scratch" && !stages.has(ref.toLowerCase()) && !/@sha256:[0-9a-f]{64}$/.test(ref)) loose.push(ref);
    if (match[2]) stages.add(match[2].toLowerCase());
  }
  return loose;
}
