import { rejectUnusedParameters, type UnusedParameterRule } from "./param-guard.js";

/**
 * Cross-mode parameter guards (A7). The consolidated tools read only part of
 * their input schema in each mode; a parameter the active mode does not read
 * is rejected instead of being dropped silently. The tables below are the
 * single source of truth for "which parameter is read where".
 */

type Args = Readonly<Record<string, unknown>>;

const TRACE_EXECUTION_ONLY: UnusedParameterRule = {
  params: ["maxDepth", "maxPaths"],
  appliesTo: 'mode "execution"',
};
const TRACE_BUSINESS_FLOW_ONLY: UnusedParameterRule = {
  params: ["boundaries", "maxHops", "maxFlows", "maxNodes"],
  appliesTo: 'mode "business-flow"',
};

export function guardTraceParams(args: Args): void {
  if (args["mode"] === "business-flow") {
    rejectUnusedParameters("causoryn_trace", 'in mode "business-flow"', args, [
      TRACE_EXECUTION_ONLY,
    ]);
    return;
  }
  rejectUnusedParameters("causoryn_trace", 'in mode "execution"', args, [
    TRACE_BUSINESS_FLOW_ONLY,
  ]);
}

export function guardMapSystemParams(args: Args): void {
  if (args["profile"] === "onboarding") {
    rejectUnusedParameters("causoryn_map_system", 'with profile "onboarding"', args, [
      {
        params: ["level", "filters", "maxNodes", "cursor"],
        appliesTo: 'profile "default" (the paginated map)',
      },
    ]);
    return;
  }
  rejectUnusedParameters("causoryn_map_system", 'with profile "default"', args, [
    { params: ["audience", "limits"], appliesTo: 'profile "onboarding"' },
  ]);
}

export function guardStatusParams(args: Args): void {
  if (args["action"] === "refresh") {
    rejectUnusedParameters("causoryn_status", 'with action "refresh"', args, [
      { params: ["jobId", "workspace"], appliesTo: 'action "inspect"' },
    ]);
    return;
  }
  rejectUnusedParameters("causoryn_status", 'with action "inspect"', args, [
    { params: ["mode"], appliesTo: 'action "refresh"' },
  ]);
}

export function guardContractsParams(args: Args): void {
  if (args["action"] === "drift") {
    rejectUnusedParameters("causoryn_contracts", 'with action "drift"', args, [
      { params: ["contracts", "snapshotId"], appliesTo: 'action "check"' },
    ]);
    return;
  }
  rejectUnusedParameters("causoryn_contracts", 'with action "check"', args, [
    { params: ["base", "target", "scope", "anchorFiles"], appliesTo: 'action "drift"' },
  ]);
}

/** A stored plan (preflightId) is content-addressed and carries no coverage reports. */
export function guardDeriveTestPlanParams(args: Args): void {
  if (args["preflightId"] === undefined) return;
  rejectUnusedParameters("causoryn_derive_test_plan", "with preflightId", args, [
    {
      params: ["coverageReports"],
      appliesTo: "changeSet calls (a stored plan is content-addressed and carries no coverage)",
    },
  ]);
}

/** Coverage reports feed the test plan, so a preflight that derives none cannot take them. */
export function guardPreflightCoverageParams(args: Args): void {
  if (args["includeTestPlan"] !== false) return;
  rejectUnusedParameters("causoryn_preflight_change", "when no test plan is derived", args, [
    {
      params: ["coverageReports"],
      appliesTo: "calls that derive a test plan (include with test-plan, or includeTestPlan not false)",
    },
  ]);
}

/** The three call shapes of causoryn_preflight_change. */
export type PreflightShape = "test-plan-only" | "impact-only" | "full";

/**
 * Classifies a preflight call. The narrow shapes keep their exact legacy
 * triggers (a lone include entry plus the identifying input); everything else
 * is the full manifest path.
 */
export function classifyPreflightShape(args: Args): PreflightShape {
  const include = args["include"];
  if (Array.isArray(include) && include.length === 1) {
    if (
      include[0] === "test-plan" &&
      args["preflightId"] !== undefined &&
      args["targetSymbols"] === undefined &&
      args["targetFiles"] === undefined
    ) {
      return "test-plan-only";
    }
    if (
      include[0] === "impact" &&
      args["intent"] === undefined &&
      args["targetSymbols"] !== undefined &&
      args["targetFiles"] === undefined
    ) {
      return "impact-only";
    }
  }
  return "full";
}

const PREFLIGHT_IMPACT_ONLY: UnusedParameterRule = {
  params: ["edgeKinds"],
  appliesTo:
    'the impact-only path (include: ["impact"] with targetSymbols and no intent or targetFiles)',
};
const PREFLIGHT_TEST_PLAN_ONLY: UnusedParameterRule = {
  params: ["maxCandidates", "preflightId"],
  appliesTo:
    'the test-plan-only path (include: ["test-plan"] with preflightId and no targetSymbols or targetFiles)',
};
const PREFLIGHT_FULL_ONLY_PARAMS = [
  "baseSnapshot",
  "coverageReports",
  "includeContracts",
  "includeTestPlan",
  "maxDisambiguationCandidates",
] as const;

export function guardPreflightParams(args: Args, shape: PreflightShape): void {
  const tool = "causoryn_preflight_change";
  if (shape === "test-plan-only") {
    rejectUnusedParameters(tool, "on the test-plan-only path", args, [
      { params: ["edgeKinds", "maxPaths", "maxNodes"], appliesTo: PREFLIGHT_IMPACT_ONLY.appliesTo },
      {
        params: ["intent", ...PREFLIGHT_FULL_ONLY_PARAMS],
        appliesTo: "the full manifest path (calls that are not a lone include entry)",
      },
    ]);
    return;
  }
  if (shape === "impact-only") {
    rejectUnusedParameters(tool, "on the impact-only path", args, [
      PREFLIGHT_TEST_PLAN_ONLY,
      {
        params: [...PREFLIGHT_FULL_ONLY_PARAMS],
        appliesTo: "the full manifest path (calls that are not a lone include entry)",
      },
    ]);
    return;
  }
  rejectUnusedParameters(tool, "on the full manifest path", args, [
    PREFLIGHT_IMPACT_ONLY,
    PREFLIGHT_TEST_PLAN_ONLY,
  ]);
  if (args["include"] !== undefined) {
    rejectUnusedParameters(tool, "on the full manifest path with include set", args, [
      { params: ["includeTestPlan"], appliesTo: "calls without include (include decides the test-plan section)" },
    ]);
  }
}
