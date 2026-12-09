import { staticPathSentence, type CrossRepoLinks } from "./crossRepoLinks.js";
import type { SystemRunRecord } from "./systemProbe.js";
import { OUTCOME_WORDS, type SystemVerdict } from "./verdict.js";

// The words of one system-level proof run, the same on the command line and in the run
// folder's summary.md. Built only from the record and the verdict: what was observed.

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function renderSystemProbe(record: SystemRunRecord, verdict: SystemVerdict, links: CrossRepoLinks | null): string[] {
  const lines: string[] = [];
  const t = record.target;
  const f = record.fault;
  lines.push(`System proof: ${record.profile.name} (run ${record.run_id})`);
  lines.push("");
  lines.push(`Outcome: ${OUTCOME_WORDS[verdict.outcome]}`);
  lines.push(verdict.statement);
  lines.push("");
  lines.push(`Target: ${t.function} in ${t.repository}:${t.file} (lines ${t.lines.start}-${t.lines.end}), service ${t.service}.`);
  lines.push(`Fault: line ${f.lines.start === f.lines.end ? f.lines.start : `${f.lines.start}-${f.lines.end}`}, ${JSON.stringify(oneLine(f.original_text))} changed to ${JSON.stringify(oneLine(f.replacement_text))}. Nothing else in the system was changed.`);
  if (record.assisted) lines.push("Assisted: a person or the host agent picked this target, fault and expected behavior. This is a demonstration case, not a finding.");
  if (record.expected_behavior) lines.push(`Expected behavior${record.assisted ? " (approved for this assisted case)" : ""}: ${oneLine(record.expected_behavior)}`);
  lines.push(`Target image: ${record.image.label}.`);
  lines.push("");
  if (verdict.caught_by.length > 0) {
    lines.push("Caught by:");
    for (const test of verdict.caught_by) lines.push(`  - ${test.id}: ${oneLine(test.message).slice(0, 300)}`);
  }
  if (verdict.failed_elsewhere.length > 0) {
    lines.push("Failed on the fault, but not at an assertion (not counted as caught):");
    for (const test of verdict.failed_elsewhere) lines.push(`  - ${test.id}: ${oneLine(test.message).slice(0, 300)}`);
  }
  if (verdict.outcome === "cant_tell") {
    lines.push("Why it can't be told:");
    for (const reason of verdict.reasons) lines.push(`  - ${reason}`);
  }
  lines.push(`Tests the claim is about: ${verdict.selected_tests.length} (passed on the original in both runs)${record.selected_test_files ? `, from ${record.selected_test_files.join(", ")}` : ""}.`);
  for (const left of verdict.left_out) lines.push(`  left out: ${left.id} (${left.why})`);
  lines.push(`Did ${t.function} run during the tests, with the fault: ${verdict.reach === "ran" ? "yes" : verdict.reach === "never_ran" ? "no" : "unknown"}.`);
  lines.push("");
  lines.push("Runs:");
  for (const [name, run] of Object.entries(record.runs)) {
    const passed = run.tests.filter((test) => test.status === "passed").length;
    const failed = run.tests.filter((test) => test.status === "failed").length;
    const skipped = run.tests.filter((test) => test.status === "skipped").length;
    lines.push(`  - ${name.replace("_", " ")}: ${passed} passed, ${failed} failed, ${skipped} skipped; healthy before the tests: ${run.healthy_before_tests ? "yes" : "no"}; function ran: ${run.marker_ran ? "yes" : run.marker_loaded ? "no" : "unknown"}; ${run.seconds} s.`);
  }
  const aided = Object.entries(record.runs).flatMap(([name, run]) => (run.deploy_aids ?? []).map((aid) => `${name.replace("_", " ")}: ${aid.action === "start_retried" ? "the start was asked again" : `${aid.service} ${aid.action === "files_read_once" ? "had its files read once" : "was restarted once"}`} after ${aid.after_seconds} s`));
  if (aided.length > 0) lines.push(`Before the tests, a service that did not become healthy was helped (the same rule in every run): ${aided.join("; ")}.`);
  lines.push("");
  if (links) {
    lines.push(staticPathSentence(links, t.repository));
    lines.push(`Static links between repositories: ${links.counts.linked} of ${links.counts.requests} HTTP request(s) written in the tests name a route another repository serves. A static link is never evidence that a test would catch a break.`);
    lines.push("");
  }
  const n = record.network;
  lines.push("Isolation:");
  lines.push("  - The system ran inside one outer container with its own Docker daemon. Read back from Docker: its only mounts were the run folder and the image-store volume; no socket of the host.");
  lines.push(`  - Network: ${n.off_from_first_container_to_last_test ? "off from the first deployed container to the last test" : "could NOT be confirmed off during the runs"}.${n.fetch_phase ? ` A separate fetch phase, with nothing deployed, had the network on${n.pulled.length > 0 ? ` and pulled ${n.pulled.length} image(s) by digest` : ""}.` : " Nothing was pulled or installed in this run."}`);
  lines.push(`  - Inside a service container: ${record.isolation.nested === "not_run" ? "check not run (the profile names no probe service)" : "no host home folder, no host variable, no outside address reachable"}.`);
  lines.push("");
  lines.push("Limits:");
  for (const limit of record.limits) lines.push(`  - ${limit}`);
  lines.push("");
  lines.push(`Took ${record.seconds} s.`);
  return lines;
}
