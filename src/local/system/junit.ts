import type { ResultFlavor } from "../contracts/systemProfile.js";

// Reads the JUnit XML a system test runner writes (Cypress through Mocha's junit reporter,
// pytest through --junitxml), and says for each failed test whether it failed at an assertion.
// Only a failure at an assertion can count as "caught": a wait that timed out on a command, a
// failing hook, a network error or a crash is "can't tell".

export interface SystemTest {
  /** `<suite> › <name>`, with the file when the report gives one: what two runs are compared by. */
  id: string;
  suite: string;
  name: string;
  file: string | null;
  status: "passed" | "failed" | "skipped";
  failure?: { kind: "failure" | "error"; type: string | null; message: string; at_assertion: boolean; hook: boolean };
}

export interface SystemTestReport {
  tests: SystemTest[];
  /** The totals the report states for itself, summed over its suites. */
  stated: { tests: number; failures: number; errors: number; skipped: number };
  /** Why the report cannot be relied on; empty when its totals match its list. */
  problems: string[];
}

function decode(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of tag.matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[match[1]!] = decode(match[2] ?? match[3] ?? "");
  return out;
}

function inner(text: string): string {
  return decode(text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, cdata: string) => cdata.replace(/&/g, "&amp;").replace(/</g, "&lt;")).replace(/<[^>]+>/g, ""));
}

// Mocha names a failing hook `<suite titles> "before all" hook for "<test>"`.
const HOOK = /"(?:before all|before each|after all|after each)" hook\b/;

/** Whether one failed test failed at an assertion, by what the runner reports. */
export function failedAtAssertion(flavor: ResultFlavor, kind: "failure" | "error", type: string | null, message: string, body: string, name: string): { at_assertion: boolean; hook: boolean } {
  if (flavor === "cypress") {
    const hook = HOOK.test(name) || /Because this error occurred during a `(?:before|after)(?: all| each)?` hook/.test(body);
    // Mocha's reporter names the error's class: an assertion (also a `should` that never became true) is an
    // AssertionError; a command that could not act or timed out is a CypressError; a thrown error is its own class.
    const named = type ?? /^([A-Za-z]*Error)\b/.exec(message)?.[1] ?? /^([A-Za-z]*Error)\b/.exec(body.trim())?.[1] ?? null;
    return { hook, at_assertion: !hook && kind === "failure" && named === "AssertionError" };
  }
  // pytest: <error> is a failure outside the test's own body (setup, teardown, collection).
  const first = (message || body).trim();
  return { hook: kind === "error", at_assertion: kind === "failure" && (/^AssertionError\b/.test(first) || /^assert\s/.test(first)) };
}

/** Parses one or more JUnit XML documents. Never throws: what cannot be read becomes a problem. */
export function readJunit(documents: string[], flavor: ResultFlavor): SystemTestReport {
  const tests: SystemTest[] = [];
  const stated = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  const problems: string[] = [];
  if (documents.length === 0) problems.push("the test runner wrote no result file.");
  for (const xml of documents) {
    if (!/<testsuite[\s>]/.test(xml)) {
      problems.push("a result file holds no <testsuite>.");
      continue;
    }
    // Suites may be nested (pytest) or flat (Mocha); a test case belongs to the nearest suite opened before it.
    const token = /<testsuite(\s[^>]*)?>|<\/testsuite>|<testcase(\s[^>]*?)?(\/>|>([\s\S]*?)<\/testcase>)/g;
    const stack: Array<Record<string, string>> = [];
    // Mocha names the spec file once, on the document's first suite; every test in the document belongs to it.
    const documentFile = /<testsuite\s[^>]*?\bfile\s*=\s*"([^"]*)"/.exec(xml)?.[1] ?? null;
    for (const match of xml.matchAll(token)) {
      const text = match[0];
      if (text.startsWith("</testsuite")) {
        stack.pop();
        continue;
      }
      if (text.startsWith("<testsuite")) {
        const attrs = attributes(match[1] ?? "");
        // A suite that closes itself (<testsuite … />) opens nothing.
        if (!/\/\s*$/.test(match[1] ?? "")) stack.push(attrs);
        const num = (key: string): number => (/^\d+$/.test(attrs[key] ?? "") ? Number(attrs[key]) : 0);
        // Count each suite's own totals once: an outer suite that only wraps others repeats theirs.
        const wraps = /^<testsuite[^>]*>\s*<testsuite/.test(xml.slice(match.index ?? 0));
        if (!wraps) {
          stated.tests += num("tests");
          stated.failures += num("failures");
          stated.errors += num("errors");
          stated.skipped += num("skipped");
        }
        continue;
      }
      const attrs = attributes(match[2] ?? "");
      const body = match[4] ?? "";
      const suite = stack[stack.length - 1] ?? {};
      const name = attrs.name ?? "";
      const suiteName = attrs.classname ?? suite.name ?? "";
      const file = attrs.file ?? suite.file ?? (documentFile !== null ? decode(documentFile) : null);
      const failed = /<(failure|error)(\s[^>]*?)?(\/>|>([\s\S]*?)<\/\1>)/.exec(body);
      const skipped = /<skipped[\s/>]/.test(body);
      const test: SystemTest = { id: `${file ? file + " › " : ""}${suiteName} › ${name}`, suite: suiteName, name, file, status: failed ? "failed" : skipped ? "skipped" : "passed" };
      if (failed) {
        const kind = failed[1] as "failure" | "error";
        const fa = attributes(failed[2] ?? "");
        const text = inner(failed[4] ?? "");
        const message = fa.message ?? text.split("\n")[0] ?? "";
        const judged = failedAtAssertion(flavor, kind, fa.type ?? null, message, text, name);
        test.failure = { kind, type: fa.type ?? null, message: message.slice(0, 2000), ...judged };
      }
      tests.push(test);
    }
  }
  const counted = { tests: tests.length, failures: tests.filter((t) => t.failure?.kind === "failure").length, errors: tests.filter((t) => t.failure?.kind === "error").length, skipped: tests.filter((t) => t.status === "skipped").length };
  // A failing hook is listed as an entry of its own and is not one of the stated tests; the tests it stopped are
  // stated and not listed. So with hook failures the list may be shorter than the stated total, never longer.
  const hooks = tests.filter((t) => t.failure?.hook === true).length;
  const own = counted.tests - (flavor === "cypress" ? hooks : 0);
  if (flavor === "cypress" && hooks > 0 ? own > stated.tests : stated.tests !== counted.tests) problems.push(`the report states ${stated.tests} test(s) and lists ${own}.`);
  if (stated.failures + stated.errors !== counted.failures + counted.errors) problems.push(`the report states ${stated.failures + stated.errors} failed test(s) and lists ${counted.failures + counted.errors}.`);
  const seen = new Set<string>();
  for (const test of tests) {
    if (seen.has(test.id)) problems.push(`two tests have the same name: ${test.id}.`);
    seen.add(test.id);
  }
  return { tests, stated, problems };
}
