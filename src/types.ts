export const MODEL_SLUG = 'gpt-6.2-sol' as const;

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const INTAKE_EFFORTS = ['medium', 'high', 'xhigh'] as const;
export type IntakeEffort = (typeof INTAKE_EFFORTS)[number];

export const RISK_FLAGS = [
  'none',
  'ambiguous_spec',
  'breaking_api',
  'destructive',
  'broad_scope',
] as const;
export type RiskFlag = (typeof RISK_FLAGS)[number];
export type NonNoneRiskFlag = Exclude<RiskFlag, 'none'>;

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export type AuthResolution =
  | { readonly kind: 'api_key'; readonly source: 'CODEX_API_KEY' | 'OPENAI_API_KEY' }
  | { readonly kind: 'subscription_fallback' };

export interface UnresolvedDecision {
  readonly question: string;
  readonly why_it_matters: string;
  readonly options: readonly string[];
  readonly recommended_default: string;
}

export interface IntakePayload {
  readonly objective: string;
  readonly in_scope_files: readonly string[];
  readonly explicit_constraints: readonly string[];
  readonly non_goals: readonly string[];
  readonly material_assumptions: readonly string[];
  readonly unresolved_decisions: readonly UnresolvedDecision[];
  readonly acceptance_checks: readonly string[];
  readonly risk_flags: readonly RiskFlag[];
  readonly proposed_plan_summary: string;
}

export type GateDecision =
  | { readonly kind: 'auto_pass'; readonly reason: string }
  | {
      readonly kind: 'ask_user';
      readonly reason: string;
      readonly decisions: readonly UnresolvedDecision[];
      readonly riskFlags: readonly NonNoneRiskFlag[];
    };

export interface ClarificationAnswer {
  readonly question: string;
  readonly answer: string;
}

export interface TaskContract {
  readonly runId: string;
  readonly createdAt: string;
  readonly originalRequest: string;
  readonly objective: string;
  readonly inScopeFiles: readonly string[];
  readonly explicitConstraints: readonly string[];
  readonly nonGoals: readonly string[];
  readonly materialAssumptions: readonly string[];
  readonly clarifications: readonly ClarificationAnswer[];
  readonly acceptanceChecks: readonly string[];
  readonly proposedPlanSummary: string;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

export type VerificationCheckResult =
  | {
      readonly status: 'passed';
      readonly name: string;
      readonly command: string;
      readonly durationMs: number;
    }
  | {
      readonly status: 'failed';
      readonly name: string;
      readonly command: string;
      readonly durationMs: number;
      readonly exitCode: number | null;
      readonly outputTail: string;
    }
  | {
      readonly status: 'skipped';
      readonly name: string;
      readonly reason: string;
    }
  | {
      readonly status: 'unavailable';
      readonly name: string;
      readonly reason: string;
    };

export interface SuppressionFinding {
  readonly file: string;
  readonly line: number;
  readonly pattern: string;
  readonly text: string;
}

export interface VerificationReport {
  readonly baselineDirtyCount: number;
  readonly changedByRun: readonly string[];
  readonly preExistingUnchanged: readonly string[];
  readonly outOfScopeFiles: readonly string[];
  readonly newSuppressions: readonly SuppressionFinding[];
  readonly checks: readonly VerificationCheckResult[];
  readonly overallPassed: boolean;
}
