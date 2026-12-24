import { describe, expect, it } from "vitest";

import { buildBehaviorReportData, dominantBlockReason, riskContext, type DynamicProofReportInput } from "../../src/local/viz/behaviorReportData.js";
import { makeCandidateEdge, makeEdge, makeNode } from "../../src/local/graph/factories.js";
import { LOCAL_GRAPH_SCHEMA_VERSION, type LocalGraph } from "../../src/local/graph/ontology.js";
import { LEDGER_SCHEMA_VERSION, targetFingerprint, type Ledger } from "../../src/local/ledger.js";
import type { RiskGap } from "../../src/local/score/risk.js";

const EMPTY_LEDGER: Ledger = { schema_version: LEDGER_SCHEMA_VERSION, records: [] };
const provenance = { source_scope_id: "repo", source_ref: "src/orders.controller.ts", detector: "test" };

function codeSymbol(id: string, title: string, file: string) {
  return makeNode({
    kind: "CodeSymbol",
    external_id: id,
    title,
    properties: { file, symbol_kind: "method" },
    evidence_strength: "hard",
    review_status: "auto_detected",
    confidence: 1,
    provenance: { ...provenance, source_ref: file },
    behavior_source: "code_export",
    denominator_eligible: true
  });
}

function graph(): LocalGraph {
  const endpoint = makeNode({
    kind: "Endpoint",
    external_id: "endpoint:post-orders",
    title: "POST /orders",
    properties: { method: "POST", path: "/orders" },
    evidence_strength: "hard",
    review_status: "auto_detected",
    confidence: 1,
    provenance,
    behavior_source: "contract_entrypoint",
    denominator_eligible: false
  });
  const handler = codeSymbol("sym:src/orders.controller.ts#OrdersController.create", "OrdersController.create", "src/orders.controller.ts");
  handler.properties.description = "Accepts an order request and delegates creation.";
  const service = codeSymbol("sym:src/orders.service.ts#OrdersService.create", "OrdersService.create", "src/orders.service.ts");
  service.properties.description = "Creates a persisted order.";
  const generated = makeNode({
    kind: "CodeSymbol",
    external_id: "sym:generated#OrderModuleService.createOrders",
    title: "OrderModuleService.createOrders",
    properties: { file: "src/orders.service.ts", origin: "framework-derived" },
    evidence_strength: "framework-derived",
    review_status: "auto_detected",
    confidence: 1,
    provenance,
    denominator_eligible: false
  });
  const test = makeNode({
    kind: "TestCase",
    external_id: "test:src/orders.controller.spec.ts",
    title: "orders.controller.spec.ts",
    properties: { file: "src/orders.controller.spec.ts", test_layer: "integration", test_names: ["creates an order"] },
    evidence_strength: "hard",
    review_status: "auto_detected",
    confidence: 1,
    provenance: { ...provenance, source_ref: "src/orders.controller.spec.ts" }
  });
  return {
    schema_version: LOCAL_GRAPH_SCHEMA_VERSION,
    workspace: { name: "orders-api", root: "/tmp/orders-api", root_hash: "sha256:x", source_upload_policy: "metadata_only" },
    created_at: "2026-06-30T10:00:00Z",
    updated_at: "2026-06-30T12:00:00Z",
    sources: [],
    nodes: [endpoint, handler, service, generated, test],
    edges: [
      makeEdge({
        from_external_id: "endpoint:post-orders",
        to_external_id: "sym:src/orders.controller.ts#OrdersController.create",
        relationship_type: "IMPLEMENTED_IN",
        evidence_strength: "hard",
        review_status: "auto_detected",
        confidence: 1,
        provenance
      }),
      makeEdge({
        from_external_id: "sym:src/orders.controller.ts#OrdersController.create",
        to_external_id: "sym:src/orders.service.ts#OrdersService.create",
        relationship_type: "CALLS",
        evidence_strength: "hard",
        review_status: "auto_detected",
        confidence: 1,
        provenance,
        properties: { call_via: "injected", resolution: "injected" }
      }),
      makeEdge({
        from_external_id: "sym:src/orders.service.ts#OrdersService.create",
        to_external_id: "sym:generated#OrderModuleService.createOrders",
        relationship_type: "CALLS",
        evidence_strength: "framework-derived",
        review_status: "auto_detected",
        confidence: 1,
        provenance,
        properties: { resolution: "medusa-generated" }
      }),
      makeEdge({
        from_external_id: "test:src/orders.controller.spec.ts",
        to_external_id: "sym:src/orders.controller.ts#OrdersController.create",
        relationship_type: "COVERS",
        evidence_strength: "hard",
        review_status: "auto_detected",
        confidence: 1,
        provenance
      })
    ],
    candidate_edges: [
      makeCandidateEdge({
        from_external_id: "test:src/orders.controller.spec.ts",
        to_external_id: "sym:src/orders.service.ts#OrdersService.create",
        relationship_type: "MAY_RELATE_TO",
        evidence_strength: "candidate",
        review_status: "inferred",
        reason: "same behavior area",
        confidence: 0.6,
        provenance
      })
    ],
    generation_runs: [],
    generated_tests: [],
    manifest: { generated_at: "2026-06-30T12:00:00Z", git: null, files: { "src/orders.controller.ts": { hash: "sha256:orders-v1", size: 64, kind: "code" } } },
    analysis: {
      test_files: 1,
      inferred_flows: 0,
      flows_truncated: 0,
      max_inferred_flows: 50000,
      symbol_cap_hit: false,
      denominator: {
        total: 2,
        code_export: 2,
        requirement_template: 0,
        markdown_requirement: 0,
        excluded_test_inferred: 0,
        excluded_boilerplate: 0,
        excluded_infra: 3,
        excluded_generated: 0,
        code_symbols_total: 5,
        unattributed: 0
      },
      confirmed_coverage: { confirmed_pairs: 1, attempted: 1, capped_downgrades: 0, skipped_files_limit: 0 },
      behavior_contracts: { total: 1, by_framework: { express: 1 }, by_kind: { http_endpoint: 1 }, handler_edges: 1 },
      flows: {
        method: "static_calls_weakest_link",
        total_flows: 1,
        by_tier: { "hard: reachable": 0, "framework-derived: reachable": 1 },
        truncated_flows: 0,
        dropped: { max_depth: 0, max_flows_per_entry: 0, global_cap: 0 },
        options: { max_depth: 8, max_flows_per_entry: 20, global_cap: 500 },
        flows: [
          {
            id: "flow:orders",
            entry_point: { external_id: "endpoint:post-orders", kind: "Endpoint", title: "POST /orders" },
            hops: [
              {
                from: "sym:src/orders.controller.ts#OrdersController.create",
                to: "sym:src/orders.service.ts#OrdersService.create",
                evidence_strength: "hard",
                resolution: "injected"
              },
              {
                from: "sym:src/orders.service.ts#OrdersService.create",
                to: "sym:generated#OrderModuleService.createOrders",
                evidence_strength: "framework-derived",
                resolution: "medusa-generated"
              }
            ],
            terminal: "sym:generated#OrderModuleService.createOrders",
            depth: 2,
            flow_tier: "framework-derived: reachable"
          }
        ]
      }
    }
  };
}

function dynamicLedger(target_symbol = "sym:src/orders.controller.ts#OrdersController.create", g: LocalGraph = graph()): Ledger {
  return {
    schema_version: LEDGER_SCHEMA_VERSION,
    records: [
      {
        run_id: "run:dynamic",
        target_symbol,
        pre_edges: [],
        new_edges: [],
        closed: true,
        status: "reproven",
        target_fingerprint: targetFingerprint(g, target_symbol),
        dynamic_proof: {
          proof_kind: "dynamic_targeted",
          baseline_green: true,
          mutant_failed_assertion: true,
          target_not_mocked: true,
          sentinel: "return-json",
          runner: "vitest",
          test_path: "src/orders.controller.spec.ts"
        },
        ts: "2026-06-30T12:00:00Z",
        pre_edge_count: 0
      }
    ]
  };
}

describe("buildBehaviorReportData", () => {
  it("keeps static-only hard test edges associated in the public report", () => {
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/medusa" });

    expect(data.repo).toBe("medusa");
    expect(data.scanned).toBe("2026-06-30");
    expect(data.analysisKind).toBe("static");
    expect(data.summary).toEqual({ total: 2, proven: 0, associated: 1, candidate: 1, none: 0, reachableUntested: 0, noSignal: 0 });
    expect(data.proofGuidance).toMatchObject({
      state: "not_started",
      title: "0 Proven means no dynamic proof has run yet"
    });
    // 0-Dynamically-Proven → the verbatim explainer is populated (display copy; no classification change).
    expect(data.zeroProofExplainer?.title).toBe("Why dynamic proof is 0");
    expect(data.zeroProofExplainer?.body.join(" ")).toContain("Dynamic proof requires executing tests in a sandbox");
    expect(data.proofGuidance.body).toContain("analysis pass");
    expect(data.proofGuidance.action).toContain("orangepro_prove_loop");
    expect(data.summary.proven + data.summary.associated + data.summary.candidate + data.summary.none).toBe(data.summary.total);
    expect(Object.fromEntries(data.pipeline.map((s) => [s.key, s.on]))).toMatchObject({
      behaviors: "1",
      endpoints: "1",
      calls: "1",
      fw: "1",
      flows: "1",
      proof: "0"
    });
    expect(data.scan.tests).toEqual({ total: 1, integration: 1, unit: 0, unclassified: 0 });
    expect(data.behaviorGroups).toEqual([{ key: "src", count: 2 }]);
    expect(data.behaviors.map((b) => [b.sig, b.tier])).toEqual([
      ["OrdersController.create", "assoc"],
      ["OrdersService.create", "candidate"]
    ]);
  });

  it("builds public Proven only from dynamic targeted proof records", () => {
    const data = buildBehaviorReportData(graph(), dynamicLedger(), { repoRoot: "/tmp/medusa" });

    expect(data.analysisKind).toBe("static+dynamic");
    expect(data.summary).toEqual({ total: 2, proven: 1, associated: 0, candidate: 1, none: 0, reachableUntested: 0, noSignal: 0 });
    expect(data.proofGuidance).toMatchObject({ state: "proven", title: "Proven is active" });
    // Nonzero Proven → no zero-proof explainer.
    expect(data.zeroProofExplainer).toBeNull();
    expect(Object.fromEntries(data.pipeline.map((s) => [s.key, s.on]))).toMatchObject({ proof: "1" });
    // Proven-first display ordering (v6): the proven row leads the grid.
    expect(data.behaviors.map((b) => [b.sig, b.tier])).toEqual([
      ["OrdersController.create", "proven"],
      ["OrdersService.create", "candidate"]
    ]);
  });

  it("does not let off-denominator proofs increase the behavior total", () => {
    const g = graph();
    const offDenominator = makeNode({
      kind: "CodeSymbol",
      external_id: "sym:src/orders.controller.ts#InternalFormatter.format",
      title: "InternalFormatter.format",
      properties: { file: "src/orders.controller.ts", symbol_kind: "method" },
      evidence_strength: "hard",
      review_status: "auto_detected",
      confidence: 1,
      provenance: { ...provenance, source_ref: "src/orders.controller.ts" },
      behavior_source: "code_export",
      denominator_eligible: false
    });
    g.nodes.push(offDenominator);

    const data = buildBehaviorReportData(
      g,
      dynamicLedger(offDenominator.external_id, g),
      { repoRoot: "/tmp/medusa" }
    );

    expect(data.summary).toMatchObject({
      total: 2,
      proven: 1,
      provenOutsideDenominator: 1,
      associated: 1,
      candidate: 1,
      none: 0
    });
    expect(
      data.summary.proven -
        (data.summary.provenOutsideDenominator ?? 0) +
        data.summary.associated +
        data.summary.candidate +
        data.summary.none
    ).toBe(data.summary.total);
    expect(data.behaviors).toContainEqual(
      expect.objectContaining({
        sig: "InternalFormatter.format",
        tier: "proven"
      })
    );
  });

  it("does not mark the dynamic-proof pipeline partial for static-only unproven records", () => {
    const data = buildBehaviorReportData(
      graph(),
      {
        schema_version: LEDGER_SCHEMA_VERSION,
        records: [
          {
            run_id: "run:static-unproven",
            target_symbol: "sym:src/orders.controller.ts#OrdersController.create",
            pre_edges: [],
            new_edges: [],
            closed: false,
            status: "unproven",
            ts: "2026-06-30T12:00:00Z",
            pre_edge_count: 0
          }
        ]
      },
      { repoRoot: "/tmp/medusa" }
    );

    expect(Object.fromEntries(data.pipeline.map((s) => [s.key, s.on]))).toMatchObject({ proof: "0" });
    expect(data.proofGuidance.state).toBe("not_started");
  });

  it("explains dynamic attempts that did not close before public Proven", () => {
    const data = buildBehaviorReportData(
      graph(),
      {
        schema_version: LEDGER_SCHEMA_VERSION,
        records: [
          {
            run_id: "run:dynamic-open",
            target_symbol: "sym:src/orders.controller.ts#OrdersController.create",
            pre_edges: [],
            new_edges: [],
            closed: false,
            status: "unproven",
            dynamic_proof: {
              proof_kind: "dynamic_targeted",
              baseline_green: true,
              mutant_failed_assertion: false,
              target_not_mocked: false,
              sentinel: "return-json",
              runner: "vitest",
              test_path: "src/orders.controller.spec.ts"
            },
            ts: "2026-06-30T12:00:00Z",
            pre_edge_count: 0
          }
        ]
      },
      { repoRoot: "/tmp/medusa" }
    );

    expect(data.summary.proven).toBe(0);
    expect(Object.fromEntries(data.pipeline.map((s) => [s.key, s.on]))).toMatchObject({ proof: "partial" });
    expect(data.proofGuidance).toMatchObject({
      state: "attempted",
      title: "0 Proven — dynamic proof ran, none closed yet"
    });
  });

  it("uses the exact environment-start failure wording when every attempt is unavailable", () => {
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, {
      repoRoot: "/tmp/medusa",
      dynamicProof: {
        attempted: 2,
        proven: 0,
        needsSetup: [
          { category: "environment_unavailable" },
          { category: "collection_error" }
        ]
      }
    });
    expect(data.proofGuidance.title).toBe("Proof not run: test environment could not be started (see ledger)");
    expect(data.proofGuidance.body).toBe("Proof not run: test environment could not be started (see ledger)");
  });

  it("passes flow tiering and hop evidence through without minting proof", () => {
    const data = buildBehaviorReportData(graph(), dynamicLedger());

    expect(data.flows).toHaveLength(1);
    expect(data.flows[0]).toMatchObject({
      title: "POST /orders",
      trigger: { verb: "POST", path: "/orders" },
      proof: "proven",
      flow_tier: "framework-derived: reachable"
    });
    expect(data.flows[0].steps.map((s) => [s.sig, s.edge, s.tier])).toEqual([
      ["OrdersController.create", null, "hard"],
      ["OrdersService.create", "hard", "hard"],
      ["OrderModuleService.createOrders", "framework-derived", "framework-derived"]
    ]);
    expect(data.flows[0].steps.map((s) => s.desc)).toEqual([
      "Accepts an order request and delegates creation.",
      "Creates a persisted order.",
      "OrderModuleService.createOrders"
    ]);
    expect(data.flows[0].why).toContain("Reachability is static");
  });
});

// ── "Static map first, dynamically prove top 5": UX + dominant-block copy ──
describe("buildBehaviorReportData — static breadth is never gated on the dynamic budget", () => {
  it("reports all mapped behaviors even though the dynamic pass only attempted 5", () => {
    // 20 mapped behaviors; the dynamic budget attempted only 5 of them this run.
    const g = graph();
    for (let i = 0; i < 18; i++) {
      g.nodes.push(codeSymbol(`sym:src/mod${i}.ts#Svc.op${i}`, `Svc.op${i}`, `src/mod${i}.ts`));
    }
    const dyn: DynamicProofReportInput = { attempted: 5, proven: 0, needsSetup: [] };
    const withBudget = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: "/tmp/orders-api", dynamicProof: dyn });
    const withoutBudget = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: "/tmp/orders-api" });

    expect(withBudget.summary.total).toBe(20); // all 20 behaviors mapped, not just the 5 attempted
    expect(withBudget.behaviors).toHaveLength(20);
    // Static breadth is byte-identical with or without the dynamic budget — only proof guidance differs.
    expect(withBudget.summary).toEqual(withoutBudget.summary);
    expect(withBudget.behaviors).toEqual(withoutBudget.behaviors);
    expect(withBudget.flows).toEqual(withoutBudget.flows);
    expect(withBudget.risks).toEqual(withoutBudget.risks);
  });
});

describe("buildBehaviorReportData — 0-Dynamically-Proven guidance names the dominant block reason", () => {
  it("attempted, 0 closed, mixed reasons → names the most common one with a count", () => {
    const dyn: DynamicProofReportInput = {
      attempted: 5,
      proven: 0,
      needsSetup: [{ category: "module_not_found" }, { category: "module_not_found" }, { category: "engine_mismatch" }]
    };
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/orders-api", dynamicProof: dyn });

    expect(data.summary.proven).toBe(0);
    expect(data.summary.associated).toBe(1); // hard static link preserved
    expect(data.summary.candidate).toBe(1); // lexical candidate stays its own tier
    expect(data.proofGuidance.state).toBe("attempted");
    expect(data.proofGuidance.title).toContain("top 5");
    expect(data.proofGuidance.body).toContain("attempted the top 5");
    expect(data.proofGuidance.body).toContain("Blocked because: a missing module or dependency in the sandbox (2/3)");
    expect(data.proofGuidance.body).toContain("Static test signals stay Linked");
    // Must NOT imply the static tests failed or the report is broken.
    expect(data.proofGuidance.body).not.toMatch(/static tests? failed|report is broken/i);
  });

  it("all attempts setup-blocked → names the most common cause without misattributing every failure", () => {
    const dyn: DynamicProofReportInput = {
      attempted: 3,
      proven: 0,
      needsSetup: [{ category: "db_or_external" }, { category: "db_or_external" }, { category: "db_or_external" }]
    };
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/orders-api", dynamicProof: dyn });

    expect(data.proofGuidance.title).toContain("all setup-blocked");
    expect(data.proofGuidance.body).toContain("Most common block: a database or external service the sandbox lacks (3/3 actual attempts)");
    expect(data.proofGuidance.body).toContain("not a static-test failure");
    // G1: the action names the dominant category's smallest next step, not just the generic handoff.
    expect(data.proofGuidance.action).toContain("Next:");
    expect(data.proofGuidance.action).toContain("orangepro_prove_loop");
  });

  it("mixed environment blocks report actual attempts, not a synthetic dominant cause", () => {
    const dyn: DynamicProofReportInput = {
      attempted: 8,
      proven: 0,
      needsSetup: [
        { category: "go_package_build_failure" },
        { category: "environment_unavailable" },
        { category: "environment_unavailable" },
        { category: "environment_unavailable" },
        { category: "runner_missing" },
        { category: "runner_missing" },
        { category: "runner_missing" },
        { category: "runner_missing" }
      ]
    };
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/orders-api", dynamicProof: dyn });
    expect(data.proofGuidance.title).toContain("top 8 attempted");
    expect(data.proofGuidance.body).toContain("4/8 actual attempts");
    expect(data.proofGuidance.body).not.toContain("all were blocked by");
  });

  it("G1: tsconfig-dominant block → action carries the monorepo-root next step", () => {
    const dyn: DynamicProofReportInput = {
      attempted: 2,
      proven: 0,
      needsSetup: [{ category: "tsconfig_missing" }, { category: "tsconfig_missing" }]
    };
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/orders-api", dynamicProof: dyn });
    expect(data.proofGuidance.action).toContain("Next:");
    expect(data.proofGuidance.action).toContain("monorepo root");
    // Display copy only — proven stays the RTM count, never inflated by guidance.
    expect(data.summary.proven).toBe(0);
  });

  it("none attempted → 'not attempted' copy, static signals still available", () => {
    const dyn: DynamicProofReportInput = { attempted: 0, proven: 0, needsSetup: [] };
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/orders-api", dynamicProof: dyn });

    expect(data.proofGuidance.state).toBe("not_started");
    expect(data.proofGuidance.body).toContain("Dynamic proof was not attempted in this run");
    expect(data.summary.associated).toBe(1);
    expect(data.summary.candidate).toBe(1);
  });

  it("none attempted names WHY: disabled, scoped to changed files, or no linked targets", () => {
    const body = (dyn: DynamicProofReportInput): string =>
      buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/orders-api", dynamicProof: dyn }).proofGuidance.body;
    expect(body({ attempted: 0, proven: 0, needsSetup: [], status: "disabled" })).toContain("--no-auto");
    expect(body({ attempted: 0, proven: 0, needsSetup: [], status: "no-targets", scopedChangedFiles: 3 })).toContain("scoped to 3 changed files");
    expect(body({ attempted: 0, proven: 0, needsSetup: [], status: "no-targets" })).toContain("No provable target with a linked existing test");
  });

  it("dominantBlockReason tallies the most common category", () => {
    expect(dominantBlockReason([{ category: "module_not_found" }, { category: "engine_mismatch" }, { category: "module_not_found" }])).toEqual({
      label: "a missing module or dependency in the sandbox",
      count: 2,
      total: 3,
      category: "module_not_found"
    });
    expect(dominantBlockReason([])).toBeNull();
  });
});

// ── DISPLAY-ONLY tier split: "Reachable Untested" vs "No Signal" (derived from flow membership) ──
describe("buildBehaviorReportData — Reachable Untested is a display split of the none bucket", () => {
  it("a none-tier behavior whose symbol appears in a static flow is Reachable Untested; the split is exact", () => {
    const g = graph();
    // Remove every test signal so the flow's symbols land in the untested (none) tier, still reachable.
    g.nodes = g.nodes.filter((n) => n.kind !== "TestCase");
    g.edges = g.edges.filter((e) => e.relationship_type !== "COVERS");
    g.candidate_edges = [];
    const data = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: "/tmp/orders-api" });

    // Classification unchanged: both eligible behaviors are none (no test signal).
    expect(data.summary.none).toBe(2);
    // Display split: both none symbols are flow hops → Reachable Untested; no bare No-Signal rows.
    expect(data.summary.reachableUntested).toBe(2);
    expect(data.summary.noSignal).toBe(0);
    expect(data.summary.reachableUntested + data.summary.noSignal).toBe(data.summary.none);
    // Per-behavior display flag reflects flow membership without changing tier.
    expect(data.behaviors.every((b) => b.tier === "none" && b.reachable)).toBe(true);
  });
});

describe("buildBehaviorReportData — report trust metadata", () => {
  it("marks rankings provisional when Git history is unavailable", () => {
    const data = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/definitely/not/a/git/repo" });

    expect(data.provenance).toMatchObject({ history: "unavailable", churn: "unavailable" });
    expect(data.provenance.inputFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(data.risks.every((risk) => risk.tags.some(([label]) => label === "provisional rank"))).toBe(true);
    expect(data.risks.every((risk) => !risk.tags.some(([label]) => /^(critical|high|medium) risk$/.test(label)))).toBe(true);
  });

  it("does not invent payment or credential advice for CapturePanic", () => {
    const g = graph();
    g.nodes = [codeSymbol("sym:internal/common/panic.go#CapturePanic", "CapturePanic", "internal/common/panic.go")];
    g.edges = [];
    g.candidate_edges = [];

    const data = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: "/definitely/not/a/git/repo" });
    expect(data.risks[0]?.todo).not.toMatch(/payment|credential/i);
  });

  it("uses ORS instead of exposing fractional weighted-reference internals", () => {
    const g = graph();
    g.nodes = [
      codeSymbol("sym:src/shared.ts#alpha", "alpha", "src/shared.ts"),
      codeSymbol("sym:src/shared.ts#beta", "beta", "src/shared.ts")
    ];
    g.edges = [
      makeEdge({
        from_external_id: "src/consumer.ts",
        to_external_id: "src/shared.ts",
        relationship_type: "IMPORTS",
        evidence_strength: "hard",
        review_status: "auto_detected",
        confidence: 1,
        provenance
      })
    ];
    g.candidate_edges = [];

    const data = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: "/definitely/not/a/git/repo" });
    expect(data.risks.every((risk) => (risk.context ?? "").includes(`ORS `))).toBe(true);
    expect(data.risks.every((risk) => !(risk.context ?? "").includes("weighted incoming references"))).toBe(true);
    expect(data.risks.every((risk) => risk.tags.some(([label]) => label.startsWith("ORS ")))).toBe(true);
  });
});

describe("report-level worklists (builder, not the ranking function)", () => {
  it("a destructive path ranked far below the top 200 appears in data.worklists.irreversible", () => {
    const g = graph();
    const filler = Array.from({ length: 260 }, (_, i) => codeSymbol(`sym:src/f${i}.ts#F${i}.do`, `F${i}.do`, `src/f${i}.ts`));
    const low = codeSymbol("sym:src/store/gc.ts#Gc.sweep", "Gc.sweep", "src/store/gc.ts");
    low.properties = { ...low.properties, external_callees: ["this.store.deleteExpired"] };
    g.nodes = [...g.nodes, ...filler, low];
    const data = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: "/tmp/medusa" });
    expect(data.worklists.irreversible.map((r) => r.path)).toContain("Gc.sweep");
    expect(data.worklists.irreversible.find((r) => r.path === "Gc.sweep")?.sink).toBe("this.store.deleteExpired");
    // and the disclosure block is always present, even with no config
    expect(data.configDisclosure.overridesActive).toBe(0);
    expect(data.configDisclosure.suppressed).toEqual([]);
  });
});

describe("risk context churn disclosure (R8.5)", () => {
  const risk: RiskGap = {
    id: "sym:src/worker.py#run", title: "run", file: "src/worker.py",
    risk_score: 100, incoming_refs: 0, git_churn: 1958,
    churn_available: false, entry_point: false, reasons: []
  };
  it("names partial history and attributes the observed churn to the file", () => {
    const text = riskContext(risk, 180, { state: "partial", commitsScanned: 5000 });
    expect(text).toContain("1958 churn lines in file over partial change history (5000 commits)");
    expect(text).not.toContain("change history unavailable");
  });
  it("does not mistake unavailable history for measured zero churn", () => {
    expect(riskContext(risk, 180, { state: "unavailable", commitsScanned: 0 })).toContain("change history unavailable");
    expect(riskContext({ ...risk, churn_available: true, git_churn: 0 }, 180, { state: "complete", commitsScanned: 12 }))
      .toContain("0 churn lines in file over 180 days");
  });
});

describe("ranking-only exclusion disclosure (R8.6)", () => {
  it("groups by code without changing denominator or evidence tiers", () => {
    const g = graph();
    for (const node of g.nodes.filter((item) => item.kind === "CodeSymbol" && item.denominator_eligible === true)) {
      node.properties.ranking_exclusion_code = "python_class_with_methods";
      node.properties.ranking_exclusion_reason = "A class whose methods are mapped separately.";
    }
    const baseline = buildBehaviorReportData(graph(), EMPTY_LEDGER, { repoRoot: "/tmp/orders-api" });
    const current = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: "/tmp/orders-api" });
    expect(current.scan.rankingExclusions).toEqual([{ code: "python_class_with_methods", count: 2 }]);
    expect(current.summary).toEqual(baseline.summary);
  });
});

const NOUN = { plural: "functions", singular: "function", title: "Functions mapped" };
const LINKS = { detailed: "behavior-coverage.html", summary: "short_behavior-coverage.html", csv: "tests.csv" };
const NO_GIT = "/definitely/not/a/git/repo";

async function reportModelOf(
  g: LocalGraph,
  ledger: Ledger = EMPTY_LEDGER,
  extra: Partial<import("../../src/local/viz/reportModel.js").ReportModelInput> = {}
) {
  const { buildBehaviorReportDataWithGaps } = await import("../../src/local/viz/behaviorReportData.js");
  const { buildReportModel } = await import("../../src/local/viz/reportModel.js");
  const build = buildBehaviorReportDataWithGaps(g, ledger, { repoRoot: NO_GIT });
  const data = extra.feedback ? { ...build.data, feedback: extra.feedback } : build.data;
  return buildReportModel({
    graph: g,
    ledger,
    build: { ...build, data },
    repoRoot: NO_GIT,
    repoWeb: null,
    noun: NOUN,
    proofs: [],
    generatedAt: "2026-10-09T03:00:00.000Z",
    // UTC unless a test sets a zone, so the expected text never depends on the machine.
    timeZoneOffsetMinutes: 0,
    links: LINKS,
    ...extra
  });
}

function withDelete(g: LocalGraph, id = "sym:src/store/gc.ts#Gc.sweep", title = "Gc.sweep", callee = "this.store.deleteExpired"): LocalGraph {
  const low = codeSymbol(id, title, "src/store/gc.ts");
  low.properties = { ...low.properties, external_callees: [callee], start_line: 7 };
  g.nodes = [...g.nodes, low];
  return g;
}

describe("both reports read one report model", () => {
  it("exposing the ranking rows changes nothing in the report data", async () => {
    const { buildBehaviorReportDataWithGaps } = await import("../../src/local/viz/behaviorReportData.js");
    const g = withDelete(graph());
    const plain = buildBehaviorReportData(g, EMPTY_LEDGER, { repoRoot: NO_GIT });
    const build = buildBehaviorReportDataWithGaps(g, EMPTY_LEDGER, { repoRoot: NO_GIT });
    expect(build.data).toEqual(plain);
    expect(build.topGaps.map((r) => r.title)).toEqual(plain.risks.map((r) => r.path.replace(/^[^:]+: /, "")));
    expect(build.deleteGaps.map((r) => r.title)).toEqual(plain.worklists.irreversible.map((r) => r.path));
    expect(build.deleteTotal).toBeGreaterThanOrEqual(build.deleteGaps.length);
  });

  it("renders from the model, escapes names, stays offline and is byte-stable", async () => {
    const { renderSummaryReport } = await import("../../src/local/viz/summaryReport.js");
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    const g = withDelete(graph(), "sym:src/store/gc.ts#Gc.sweep<img src=x>", "Gc.sweep<img src=x>");
    const model = await reportModelOf(g);
    const summary = renderSummaryReport(model);
    const detailed = renderDetailedReport({ model, csv: "ID\r\n" });
    for (const html of [summary, detailed]) {
      expect(html).not.toContain("<img src=x>");
      expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import|url\(http/i);
    }
    expect(summary).not.toContain("/blob/");
    expect(detailed).toContain('"repo":{"name":"repo","web":null,"commit":null}');
    expect(summary).toContain("Gc.<wbr>sweep&lt;img src=x&gt;");
    expect(summary).toContain('href="behavior-coverage.html"');
    expect(summary).toContain(`${model.counts.mapped.toLocaleString("en-US")}</dd>`);
    expect(summary).toContain("Nothing is proven yet");
    // The same data gives the same bytes, also after a save and reload.
    const reloaded = JSON.parse(JSON.stringify(model));
    expect(renderSummaryReport(reloaded)).toBe(summary);
    expect(renderDetailedReport({ model: reloaded, csv: "ID\r\n" })).toBe(detailed);

    // A commit and a known host are both required before any code link is written.
    const linked = renderSummaryReport({ ...model, repo: { ...model.repo, commit: "abc1234def", web: { base: "https://github.com/acme/orders-api", host: "github" } } });
    const top = model.worklist[0]!;
    expect(linked).toContain(`https://github.com/acme/orders-api/blob/abc1234def/${top.file}`);
  });

  it("gives every top function a verb, a reason and two test slots", async () => {
    const g = withDelete(graph());
    g.analysis = { ...(g.analysis ?? {}), start_generation: { status: "no_provider", requested: 20, generated: 0, runnable: 0, drafts: 0, blockers: {} } } as LocalGraph["analysis"];
    const model = await reportModelOf(g);
    expect(model.worklist.length).toBeGreaterThan(0);
    for (const item of model.worklist.slice(0, model.slotRows)) {
      expect(["prove", "check", "write"]).toContain(item.verb);
      expect(item.reason.length).toBeGreaterThan(0);
      expect(item.slots).toHaveLength(2);
      expect(item.slots!.every((s) => s.state === "not_drafted" && /model key/.test(s.reason ?? ""))).toBe(true);
    }
    expect(model.top.prove + model.top.check + model.top.write).toBe(model.slotRows);
    expect(model.tests).toMatchObject({ drafted: 0, notDrafted: model.slotRows * 2 });
    // The hard-linked handler joins the worklist as a Prove row (Amendment A1).
    expect(model.worklist.find((w) => w.title === "OrdersController.create")?.verb).toBe("prove");
  });

  it("says what changed since the last report, and that nothing did", async () => {
    const { checkedText } = await import("../../src/local/viz/summaryReport.js");
    const first = await reportModelOf(withDelete(graph()));
    expect(first.since.kind).toBe("first");
    const second = await reportModelOf(withDelete(graph()), EMPTY_LEDGER, { previous: first, runReason: "code_changed", generatedAt: "2026-10-10T03:00:00.000Z" });
    expect(second.since.text).toBe(`Since the report of 9 Oct 2026 (your code changed): no change in the top ${second.slotRows} or in what is proven.`);
    const moved = await reportModelOf(withDelete(graph()), EMPTY_LEDGER, { previous: { ...first, worklist: [] }, runReason: "analysis_changed" });
    expect(moved.since.kind).toBe("analysis_changed");
    expect(moved.since.text).toContain("Your code did not change; OrangePro's analysis did");
    expect(checkedText("2026-10-09T03:00:00.000Z", "2026-10-10T08:15:00.000Z", false, "0.2.58", { checked: { offsetMinutes: 0, label: "UTC" } })).toBe(
      "Checked again 10 Oct 2026, 08:15 local time (UTC). Nothing changed since this report was made on 9 Oct 2026, 03:00 UTC."
    );
    const pacific = { offsetMinutes: -480, label: "UTC\u221208:00" };
    expect(checkedText("2026-11-04T05:31:00.000Z", "2026-11-04T05:50:00.000Z", false, "0.2.58", { previous: pacific, checked: pacific })).toBe(
      "Checked again 3 Nov 2026, 21:50 local time (UTC\u221208:00). Nothing changed since this report was made on 3 Nov 2026, 21:31 local time (UTC\u221208:00)."
    );
  });

  it("names the test behind each proof", async () => {
    const { renderSummaryReport } = await import("../../src/local/viz/summaryReport.js");
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    const model = await reportModelOf(graph(), EMPTY_LEDGER, {
      proofs: [{ id: "sym:src/orders.service.ts#OrdersService.create", title: "OrdersService.create", file: "src/orders.service.ts", test: "tests/test_orders.py::test_create" }]
    });
    const detailed = renderDetailedReport({ model, csv: "" });
    expect(detailed).toContain("tests/test_orders.py::test_create</span> passed on the original code and failed at its own assertion");
    expect(renderSummaryReport({ ...model, counts: { ...model.counts, proven: 1 } })).toContain("1 function is already done: a test fails when it breaks.");
  });

  it("prints the published launcher command and a plain line when nothing is left to rank", async () => {
    const { renderSummaryReport } = await import("../../src/local/viz/summaryReport.js");
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    const model = await reportModelOf(graph(), EMPTY_LEDGER, {
      proofs: [{ id: "sym:index.js#run", title: "run", file: "index.js", test: "index.test.js" }]
    });
    const empty = {
      ...model,
      worklist: [],
      counts: { ...model.counts, ranked: 0, proven: 1 },
      proofs: [{ id: "sym:index.js#run", title: "run", file: "index.js", test: "index.test.js" }]
    };
    const summary = renderSummaryReport(empty);
    const detailed = renderDetailedReport({ model: empty, csv: "" });
    for (const html of [summary, detailed]) {
      expect(html).toContain("npx -y @orangepro/mcp-server@latest start .");
      expect(html).not.toContain("@orangepro/orangepro-mcp start");
    }
    expect(detailed).toContain("Nothing left to rank. ");
    expect(detailed).toContain('M.proofs.length === 1 ? " " + ONE + " is done."');
  });

  it("links the tests spreadsheet from the detailed report", async () => {
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    const model = await reportModelOf(withDelete(graph()));
    const html = renderDetailedReport({ model, csv: "\uFEFFID,Title\r\nx,\"a,b\"\r\n" });
    expect(html).toContain("Export tests (CSV)");
    expect(html).toContain('<script type="application/json" id="tests-csv">"\uFEFFID,Title\\r\\nx,\\"a,b\\"\\r\\n"</script>');
  });
});

describe("detailed report JSON and CSV embeds", () => {
  it("round-trips marker strings through the detailed report JSON and CSV embeds", async () => {
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    const marker = '"</script><img src=x>" ' + String.fromCharCode(0x2028, 0x2029, 0x2713);
    const model = await reportModelOf(withDelete(graph()));
    const marked = { ...model, repo: { ...model.repo, name: marker } };
    const crlf = String.fromCharCode(13, 10);
    const csv = String.fromCharCode(0xfeff) + "ID,Note" + crlf + '1,"' + marker.replaceAll('"', '""') + '"' + crlf;
    const html = renderDetailedReport({ model: marked, csv });
    const scriptText = (id: string): string => {
      const open = '<script type="application/json" id="' + id + '">';
      const start = html.indexOf(open);
      expect(start).toBeGreaterThan(-1);
      const end = html.indexOf("</script>", start + open.length);
      return html.slice(start + open.length, end);
    };
    // The model field survives the JSON embed byte-for-byte.
    expect((JSON.parse(scriptText("report-data")) as { repo: { name: string } }).repo.name).toBe(marker);
    // The CSV survives the JSON embed byte-for-byte, BOM and CRLF included.
    expect(JSON.parse(scriptText("tests-csv"))).toBe(csv);
    // No literal closing-script or injected element leaks into the page.
    expect(html).not.toContain(marker);
    expect(html).not.toContain("<img src=x>");
    // Rendering the same input twice gives the same bytes.
    expect(renderDetailedReport({ model: marked, csv })).toBe(html);
  });
});

describe("report feedback links (FB01-FB04)", () => {
  const render = async (feedback?: import("../../src/local/feedback.js").ReportFeedback) => {
    const { renderSummaryReport } = await import("../../src/local/viz/summaryReport.js");
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    const model = await reportModelOf(withDelete(graph()), EMPTY_LEDGER, feedback ? { feedback } : {});
    return { summary: renderSummaryReport(model), detailed: renderDetailedReport({ model, csv: "" }) };
  };
  const result = {
    general: "https://orangepro.ai/feedback#sv=1&entry=result",
    finding: "https://orangepro.ai/feedback#sv=1&entry=finding",
    prompt: { kind: "result" as const, expanded: true, question: "Did this help you decide what to test?", answers: [{ label: "Yes", url: "https://orangepro.ai/feedback#sv=1&entry=result&answer=yes" }, { label: "No", url: "https://orangepro.ai/feedback#sv=1&entry=result&answer=no" }] }
  };

  it("adds a footer link, an invitation after the findings and a dispute link on each finding", async () => {
    const { summary, detailed } = await render(result);
    for (const html of [summary, detailed]) {
      expect(html).toContain(">Give feedback</a>");
      expect(html).toContain("Did this help you decide what to test?");
      expect(html).toContain("Nothing is sent unless you press Submit there.");
      expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/i);
    }
    expect(summary).toMatch(/data-finding="[^"]+"/);
    expect(summary.indexOf("Did this help")).toBeGreaterThan(summary.indexOf('id="top-h"'));
    // The dispute link carries nothing about the finding.
    expect(summary).toContain('href="https://orangepro.ai/feedback#sv=1&amp;entry=finding"');
    expect(detailed).toContain('"finding":"https://orangepro.ai/feedback#sv=1&entry=finding"');
  });

  it("keeps the invitation out during the cooldown but the links stay", async () => {
    const { summary } = await render({ ...result, prompt: { ...result.prompt, expanded: false } });
    expect(summary).not.toContain("Did this help you decide what to test?");
    expect(summary).toContain(">Give feedback</a>");
    expect(summary).toContain("This looks wrong");
  });

  it("a blocked run asks what stopped it, never the completed-empty question", async () => {
    const { summary } = await render({ general: result.general, finding: result.finding, prompt: { kind: "blocked", expanded: false, question: "Part of the repository was not analysed. What stopped you from completing this?", answers: [{ label: "Tell us", url: "https://orangepro.ai/feedback#sv=1&entry=blocked" }] } });
    expect(summary).toContain("What stopped you from completing this?");
    expect(summary).not.toContain("Expected a gap we didn&#39;t find?");
  });

  it("without feedback data there are no feedback links", async () => {
    const { summary, detailed } = await render(undefined);
    for (const html of [summary, detailed]) {
      expect(html).not.toContain("Give feedback");
      expect(html).not.toContain("orangepro.ai/feedback");
    }
  });
});

describe("report keeps proven delete paths in its count", () => {
  it("a proven destructive path leaves the worklist but stays in the delete count", async () => {
    const { buildBehaviorReportDataWithGaps } = await import("../../src/local/viz/behaviorReportData.js");
    const g = graph();
    const sweep = codeSymbol("sym:src/store/gc.ts#Gc.sweep", "Gc.sweep", "src/store/gc.ts");
    sweep.properties = { ...sweep.properties, external_callees: ["this.archiveStore.deleteExpired"] };
    const purge = codeSymbol("sym:src/store/purge.ts#Purger.run", "Purger.run", "src/store/purge.ts");
    purge.properties = { ...purge.properties, external_callees: ["this.archiveStore.deleteAll"] };
    g.nodes = [...g.nodes, sweep, purge];
    g.manifest.files["src/store/gc.ts"] = { hash: "sha256:gc-v1", size: 64, kind: "code" };
    const ledger = dynamicLedger("sym:src/store/gc.ts#Gc.sweep", g);

    const build = buildBehaviorReportDataWithGaps(g, ledger, { repoRoot: NO_GIT });
    expect(build.data.worklists.irreversible.map((r) => r.path)).toEqual(["Purger.run"]);
    expect(build.provenDeleteGaps.map((r) => r.title)).toEqual(["Gc.sweep"]);
    const model = await reportModelOf(g, ledger);
    expect(model.counts.deletePaths).toBe(2);
    expect(model.worklist.map((w) => w.title)).not.toContain("Gc.sweep");
    expect(model.worklist.find((w) => w.title === "Purger.run")?.deletes?.store).toBe("Archive store");
  });

  it("does no extra ranking work when nothing is proven", async () => {
    const { buildBehaviorReportDataWithGaps } = await import("../../src/local/viz/behaviorReportData.js");
    const build = buildBehaviorReportDataWithGaps(graph(), EMPTY_LEDGER, { repoRoot: NO_GIT });
    expect(build.provenDeleteGaps).toEqual([]);
  });
});

describe("report fixes: every count names what it counts and the numbers reconcile", () => {
  const render = async (model: import("../../src/local/viz/reportModel.js").ReportModel) => {
    const { renderSummaryReport } = await import("../../src/local/viz/summaryReport.js");
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    return { summary: renderSummaryReport(model), detailed: renderDetailedReport({ model, csv: "" }) };
  };

  it("item 1: the delete card names its population and the sidebar shows the worklist's share of it", async () => {
    const model = await reportModelOf(withDelete(graph()));
    const { summary, detailed } = await render(model);
    expect(summary).toContain(`<dt>Delete data</dt><dd>${model.counts.deletePaths}</dd><p>functions whose code reaches a delete: all ranked and proven ones, not only the top ${model.worklist.length}</p>`);
    // The sidebar's figure is computed in the page from the rows and the saved total.
    expect(detailed).toContain('var count = l[0] === "deletes" ? fmt(n) + " of " + fmt(M.counts.deletePaths) : fmt(n);');
    expect(detailed).toContain("Counts are for the rows in this worklist.");
    const inWorklist = model.worklist.filter((w) => w.deletes).length;
    expect(inWorklist).toBeLessThanOrEqual(model.counts.deletePaths);
    expect(model.counts.deletePaths).toBe(1);
  });

  it("item 2: Left out is split by recorded reason and the subtraction is shown and adds up", async () => {
    const { leftOutParts } = await import("../../src/local/viz/reportModel.js");
    const { GENERATED_CODE_REASON, NON_PRODUCT_REASON } = await import("../../src/local/analyze/classify.js");
    const { BOILERPLATE_REASON } = await import("../../src/local/analyze/boilerplate.js");
    const g = graph();
    const off = (id: string, extra: Record<string, unknown>) => {
      const node = codeSymbol(`sym:src/x.ts#${id}`, id, "src/x.ts");
      node.denominator_eligible = false;
      Object.assign(node, extra);
      return node;
    };
    g.nodes = [
      ...g.nodes,
      off("gen", { denominator_reason: GENERATED_CODE_REASON }),
      off("ci", { denominator_reason: NON_PRODUCT_REASON }),
      off("get", { denominator_reason: BOILERPLATE_REASON }),
      Object.assign(off("far", {}), { properties: { file: "src/x.ts", denominator_reason_code: "not_entry_point_adjacent" } }),
      Object.assign(off("util", {}), { properties: { file: "src/x.ts", denominator_reason_code: "infra_behavior_surface" } }),
      makeNode({
        kind: "Requirement",
        external_id: "req:docs/orders.md#1",
        title: "Orders are created once",
        properties: {},
        evidence_strength: "hard",
        review_status: "auto_detected",
        confidence: 1,
        provenance,
        behavior_source: "markdown_requirement",
        denominator_eligible: true
      })
    ];
    const parts = leftOutParts(g);
    // The fixture's framework-derived symbol has no recorded reason: it stays in the remainder.
    expect(parts).toMatchObject({ generated: 1, ciAndTest: 1, trivial: 1, notEntryPoint: 1, infraSurface: 1, other: 1 });
    expect(parts.found - parts.counted).toBe(parts.generated + parts.ciAndTest + parts.trivial + parts.notEntryPoint + parts.infraSurface + parts.other);
    const model = await reportModelOf(g);
    const row = (k: string) => model.run.counted.find((r) => r.k === k)?.v;
    expect(row("Left out")).toBe("1 generated, 1 not near an API, route, command or job, 1 utility, model and tooling code, 1 type, constant or other declaration, 1 trivial accessors, 1 CI and test helpers");
    expect(model.counts.mapped).toBe(parts.counted + 1);
    expect(row("Arithmetic")).toBe(`${parts.found} found − 6 left out = ${parts.counted} functions, plus 1 requirement from Markdown docs = ${model.counts.mapped} counted.`);
    expect(row("Found")).toBe(`${parts.found} functions, types and constants`);
  });

  it("item 2: the worklist heading and the Everything count agree when some rows are done", async () => {
    const model = await reportModelOf(graph(), EMPTY_LEDGER, {
      proofs: [{ id: "sym:index.js#run", title: "run", file: "index.js", test: "index.test.js" }]
    });
    const { detailed } = await render(model);
    expect(detailed).toContain('(M.proofs.length ? ", plus the " + fmt(M.proofs.length) + " already done" : "")');
    expect(detailed).not.toContain('", and " + fmt(M.proofs.length) + " done"');
    // "Everything" counts every row: the worklist plus the done rows the heading names.
    expect(detailed).toContain('var n = l[0] === "all" ? rows.length');
  });

  it("item 3: the summary's verb counts say they are of the top rows, and the sidebar names its rows", async () => {
    const model = await reportModelOf(withDelete(graph()));
    const { summary, detailed } = await render(model);
    for (const v of ["prove", "check", "write"] as const) {
      expect(summary).toContain(`<b>${model.top[v]}</b> <span class="of">of the ${model.slotRows}</span>`);
    }
    expect(model.top.done + model.top.prove + model.top.check + model.top.write).toBe(model.slotRows);
    expect(detailed).toContain('"In this worklist: the top " + fmt(M.worklist.length) + (M.proofs.length ? " and " + fmt(M.proofs.length) + " done" : "") + "."');
  });

  it("item 4: dates are the run's local time, saved with the data, whatever zone renders them", async () => {
    const { dateText, dateTimeText, localTimeZone, timeZoneLabel } = await import("../../src/local/viz/reportTheme.js");
    const pacific = localTimeZone("2026-11-04T05:31:00.000Z", -480);
    expect(pacific).toEqual({ offsetMinutes: -480, label: "UTC−08:00" });
    expect(dateText("2026-11-04T05:31:00.000Z", pacific)).toBe("3 Nov 2026");
    expect(dateTimeText("2026-11-04T05:31:00.000Z", pacific)).toBe("3 Nov 2026, 21:31 local time (UTC−08:00)");
    expect(dateText("2026-11-04T05:31:00.000Z", localTimeZone("x", 0))).toBe("4 Nov 2026");
    expect(dateTimeText("2026-11-04T05:31:00.000Z")).toBe("4 Nov 2026, 05:31 UTC");
    expect(timeZoneLabel(330)).toBe("UTC+05:30");
    const model = await reportModelOf(withDelete(graph()), EMPTY_LEDGER, { generatedAt: "2026-11-04T05:31:00.000Z", timeZoneOffsetMinutes: -480 });
    expect(model.timeZone).toEqual(pacific);
    const { summary } = await render(model);
    expect(summary).toContain("analysed 3 Nov 2026, 21:31 local time (UTC−08:00)");
    // Rendering reads only the data: another zone on the rendering machine gives the same bytes.
    const before = process.env.TZ;
    try {
      process.env.TZ = "Asia/Tokyo";
      expect((await render(JSON.parse(JSON.stringify(model)))).summary).toBe(summary);
      process.env.TZ = "UTC";
      expect((await render(JSON.parse(JSON.stringify(model)))).summary).toBe(summary);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  it("item 5: a report under an hour old is the same session's run, not a baseline", async () => {
    const { sinceLine } = await import("../../src/local/viz/reportModel.js");
    const previous = await reportModelOf(withDelete(graph()), EMPTY_LEDGER, { generatedAt: "2026-11-04T05:31:00.000Z", timeZoneOffsetMinutes: -480 });
    const at = (iso: string) => sinceLine(previous, { ...previous, generatedAt: iso }, "code_changed").text;
    const tail = ` (your code changed): no change in the top ${previous.slotRows} or in what is proven.`;
    expect(at("2026-11-04T05:41:00.000Z")).toBe(`Since the run 10 minutes ago${tail}`);
    expect(at("2026-11-04T05:32:00.000Z")).toBe(`Since the run 1 minute ago${tail}`);
    expect(at("2026-11-04T05:31:20.000Z")).toBe(`Since the run less than a minute ago${tail}`);
    expect(at("2026-11-04T06:30:00.000Z")).toBe(`Since the run 59 minutes ago${tail}`);
    expect(at("2026-11-04T06:32:00.000Z")).toBe(`Since the report of 3 Nov 2026${tail}`);
    // A clock that went backwards is not a recent run.
    expect(at("2026-11-04T05:00:00.000Z")).toBe(`Since the report of 3 Nov 2026${tail}`);
  });

  it("item 46: the summary says how many test files send HTTP requests, and says nothing at zero", async () => {
    const { renderSummaryReport } = await import("../../src/local/viz/summaryReport.js");
    const none = await reportModelOf(graph());
    expect(none.counts.testFilesHttp).toBe(0);
    expect(renderSummaryReport(none)).not.toContain("send HTTP requests");
    const g = graph();
    const first = g.nodes.find((node) => node.kind === "TestCase")!;
    first.properties = { ...first.properties, sends_http: true };
    const model = await reportModelOf(g);
    expect(model.counts.testFilesHttp).toBe(1);
    expect(renderSummaryReport(model)).toContain(`1 of ${model.counts.testFiles} test files send HTTP requests; the map doesn&rsquo;t trace those calls.`);
    // SC-02: a file whose requests were traced to a route is no longer counted as untraced.
    const sym = g.nodes.find((node) => node.kind === "CodeSymbol")!;
    g.edges.push({ ...(g.edges.find((e) => e.relationship_type === "COVERS") ?? g.edges[0]!), from_external_id: first.external_id, to_external_id: sym.external_id, relationship_type: "COVERS", properties: { route_link: { method: "GET", path: "/x", via: "fixture client", site: "t.py:1" } } });
    expect((await reportModelOf(g)).counts.testFilesHttp).toBe(0);
  });

  it("item 12: test files that call a counted function, and those that call none, add up and agree everywhere", async () => {
    const { testFileLinks, testsInput } = await import("../../src/local/viz/reportModel.js");
    const g = graph();
    const helperOnly = makeNode({
      kind: "TestCase",
      external_id: "test:src/helper.spec.ts",
      title: "helper.spec.ts",
      properties: { file: "src/helper.spec.ts" },
      evidence_strength: "hard",
      review_status: "auto_detected",
      confidence: 1,
      provenance,
      denominator_eligible: false
    });
    const nameOnly = { ...helperOnly, external_id: "test:src/orders.service.spec.ts", title: "orders.service.spec.ts", properties: { file: "src/orders.service.spec.ts" } };
    g.nodes = [...g.nodes, helperOnly, nameOnly];
    // A traced call to a function that is not counted, and a name match: neither is a link to a counted function.
    g.edges = [
      ...g.edges,
      { ...g.edges.find((e) => e.relationship_type === "COVERS")!, from_external_id: "test:src/helper.spec.ts", to_external_id: "sym:generated#OrderModuleService.createOrders" }
    ];
    g.candidate_edges = [...g.candidate_edges, { ...g.candidate_edges[0]!, from_external_id: "sym:src/orders.service.ts#OrdersService.create", to_external_id: "test:src/orders.service.spec.ts" }];
    const links = testFileLinks(g);
    expect(links).toEqual({ testFiles: 3, linked: 1, unlinked: 2 });
    const model = await reportModelOf(g);
    expect(model.counts.testFiles).toBe(links.testFiles);
    expect(model.counts.testFilesLinked + model.counts.testFilesUnlinked).toBe(model.counts.testFiles);
    expect(model.counts).toMatchObject({ testFilesLinked: 1, testFilesUnlinked: 2 });
    expect(model.run.inputs.find((r) => r.k === "Tests")?.v).toBe("3 test files: 1 calls a counted function, 2 call none that OrangePro traced");
    expect(testsInput(1022, { linked: 69, unlinked: 953 })).toBe("1,022 test files: 69 call a counted function, 953 call none that OrangePro traced");
    expect(testsInput(0, { linked: 0, unlinked: 0 })).toBe("0 test files");
    const { detailed } = await render(model);
    expect(detailed).toContain("3 test files: 1 calls a counted function, 2 call none that OrangePro traced");
  });
});

describe("item 9: the reports and tests.csv show only the README's tier names", () => {
  it("every evidence label is one of the five, and no old name appears", async () => {
    const { renderSummaryReport } = await import("../../src/local/viz/summaryReport.js");
    const { renderDetailedReport } = await import("../../src/local/viz/detailedReport.js");
    const { testsCsv } = await import("../../src/local/viz/testsExport.js");
    const { EVIDENCE_LABEL } = await import("../../src/local/viz/worklist.js");
    expect(Object.values(EVIDENCE_LABEL).sort()).toEqual(["Linked", "No linked test", "Proven", "Runs under tests", "Unconfirmed"]);
    const model = await reportModelOf(withDelete(graph()));
    const csv = testsCsv(model.worklist, { repository: model.repo.name, commit: model.repo.commit, toolVersion: model.tool, generatedAt: model.generatedAt });
    const outputs = { summary: renderSummaryReport(model), detailed: renderDetailedReport({ model, csv }), csv };
    for (const [name, text] of Object.entries(outputs)) {
      for (const old of ["Dynamically Proven", "Runtime-covered", "Associated signal", "Candidate signal", "No integration signal", "Statically Linked"]) {
        expect(text, `${name} still says ${old}`).not.toContain(old);
      }
    }
    // The CSV's "Evidence today" column holds README names only.
    const header = csv.replace(/^﻿/, "").split("\r\n")[0]!.split(",");
    const col = header.indexOf("Evidence today");
    expect(col).toBeGreaterThan(-1);
    const allowed = new Set([...Object.values(EVIDENCE_LABEL), "Candidate link only, not confirmed"]);
    for (const line of csv.split("\r\n").slice(1).filter(Boolean)) {
      const cells = line.match(/("([^"]|"")*"|[^,]*)(,|$)/g)!.map((c) => c.replace(/,$/, "").replace(/^"|"$/g, ""));
      expect(allowed.has(cells[col]!), `Evidence today: ${cells[col]}`).toBe(true);
    }
  });
});
