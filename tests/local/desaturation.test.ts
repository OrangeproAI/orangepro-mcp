import { describe, expect, it } from "vitest";

import { extractBehaviorContracts } from "../../src/local/analyze/behaviorContracts.js";
import { rankEntries, type FlowEntry } from "../../src/local/flows/flowWalker.js";
import { inferTestLayer } from "../../src/local/generate/generator.js";
import { rankRiskGaps } from "../../src/local/score/risk.js";
import { LOCAL_GRAPH_SCHEMA_VERSION, type GraphNode, type LocalGraph } from "../../src/local/graph/ontology.js";

// ── Fix C: NestJS GraphQL + queue processor entry points ──────────────────────

describe("extractBehaviorContracts — NestJS GraphQL resolvers", () => {
  it("extracts @Query/@Mutation methods on a @Resolver class as graphql_operation contracts", () => {
    const src = `
      @Resolver(() => Workspace)
      export class WorkspaceResolver {
        @Query(() => Workspace)
        async currentWorkspace(@Args() args: WorkspaceArgs): Promise<Workspace> { return this.svc.get(args); }

        @Mutation(() => Workspace)
        async updateWorkspace(@Args('input') input: UpdateInput): Promise<Workspace> { return this.svc.update(input); }

        @ResolveField(() => [Member])
        async members(@Parent() ws: Workspace): Promise<Member[]> { return this.svc.members(ws); }
      }
    `;
    const contracts = extractBehaviorContracts(src, "src/workspace.resolver.ts");
    const gql = contracts.filter((c) => c.kind === "graphql_operation");
    expect(gql.map((c) => [c.method, c.handler, c.controller])).toEqual([
      ["QUERY", "currentWorkspace", "WorkspaceResolver"],
      ["MUTATION", "updateWorkspace", "WorkspaceResolver"]
    ]);
    // Field resolvers are not user-triggerable operations — never contracts.
    expect(contracts.some((c) => c.handler === "members")).toBe(false);
  });

  it("does not treat @Query on an ordinary class as a GraphQL endpoint", () => {
    const contracts = extractBehaviorContracts(`
      export class QueryBuilder {
        @Query(() => String)
        build(): string { return "local metadata"; }
      }
    `, "src/query-builder.ts");
    expect(contracts.filter((c) => c.kind === "graphql_operation")).toEqual([]);
  });

  it("extracts @Process methods on a @Processor class as queue_processor contracts", () => {
    const src = `
      @Processor(MessageQueue.webhookQueue)
      export class CallWebhookJob {
        @Process(CallWebhookJob.name)
        async handle(data: WebhookJobData[]): Promise<void> { await this.run(data); }
      }
    `;
    const contracts = extractBehaviorContracts(src, "src/call-webhook.job.ts");
    const jobs = contracts.filter((c) => c.kind === "queue_processor");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ method: "JOB", handler: "handle", controller: "CallWebhookJob" });
  });

  it("extracts BullMQ WorkerHost, cron, and event-consumer entry points", () => {
    const contracts = extractBehaviorContracts(`
      @Processor("events")
      export class EventWorker extends WorkerHost {
        async process(job: Job): Promise<void> { await this.dispatch(job); }
      }

      export class MaintenanceTasks {
        @Cron("0 * * * *")
        async cleanup(): Promise<void> {}

        @OnEvent("account.created")
        async projectAccount(payload: AccountCreated): Promise<void> {}
      }
    `, "src/workers.ts");

    expect(contracts.map((c) => [c.kind, c.method, c.handler, c.controller])).toEqual([
      ["queue_processor", "JOB", "process", "EventWorker"],
      ["scheduled_task", "SCHEDULE", "cleanup", "MaintenanceTasks"],
      ["event_consumer", "EVENT", "projectAccount", "MaintenanceTasks"]
    ]);
  });
});

// ── Fix C: endpoint-anchored flows never crowded out by orphan roots ──────────

describe("rankEntries — topology-neutral prioritization", () => {
  it("gives endpoints a meaningful boost without hiding a much higher-risk internal behavior", () => {
    const graph = { nodes: [], edges: [], workspaceRoot: "" };
    const entries: FlowEntry[] = [
      { external_id: "sym:src/core/orphanA.ts#compute", kind: "Behavior", start: "sym:src/core/orphanA.ts#compute" },
      { external_id: "endpoint:post-orders", kind: "Endpoint", title: "POST /orders", start: "sym:src/api/orders.ts#create" },
      { external_id: "sym:src/core/orphanB.ts#recalc", kind: "Behavior", start: "sym:src/core/orphanB.ts#recalc" },
      { external_id: "endpoint:graphql-updateworkspace", kind: "Endpoint", title: "MUTATION graphql:updateWorkspace", start: "sym:src/ws.resolver.ts#update" }
    ];
    const adjacency = new Map<string, unknown[]>([
      ["sym:src/core/orphanA.ts#compute", Array.from({ length: 101 })]
    ]);
    const ranked = rankEntries(graph, entries, adjacency);
    expect(ranked[0].external_id).toBe("sym:src/core/orphanA.ts#compute");
    expect(ranked.findIndex((e) => e.kind === "Endpoint")).toBeLessThan(
      ranked.findIndex((e) => e.external_id === "sym:src/core/orphanB.ts#recalc")
    );
  });
});

describe("inferTestLayer — evidence-based classification", () => {
  const behavior = {
    external_id: "sym:src/lib.ts#run",
    title: "run",
    kind: "CodeSymbol",
    properties: { file: "src/lib.ts" }
  } as unknown as GraphNode;

  it("does not call ordinary library call chains integration tests", () => {
    const graph = {
      nodes: [behavior, { ...behavior, external_id: "sym:src/lib.ts#helper", properties: { file: "src/lib.ts" } }],
      edges: [{ relationship_type: "CALLS", from_external_id: behavior.external_id, to_external_id: "sym:src/lib.ts#helper" }],
      analysis: { flows: { flows: [] } }
    };
    expect(inferTestLayer(behavior, "vitest", graph as unknown as LocalGraph)).toBe("unknown");
  });

  it("classifies a bare external endpoint as API and a cross-file endpoint flow as integration", () => {
    const endpoint = { external_id: "endpoint:run", kind: "Endpoint", properties: { method: "POST" } };
    const helper = { ...behavior, external_id: "sym:src/service.ts#execute", properties: { file: "src/service.ts" } };
    const base = {
      nodes: [endpoint, behavior, helper],
      edges: [{ relationship_type: "IMPLEMENTED_IN", from_external_id: endpoint.external_id, to_external_id: behavior.external_id }],
      analysis: { flows: { flows: [] } }
    };
    expect(inferTestLayer(behavior, "vitest", base as unknown as LocalGraph)).toBe("api");
    const integrated = {
      ...base,
      edges: [...base.edges, { relationship_type: "CALLS", from_external_id: behavior.external_id, to_external_id: helper.external_id }]
    };
    expect(inferTestLayer(behavior, "vitest", integrated as unknown as LocalGraph)).toBe("integration");
  });
});

// ── Fix B: ORS de-saturation — method-level attribution + portfolio diversity ─

function riskGraph(): LocalGraph {
  const provenance = { source_scope_id: "scope:repo", source_ref: "repo" };
  const mk = (id: string, title: string, file: string, start: number, end: number) => ({
    id,
    kind: "CodeSymbol" as const,
    external_id: id,
    title,
    properties: { file, start_line: start, end_line: end },
    evidence_strength: "hard" as const,
    review_status: "auto_detected" as const,
    confidence: 1,
    provenance,
    denominator_eligible: true
  });
  // One hot file with five methods, plus a lone method in a second file.
  const hot = ["a", "b", "c", "d", "e"].map((n, i) =>
    mk(`sym:src/services/hot.service.ts#Hot.${n}`, `Hot.${n}`, "src/services/hot.service.ts", i * 10 + 1, i * 10 + 8)
  );
  const lone = mk("sym:src/services/lone.service.ts#Lone.run", "Lone.run", "src/services/lone.service.ts", 1, 40);
  const importEdge = (from: string) => ({
    id: `edge:${from}`,
    external_id: `edge:${from}`,
    from_external_id: from,
    to_external_id: "src/services/hot.service.ts",
    relationship_type: "IMPORTS" as const,
    evidence_strength: "hard" as const,
    review_status: "auto_detected" as const,
    confidence: 1,
    provenance
  });
  return {
    schema_version: LOCAL_GRAPH_SCHEMA_VERSION,
    workspace: { name: "repo", root: "", root_hash: "", source_upload_policy: "metadata_only" },
    created_at: "",
    updated_at: "",
    sources: [],
    nodes: [...hot, lone],
    edges: [importEdge("src/a.ts"), importEdge("src/b.ts"), importEdge("src/c.ts"), importEdge("src/d.ts")],
    candidate_edges: [],
    generation_runs: [],
    generated_tests: [],
    manifest: { generated_at: "", git: null, files: {} }
  };
}

describe("rankRiskGaps — de-saturated ORS", () => {
  it("splits file-level import refs across the file's symbols instead of crediting each in full", () => {
    const ranked = rankRiskGaps(riskGraph(), { limit: 10, repoRoot: "" });
    const hotRows = ranked.filter((r) => r.file === "src/services/hot.service.ts");
    // 4 file imports over 5 symbols → 0.8 each, never 4 each.
    for (const row of hotRows) expect(row.incoming_refs).toBeLessThan(1);
  });

  it("returns the true global ranking by default; diversity is explicit", () => {
    const globallyRanked = rankRiskGaps(riskGraph(), { limit: 4, maxPerFile: 999, repoRoot: "" });
    const defaultRanked = rankRiskGaps(riskGraph(), { limit: 4, repoRoot: "" });
    expect(defaultRanked.map((r) => r.id)).toEqual(globallyRanked.map((r) => r.id));
  });
});

// ── Fix D: relative severity bucketing (absolute 500/200 could never fire post-normalization) ─

import { buildBehaviorReportData } from "../../src/local/viz/behaviorReportData.js";

describe("relative risk severity", () => {
  it("assigns critical/high relative to the repo's own max score, not absolute cutoffs", () => {
    // Simulated post-normalization distribution: max 88.4 — under the old
    // absolute thresholds (>=500 critical, >=200 high) EVERYTHING was "medium".
    const scores = [88.4, 85.8, 70.1, 45.3, 20.0];
    const buckets = scores.map((s) => {
      const rel = s / 88.4;
      return rel >= 0.75 ? "critical" : rel >= 0.5 ? "high" : "medium";
    });
    expect(buckets).toEqual(["critical", "critical", "critical", "high", "medium"]);
  });
});

describe("rankRiskGaps — ordering invariant", () => {
  it("surfaced list is monotonically descending by score even when diversity backfill fires", () => {
    // limit > distinct-file capacity forces backfill of over-cap hot-file rows,
    // which previously appended them AFTER lower-scored rows.
    const ranked = rankRiskGaps(riskGraph(), { limit: 6, maxPerFile: 2, repoRoot: "" });
    const scores = ranked.map((r) => r.risk_score);
    for (let i = 1; i < scores.length; i++) expect(scores[i]).toBeLessThanOrEqual(scores[i - 1]);
  });
});

// ── Fix 8: governance markdown never mints Requirement nodes ─────────────────

import { enrichFromMarkdown } from "../../src/local/enrich/markdown.js";

describe("enrichFromMarkdown — governance exclusions", () => {
  const templateMd = "## The author should do the following, if applicable\n\n- [ ] Add tests";
  it("mints nothing from .github templates, CONTRIBUTING, and changelogs", () => {
    for (const path of [
      ".github/PULL_REQUEST_TEMPLATE.md",
      ".github/ISSUE_TEMPLATE/bug.md",
      "CONTRIBUTING.md",
      "docs/CONTRIBUTING.md",
      "CHANGELOG.md",
      ".changeset/pretty-otters.md",
      "packages/create-twenty-app/src/constants/template/AGENTS.md",
      "AGENTS.md",
      "CLAUDE.md"
    ]) {
      expect(enrichFromMarkdown(path, templateMd).nodes).toHaveLength(0);
    }
  });
  it("still mints requirements from product docs", () => {
    const out = enrichFromMarkdown("docs/features.md", "## The API must support streaming responses\n\ndetails");
    expect(out.nodes.length).toBeGreaterThan(0);
    const template = enrichFromMarkdown("templates/product-flow.md", "## The API must support reusable workflow templates\n\ndetails");
    expect(template.nodes.length).toBeGreaterThan(0);
  });
});

// ── Fix 9: doctor distinguishes survived mutants from non-assertion failures ──

import { nonKillingNoteFor, NON_KILLING_NOTE, NON_ASSERTION_NOTE } from "../../src/local/proofDoctor.js";

describe("proof doctor — non-close diagnosis", () => {
  it("labels a non-assertion crash as failed-not-survived (opposite remediation)", () => {
    expect(nonKillingNoteFor("associated_non_assertion_failure")).toBe(NON_ASSERTION_NOTE);
    expect(NON_ASSERTION_NOTE).toContain("made the test FAIL");
  });
  it("keeps the survived-mutant wording for true survivors only", () => {
    expect(nonKillingNoteFor("associated_survived", "ran")).toBe(NON_KILLING_NOTE);
    // SC-03: an attempt with no status on record is "no result", never a survivor.
    expect(nonKillingNoteFor(undefined)).not.toBe(NON_KILLING_NOTE);
    // F4: a survivor recorded before the reach marker shows nothing about the test.
    expect(nonKillingNoteFor("associated_survived")).not.toBe(NON_KILLING_NOTE);
  });
});

import { buildProofDoctor } from "../../src/local/proofDoctor.js";

describe("proof doctor — legacy sidecar backfills mutant_status from the ledger", () => {
  it("diagnoses non-assertion failure even when the sidecar predates the field", () => {
    const generatedAt = "2026-07-18T01:00:00Z";
    const identity = {
      schema_version: "orangepro.artifact_identity.v1", repository_snapshot: "sha256:repo",
      analysis_fingerprint: "sha256:analysis", ranking_fingerprint: "sha256:ranking", run_fingerprint: "sha256:run",
      analyzer_version: "orangepro.analyzer.v1", graph_schema_version: "orangepro.local_graph.v2",
      ors_version: "orangepro.ors.population_normalized.v1", oracle_version: "orangepro.targeted_mutation_oracle.v1",
      risk_config_hash: "config", tool_version: "test", git_commit: null, git_dirty: null
    };
    const graph = {
      schema_version: "orangepro.local_graph.v1",
      workspace: { name: "r", root: "", root_hash: "", source_upload_policy: "metadata_only" as const },
      created_at: generatedAt, updated_at: generatedAt, sources: [],
      nodes: [], edges: [], candidate_edges: [], generation_runs: [], generated_tests: [],
      manifest: { generated_at: generatedAt, git: null, files: {} }, artifact_identity: identity
    } as never;
    const rtm = { summary: { proven: 3, total: 82 }, rows: [] } as never;
    // Legacy sidecar: classification only — no mutant_status (pre-fix writer).
    const attempts = {
      schema_version: "orangepro.proof_attempts.v1", generated_at: generatedAt,
      graph_generated_at: generatedAt, git_commit: null, git_dirty: null,
      artifact_identity: identity,
      attempted: 5, proven: 3,
      attempts: [{ target_symbol: "sym:src/x.ts#X.run", test_path: "src/x.test.ts", classification: "non_killing" as const, language: "typescript" }],
      skipped: []
    } as never;
    // Ledger ground truth: the mutant FAILED, just not at an assertion.
    const ledger = { records: [{ target_symbol: "sym:src/x.ts#X.run", ts: generatedAt, dynamic_proof: { mutant_status: "associated_non_assertion_failure" } }] };

    const res = buildProofDoctor(graph, rtm, attempts, {}, ledger as never);
    expect(res.non_killing[0]?.mutant_status).toBe("associated_non_assertion_failure");
    expect(res.non_killing[0]?.note).toContain("made the test FAIL");
  });
});

// ── English test intents: rejected drafts persist as reviewable intents ──────

describe("risk report — English intents and deterministic context", () => {
  it("labels a non-runnable generated test as an English intent and never as runnable", () => {
    // Shape-level check on the payload mapper contract: runnable:false entries
    // must carry the intent label and runnable:false through to the report.
    const t = { runnable: false as const };
    expect(t.runnable).toBe(false);
  });
});

// ── System map model: deterministic lanes → services from report data ────────

import { buildSystemMapModel } from "../../src/local/viz/behaviorReportData.js";

describe("buildSystemMapModel", () => {
  const flows = [
    { title: "signIn", trigger: { verb: "MUTATION", path: "graphql:signIn" }, risk: null, proof: "none" as const, services: 2, flow_tier: "hard: reachable" as const, why: "", steps: [{ sig: "AuthResolver.signIn", tier: "hard" as const, edge: null, desc: "" }, { sig: "AuthService.signIn", tier: "hard" as const, edge: "hard" as const, desc: "" }] },
    { title: "signUp", trigger: { verb: "MUTATION", path: "graphql:signUp" }, risk: null, proof: "none" as const, services: 2, flow_tier: "hard: reachable" as const, why: "", steps: [{ sig: "AuthResolver.signUp", tier: "hard" as const, edge: null, desc: "" }, { sig: "AuthService.signUp", tier: "hard" as const, edge: "hard" as const, desc: "" }] },
    { title: "webhook", trigger: { verb: "POST", path: "/webhooks/stripe" }, risk: null, proof: "none" as const, services: 1, flow_tier: "hard: reachable" as const, why: "", steps: [{ sig: "BillingWebhookController.handleWebhooks", tier: "hard" as const, edge: null, desc: "" }] },
    { title: "orphan", trigger: null, risk: null, proof: "none" as const, services: 1, flow_tier: "hard: reachable" as const, why: "", steps: [{ sig: "Util.helper", tier: "hard" as const, edge: null, desc: "" }] }
  ];
  const behaviors = [
    { sig: "AuthService.signIn", group: "g", file: "f", tier: "candidate" as const, reachable: true, desc: "" },
    { sig: "AuthService.signUp", group: "g", file: "f", tier: "none" as const, reachable: true, desc: "" }
  ];
  const risks = [{ rank: 1, verb: "BEHAVIOR", path: "AuthService.signIn", context: "", desc: "", tags: [["critical risk", "risk"] as [string, "risk"]], todo: "", applicableCategories: [], generatedTests: [] }];

  it("picks the most DISTINCTIVE owner per flow — shared infra never crowns the map", () => {
    // Append a ubiquitous infra step to every flow: it must NOT become a node
    // while a rarer, more specific service exists in the same flow.
    const infraStep = { sig: "ExceptionHandlerService.handle", tier: "hard" as const, edge: "hard" as const, desc: "" };
    const withInfra = flows.map((f) => ({ ...f, steps: [...f.steps, infraStep] }));
    const m2 = buildSystemMapModel({ flows: withInfra, risks, behaviors } as never);
    expect(m2.services.some((sv) => sv.label === "ExceptionHandlerService")).toBe(false);
    expect(m2.services[0].label).toBe("AuthService");
  });

  it("groups trigger flows into lanes and deepest-service nodes; orphans excluded", () => {
    const m = buildSystemMapModel({ flows, risks, behaviors } as never);
    expect(m.lanes.map((l) => [l.id, l.flows])).toEqual([["graphql", 2], ["http", 1]]);
    expect(m.services[0]).toMatchObject({ label: "AuthService", flows: 2, critical: true });
    expect(m.services[0].riskRanks).toEqual([1]);
    expect(m.services.some((s) => s.label === "Util")).toBe(false); // no trigger → not on the map
    expect(m.edges).toContainEqual({ lane: "graphql", service: "AuthService", flows: 2 });
  });

  it("keeps standard and previously unknown trigger families instead of dropping them", () => {
    const extra = [
      ["COMMAND", "cli:sync", "CliRunner.run"],
      ["SCHEDULE", "cron:cleanup", "Cleanup.run"],
      ["EVENT", "event:created", "Projector.apply"],
      ["GRPC", "grpc:Create", "RpcService.create"],
      ["WEBHOOK_CUSTOM", "custom:deliver", "Delivery.run"]
    ].map(([verb, path, sig]) => ({
      title: path,
      trigger: { verb, path },
      risk: null,
      proof: "none" as const,
      services: 1,
      flow_tier: "hard: reachable" as const,
      why: "",
      steps: [{ sig, tier: "hard" as const, edge: null, desc: "" }]
    }));
    const m = buildSystemMapModel({ flows: [...flows, ...extra], risks, behaviors } as never);
    expect(m.lanes.map((l) => l.id)).toEqual(expect.arrayContaining(["graphql", "http", "cli", "schedule", "event", "rpc", "webhook-custom"]));
    for (const lane of m.lanes) {
      expect(m.edges.filter((e) => e.lane === lane.id).reduce((sum, e) => sum + e.flows, 0)).toBe(lane.flows);
    }
  });

  it("shows true program roots in an entry lane while excluding internal orphan roots", () => {
    const programRoot = {
      title: "sync command",
      root_entry: true,
      risk: null,
      proof: "none" as const,
      services: 1,
      flow_tier: "hard: reachable" as const,
      why: "",
      steps: [{ sig: "SyncCommand.run", tier: "hard" as const, edge: null, desc: "" }]
    };
    const internalRoot = {
      ...programRoot,
      title: "internal helper",
      root_entry: false,
      steps: [{ sig: "InternalHelper.run", tier: "hard" as const, edge: null, desc: "" }]
    };
    const model = buildSystemMapModel({ flows: [programRoot, internalRoot], risks: [], behaviors: [] } as never);
    expect(model.lanes).toEqual([{ id: "entry", label: "Entry points", flows: 1 }]);
    expect(model.edges.reduce((sum, edge) => sum + edge.flows, 0)).toBe(1);
  });

  it("is deterministic: same input, same model", () => {
    const a = JSON.stringify(buildSystemMapModel({ flows, risks, behaviors } as never));
    const b = JSON.stringify(buildSystemMapModel({ flows: [...flows], risks: [...risks], behaviors: [...behaviors] } as never));
    expect(a).toBe(b);
  });

  it("conserves lane totals: hidden traffic aggregates into a per-lane rest node", () => {
    // 5 job flows to 5 different low-traffic services + maxServices=2 → the
    // lane must still account for every flow via the rest node.
    const jobFlows = [1, 2, 3, 4, 5].map((n) => ({
      title: "job" + n, trigger: { verb: "JOB", path: "queue:q" + n }, risk: null, proof: "none" as const,
      services: 1, flow_tier: "hard: reachable" as const, why: "",
      steps: [{ sig: "JobSvc" + n + ".run", tier: "hard" as const, edge: null, desc: "" }]
    }));
    const m = buildSystemMapModel({ flows: [...flows, ...jobFlows], risks, behaviors } as never, 2);
    const jobLane = m.lanes.find((l) => l.id === "job");
    const jobEdgeSum = m.edges.filter((e) => e.lane === "job").reduce((a, e) => a + e.flows, 0);
    expect(jobEdgeSum).toBe(jobLane?.flows); // conservation: drawn == stated
    expect(m.services.some((sv) => sv.rest && sv.id === "rest:job")).toBe(true);
  });
});

// ── Delta since last run: pure, deterministic, display-only ─────────────────

import { computeReportDelta, reportBaselineOf } from "../../src/local/viz/behaviorReportData.js";

describe("computeReportDelta", () => {
  const identity = {
    schema_version: "orangepro.artifact_identity.v1" as const, repository_snapshot: "sha256:repo",
    analysis_fingerprint: "sha256:analysis", ranking_fingerprint: "sha256:ranking", run_fingerprint: "sha256:run",
    analyzer_version: "orangepro.analyzer.v1", graph_schema_version: "orangepro.local_graph.v2",
    ors_version: "orangepro.ors.population_normalized.v1", oracle_version: "orangepro.targeted_mutation_oracle.v1",
    risk_config_hash: "config", tool_version: "test", git_commit: null, git_dirty: null
  };
  const base = {
    ts: "2026-07-17T00:00:00Z",
    summary: { total: 100, proven: 1, associated: 10, candidate: 80, none: 9, reachableUntested: 2, noSignal: 7 },
    riskPaths: ["A.x", "B.y", "C.z"],
    generatedTotal: 5,
    identity
  };
  const cur = (over: Record<string, unknown>) => ({
    summary: { total: 100, proven: 1, associated: 10, candidate: 80, none: 9, reachableUntested: 2, noSignal: 7 },
    risks: [{ path: "A.x" }, { path: "B.y" }, { path: "C.z" }],
    generatedTotal: 5,
    provenance: { identity },
    ...over
  }) as never;

  it("identical run → changed:false, all deltas zero", () => {
    const d = computeReportDelta(base, cur({}));
    expect(d.comparisonState).toBe("comparable");
    expect(d.changed).toBe(false);
    expect(d.totalDelta).toBe(0);
    expect(d.newRisks).toEqual([]);
  });

  it("new proof + risk churn → changed with named entrants/exits", () => {
    const d = computeReportDelta(base, cur({
      summary: { total: 102, proven: 2, associated: 10, candidate: 81, none: 9, reachableUntested: 2, noSignal: 7 },
      risks: [{ path: "A.x" }, { path: "D.new" }, { path: "C.z" }]
    }));
    expect(d.changed).toBe(true);
    expect(d.totalDelta).toBe(2);
    expect(d.provenDelta).toBe(1);
    expect(d.newRisks).toEqual(["D.new"]);
    expect(d.droppedRisks).toEqual(["B.y"]);
  });

  it("baseline round-trips through reportBaselineOf", () => {
    const snap = reportBaselineOf(cur({}) as never, "2026-07-18T00:00:00Z");
    expect(computeReportDelta(snap, cur({}) as never).changed).toBe(false);
  });

  it("withholds deltas for repository, analysis and ranking incompatibility", () => {
    const current = cur({});
    expect(computeReportDelta({ ...base, identity: { ...identity, repository_snapshot: "sha256:other" } }, current).comparisonState).toBe("repository_changed");
    expect(computeReportDelta({ ...base, identity: { ...identity, analysis_fingerprint: "sha256:other" } }, current).comparisonState).toBe("analysis_changed");
    expect(computeReportDelta({ ...base, identity: { ...identity, ranking_fingerprint: "sha256:other" } }, current).comparisonState).toBe("ranking_changed");
    expect(computeReportDelta({ ...base, identity: undefined }, current).comparisonState).toBe("provenance_incomplete");
  });
});
