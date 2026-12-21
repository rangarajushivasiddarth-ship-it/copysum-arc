export type ClassifyVerdict =
  | "MISSING"
  | "GROUNDED"
  | "STRUCTURAL_MANGLE"
  | "PREFIX_TRUNCATION"
  | "WRONG_NEIGHBOR"
  | "AMBIGUOUS_MUTATION"
  | "SILENT_MUTATION"
  | "FABRICATED";

export interface ClassifyResult {
  verdict: ClassifyVerdict;
  dist: number | null;
}

export function classify(
  actualRaw: unknown,
  expectedRaw: unknown,
  allAnchors?: readonly string[],
  allowNumericNorm?: boolean
): ClassifyResult;

export interface VerifyOptions {
  keyField: string;
  fields?: string[];
  allowNumericNorm?: string[];
  contextRows?: Record<string, unknown>[];
}

export interface VerifyIssue {
  key: string;
  field: string;
  expected: string | null;
  actual: string | null;
  verdict: Exclude<ClassifyVerdict, "GROUNDED">;
  dist: number | null;
  actualOwner?: string[];
}

export interface VerifyReport {
  ok: boolean;
  verdict: "PASS" | "FAIL";
  checked: number;
  passed: number;
  missingKeys: string[];
  duplicateKeys: string[];
  unmatchedKeys: string[];
  issues: VerifyIssue[];
}

export function verifyBatch(
  actualRows: Record<string, unknown>[],
  targetRows: Record<string, unknown>[],
  options: VerifyOptions
): VerifyReport;

export interface VaultState {
  version: number;
  prefix: string;
  counter: number;
  entries: [string, string][];
}

export interface VaultOptions {
  prefix?: string;
  state?: VaultState;
}

export interface VaultStats {
  size: number;
  prefix: string;
}

export type VaultError =
  | { ok: false; reason: "MALFORMED_ALIAS"; token: string }
  | { ok: false; reason: "CHECKSUM_MISMATCH"; token: string; expectedCheck: string }
  | { ok: false; reason: "UNKNOWN_ALIAS"; token: string };

export type VaultBatchError = VaultError & { rowIndex: number; field: string };

export type UnsealResult =
  | { ok: true; token: string; value: string }
  | VaultError;

export interface Vault {
  seal(raw: string | number | boolean): string;
  sealText(
    text: string,
    values?: readonly (string | number | boolean | null | undefined)[]
  ): string;
  unseal(tokenRaw: string): UnsealResult;
  unsealText(text: string): { ok: boolean; text: string; errors: VaultError[] };
  unsealBatch(
    rows: Record<string, unknown>[],
    fields?: string[]
  ): { ok: boolean; rows: Record<string, unknown>[]; errors: VaultBatchError[] };
  toJSON(): VaultState;
  stats(): VaultStats;
}

export function createVault(options?: VaultOptions): Vault;

export interface GuardOptions {
  keyField: string;
  fields?: string[];
  sealFields?: string[];
  allowNumericNorm?: string[];
  prefix?: string;
  contextRows?: Record<string, unknown>[];
}

export interface GuardInspectResult {
  ok: boolean;
  verdict: "PASS" | "FAIL";
  vaultErrors: VaultBatchError[];
  unsealedRows: Record<string, unknown>[];
  report: VerifyReport;
}

export interface Guard {
  sealedRows: Record<string, unknown>[];
  sealText(text: string): string;
  inspect(
    modelRows: Record<string, unknown>[],
    targetRows: Record<string, unknown>[]
  ): GuardInspectResult;
  stats(): VaultStats;
}

export function createGuard(options: GuardOptions): Guard;

export function extractJsonArray(text: string): Record<string, unknown>[] | null;

export interface RunGuardedCallContext {
  sealedRows: Record<string, unknown>[];
  sealedPrompt?: string;
  targetKeys: string[];
  attempt: number;
  previousResult: RunGuardedAttempt | null;
  retryHint: string;
}

export interface RunGuardedAttempt {
  attempt: number;
  ok: boolean;
  verdict: "PASS" | "FAIL";
  parseError: boolean;
  rawPreview?: string | null;
  vaultErrors: VaultBatchError[];
  unsealedRows: Record<string, unknown>[];
  report: VerifyReport | null;
}

export interface RunGuardedOptions extends GuardOptions {
  contextRows: Record<string, unknown>[];
  targetRows: Record<string, unknown>[];
  promptText?: string;
  callModel(ctx: RunGuardedCallContext): Promise<unknown> | unknown;
  maxRetries?: number;
}

export interface RunGuardedResult extends RunGuardedAttempt {
  attempts: number;
  sealedPrompt?: string;
  stats: VaultStats;
  history: RunGuardedAttempt[];
}

export function runGuarded(options: RunGuardedOptions): Promise<RunGuardedResult>;

export function createCopysumServer(): import("node:http").Server;

export function startServer(options?: {
  host?: string;
  port?: number;
}): Promise<{ server: import("node:http").Server; url: string }>;
