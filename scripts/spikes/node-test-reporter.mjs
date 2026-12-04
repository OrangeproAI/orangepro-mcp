// OrangePro's reporter for `node --test`: a stage of the chain (probe-fault, verify-test, export-tests)
// and the proof script's own runs.
//
// `node --test` runs every test file in a process of its own and this module in the parent, which
// receives the files' events. A test file's process has its own input and output channels: what it
// prints never reaches this file's output, and the key is not in what it is given. The reporter:
//   - reads a key the parent gives only to it, on stdin, once, when it loads (64 hex characters and a
//     newline), before any test file starts; the key is in no argument, variable, mount or file;
//   - at the end of the run writes exactly one frame to stdout,
//     `<<OPRO-FRAME:v1:<hmac>:<base64 report>>>`, signed with that key, and nothing anywhere else.
// This is not unforgeable from inside a test file. Its process runs as the same user as this one, so
// code written for the purpose can read this process's memory through /proc, and a test file's process
// tells the runner its own results over a channel that is not signed. What keeps a new test from doing
// either is verify-test's check of the test's code (candidatePatch.ts).
// The report has the shape the other runners' stage reporters write. A test's full title is its
// suites' names and its own, joined by spaces, built from the order the events arrive in.
import { createHmac } from "node:crypto";
import { readSync, writeFileSync, writeSync } from "node:fs";
import { relative } from "node:path";

function readKey() {
  const buf = Buffer.alloc(65);
  let got = 0;
  try {
    while (got < 65) {
      const n = readSync(0, buf, got, 65 - got, null);
      if (n <= 0) break;
      got += n;
    }
  } catch {
    return null;
  }
  const text = buf.toString("latin1", 0, got);
  return got === 65 && /^[0-9a-f]{64}\n$/.test(text) ? Buffer.from(text.slice(0, 64), "hex") : null;
}

// OrangePro's own stages ask for the signed frame. Without it (the proof script: `prove`, auto-prove)
// the same report goes to the file the caller names, as the other runners' proof reporters do.
const FRAME_MODE = process.env.OPRO_DYNAMIC_PROOF_FRAME === "1";
const KEY = FRAME_MODE ? readKey() : null;

function entry(file, ancestors, title, status, extra) {
  return { ancestorTitles: ancestors, fullName: [...ancestors, title].join(" "), status, title, file, duration: null, failureMessages: [], failureDetails: [], ...extra };
}

function failed(file, ancestors, title, phase, detail) {
  return entry(file, ancestors, title, "failed", { failurePhase: phase, failureMessages: [String(detail.stack ?? detail.message)], failureDetails: [detail] });
}

function plain(value) {
  if (value === undefined) return null;
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  try {
    return JSON.parse(JSON.stringify(value)) ?? String(value);
  } catch {
    return String(value);
  }
}

// What one failure event says: the error the test threw (its class, first line and stack), or, when
// the runner itself ended the test, which way it did.
function detailOf(error) {
  const kind = typeof error?.failureType === "string" ? error.failureType : null;
  const cause = error?.cause;
  if (cause && typeof cause === "object") {
    const detail = {
      name: typeof cause.name === "string" ? cause.name : "Error",
      constructorName: null,
      message: String(cause.message ?? ""),
      stack: typeof cause.stack === "string" ? cause.stack : String(cause.message ?? ""),
      code: typeof cause.code === "string" ? cause.code : null,
      failureType: kind
    };
    // What an assertion library says about its own failure, as plain values.
    for (const key of ["actual", "expected", "operator", "generatedMessage"]) {
      if (key in cause) detail[key] = plain(cause[key]);
    }
    return detail;
  }
  const text = cause !== undefined && cause !== null ? String(cause) : String(error?.message ?? "the runner reported a failure with no error");
  return { name: "Error", constructorName: null, message: text, stack: text, code: null, failureType: kind };
}

const isFileEntry = (data) => data.nesting === 0 && data.line === 1 && data.column === 1 && typeof data.file === "string" && data.name === relative(process.cwd(), data.file);

export default async function* orangeProNodeTestReporter(source) {
  const byFile = new Map();
  const order = [];
  const stacks = new Map();
  const started = new Map();
  const outOf = (file) => {
    if (!byFile.has(file)) {
      byFile.set(file, []);
      order.push(file);
    }
    return byFile.get(file);
  };
  const keyOf = (data) => `${data.file}\u0000${data.nesting}\u0000${data.line}\u0000${data.column}\u0000${data.name}`;
  let extraFailures = 0;
  let counts = null;
  for await (const event of source) {
    const data = event.data ?? {};
    if (event.type === "test:start") {
      const stack = (stacks.get(data.file) ?? []).slice(0, data.nesting);
      const list = started.get(keyOf(data)) ?? [];
      list.push(stack.slice());
      started.set(keyOf(data), list);
      stack[data.nesting] = data.name;
      stacks.set(data.file, stack);
      continue;
    }
    if (event.type === "test:summary") {
      if (data.file === undefined) counts = data.counts ?? null;
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    if (typeof data.file !== "string") continue;
    const out = outOf(data.file);
    const ancestors = started.get(keyOf(data))?.shift() ?? [];
    const kind = data.details?.type;
    const error = data.details?.error;
    if (isFileEntry(data)) {
      // The file itself, reported in place of its tests: it did not load, or its process ended before it named any test.
      if (event.type === "test:fail") out.push(failed(data.file, [], "the test file", "hook", detailOf(error)));
      else out.push(failed(data.file, [], "the test file", "hook", { name: "Error", constructorName: null, message: "the test file ended without reporting any test", stack: "Error: the test file ended without reporting any test", code: null, failureType: null }));
      continue;
    }
    if (kind === "suite") {
      // A suite fails with its tests, and is cancelled with a test of its own that was left unfinished:
      // those are the tests' to report. Anything else is the suite's own setup.
      if (event.type === "test:fail" && error?.failureType !== "subtestsFailed" && error?.failureType !== "cancelledByParent") {
        out.push(failed(data.file, ancestors, data.name, "hook", detailOf(error)));
        extraFailures += 1;
      }
      continue;
    }
    if (data.skip !== undefined || data.todo !== undefined) {
      out.push(entry(data.file, ancestors, data.name, "pending", {}));
    } else if (event.type === "test:pass") {
      out.push(entry(data.file, ancestors, data.name, "passed", { duration: typeof data.details?.duration_ms === "number" ? data.details.duration_ms : null }));
    } else {
      out.push(failed(data.file, ancestors, data.name, "test", detailOf(error)));
    }
  }
  const totals = counts
    ? { tests: counts.tests ?? null, passes: counts.passed ?? null, failures: (counts.failed ?? 0) + (counts.cancelled ?? 0) + extraFailures, pending: (counts.skipped ?? 0) + (counts.todo ?? 0) }
    : { tests: null, passes: null, failures: null, pending: null };
  const body = `${JSON.stringify({ testResults: order.map((name) => ({ name, assertionResults: byFile.get(name) })), stats: totals }, null, 2)}\n`;
  if (!FRAME_MODE) {
    if (process.env.OPRO_DYNAMIC_PROOF_REPORT) writeFileSync(process.env.OPRO_DYNAMIC_PROOF_REPORT, body);
    return;
  }
  if (!KEY) return;
  const payload = Buffer.from(body, "utf8").toString("base64");
  const tag = createHmac("sha256", KEY).update(payload, "latin1").digest("hex");
  const bytes = Buffer.from(`\n<<OPRO-FRAME:v1:${tag}:${payload}>>\n`, "latin1");
  for (let written = 0; written < bytes.length; ) {
    try {
      written += writeSync(1, bytes, written, bytes.length - written);
    } catch (error) {
      if (error?.code !== "EAGAIN") throw error;
    }
  }
}
