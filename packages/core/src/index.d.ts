export type ClassifyVerdict =
  | "GROUNDED"
  | "MISSING"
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
  allAnchors?: unknown[],
  allowNumericNorm?: boolean
): ClassifyResult;

export interface VerifyBatchOptions {
  keyField: string;
  fields?: string[];
  allowNumericNorm?: string[];
  contextRows?: Record<string, any>[];
}

export interface VerifyIssue {
  key: string;
  field: string;
  expected: string;
  actual: string | null;
  verdict: Exclude<ClassifyVerdict, "GROUNDED">;
  dist: number | null;
  actualOwner?: string[];
  rowDist?: number;
  absRowDist?: number;
}

export interface VerifyBatchReport {
  ok: boolean;
  verdict: "PASS" | "FAIL";
  checked: number;
  passed: number;
  missingKeys: string[];
  duplicateKeys: string[];
  unmatchedKeys: (string | null)[];
  issues: VerifyIssue[];
}

export function verifyBatch(
  actualRows: Record<string, any>[],
  targetRows: Record<string, any>[],
  options: VerifyBatchOptions
): VerifyBatchReport;

export interface VaultState {
  prefix: string;
  [key: string]: unknown;
}

export interface VaultStats {
  prefix?: string;
  size?: number;
  aliases?: number;
  [key: string]: unknown;
}

export interface VaultError {
  token: string;
  reason: string;
  rowIndex?: number;
  field?: string;
  [key: string]: unknown;
}

export interface VaultUnsealResult {
  ok: boolean;
  value?: string;
  token?: string;
  reason?: string;
  [key: string]: unknown;
}

export interface VaultUnsealTextResult {
  ok: boolean;
  text: string;
  errors: VaultError[];
}

export interface VaultUnsealBatchResult {
  ok: boolean;
  rows: Record<string, any>[];
  errors: VaultError[];
}

export interface CreateVaultOptions {
  prefix?: string;
  state?: Record<string, any>;
}

export interface Vault {
  seal(value: unknown): string;
  sealText(text: string, values: unknown[]): string;
  unseal(token: string): VaultUnsealResult;
  unsealText(text: string): VaultUnsealTextResult;
  unsealBatch(
    rows: Record<string, any>[],
    fields?: string[]
  ): VaultUnsealBatchResult;
  toJSON(): VaultState;
  stats(): VaultStats;
}

export function createVault(options?: CreateVaultOptions): Vault;

export interface GuardStats {
  prefix?: string;
  size?: number;
  aliases?: number;
  leaked?: number;
  [key: string]: unknown;
}

export interface CreateGuardOptions {
  keyField: string;
  fields?: string[];
  sealFields?: string[];
  allowNumericNorm?: string[];
  prefix?: string;
  contextRows: Record<string, any>[];
}

export interface GuardInspectResult {
  ok: boolean;
  verdict: "PASS" | "FAIL";
  vaultErrors: VaultError[];
  unsealedRows: Record<string, any>[];
  report: VerifyBatchReport | null;
}

export interface Guard {
  sealedRows: Record<string, any>[];
  sealText(text: string): string;
  inspect(
    modelRows: Record<string, any>[],
    targetRows: Record<string, any>[]
  ): GuardInspectResult;
  stats(): GuardStats;
}

export function createGuard(options: CreateGuardOptions): Guard;

export type RowHashVerdict =
  | "INVALID_OUTPUT"
  | "EMPTY_OUTPUT"
  | "HASH_COLLISION"
  | "UNKNOWN_TARGET"
  | "MISSING_HASH"
  | "DUPLICATE_HASH"
  | "UNKNOWN_HASH"
  | "WRONG_TARGET_HASH"
  | "MISSING_ROW";

export type RowHashIssue =
  | { verdict: "INVALID_OUTPUT"; message: string }
  | { verdict: "EMPTY_OUTPUT"; message: string }
  | { verdict: "HASH_COLLISION"; hash: string }
  | { verdict: "UNKNOWN_TARGET"; hash: string }
  | { verdict: "MISSING_HASH"; index: number; actual: unknown }
  | { verdict: "DUPLICATE_HASH"; hash: string; count: number }
  | { verdict: "UNKNOWN_HASH"; index: number; hash: string }
  | { verdict: "WRONG_TARGET_HASH"; index: number; hash: string; sourceIndex: number }
  | { verdict: "MISSING_ROW"; hash: string }
  | {
      hash: string;
      field: string;
      expected: unknown;
      actual: unknown;
      verdict: Exclude<ClassifyVerdict, "GROUNDED">;
      dist: number | null;
      actualOwner?: string[];
      rowDist?: number;
      absRowDist?: number;
    };

export interface ComputeRowHashOptions {
  length?: number;
}

export interface AttachRowHashesOptions {
  hashFields: string[];
  hashField?: string;
  length?: number;
}

export interface VerifyRowHashesOptions {
  hashFields: string[];
  checkFields?: string[];
  targetRows?: Record<string, any>[] | null;
  hashField?: string;
  length?: number;
  allowNumericNorm?: string[];
}

export interface VerifyRowHashesReport {
  ok: boolean;
  verdict: "PASS" | "FAIL";
  hashField: string;
  length: number;
  hashesChecked: number;
  hashesPassed: number;
  checked: number;
  passed: number;
  issues: RowHashIssue[];
}

export function computeRowHash(
  row: Record<string, any>,
  hashFields: string[],
  options?: ComputeRowHashOptions
): string;

export function attachRowHashes<T extends Record<string, any>>(
  rows: T[],
  options: AttachRowHashesOptions
): Array<T & Record<string, any>>;

export function verifyRowHashes(
  extractedRows: unknown,
  sourceRows: Record<string, any>[],
  options: VerifyRowHashesOptions
): VerifyRowHashesReport;

export function extractJsonArray(text: unknown): Record<string, any>[] | null;

export type RunGuardedMode = "key" | "row-hash";
export type RetryStrategy = "initial" | "hint" | "isolate";

export type StickyIssue =
  | { verdict: "PARSE_ERROR" }
  | { verdict: "VAULT_ERROR"; rowIndex: number; field: string; reason: string }
  | VerifyIssue
  | RowHashIssue;

export interface RowHashStats {
  mode: "row-hash";
  hashField: string;
  hashLen: number;
  contextRows: number;
  targetRows: number;
  aliases: number;
  leaked: number;
}

export interface RunGuardedAttempt {
  attempt: number;
  mode: RunGuardedMode;
  ok: boolean;
  verdict: "PASS" | "FAIL";
  parseError: boolean;
  rawPreview?: string | null;
  vaultErrors: VaultError[];
  unsealedRows: Record<string, any>[];
  report: VerifyBatchReport | VerifyRowHashesReport | null;
  sticky: boolean;
  stickyIssues: StickyIssue[];
  retryRows: Record<string, any>[];
}

export interface CallModelContext {
  sealedRows: Record<string, any>[];
  sealedPrompt: string | undefined;
  targetKeys: string[];
  targetHashes: string[];
  attempt: number;
  previousResult: RunGuardedAttempt | null;
  retryHint: string;
  retryRows: Record<string, any>[];
  retryStrategy: RetryStrategy;
  sticky: boolean;
  stickyIssues: StickyIssue[];
}

export interface RunGuardedOptions {
  keyField?: string;
  hashFields?: string[];
  hashField?: string;
  hashLen?: number;
  fields?: string[];
  sealFields?: string[];
  allowNumericNorm?: string[];
  prefix?: string;
  contextRows: Record<string, any>[];
  targetRows: Record<string, any>[];
  promptText?: string;
  callModel: (
    context: CallModelContext
  ) =>
    | string
    | Record<string, any>[]
    | null
    | undefined
    | Promise<string | Record<string, any>[] | null | undefined>;
  maxRetries?: number;
  mergePartialRetry?: boolean;
}

export interface RunGuardedResult extends RunGuardedAttempt {
  attempts: number;
  sealedPrompt: string | undefined;
  stats: GuardStats | RowHashStats;
  history: RunGuardedAttempt[];
}

export function runGuarded(options: RunGuardedOptions): Promise<RunGuardedResult>;

export interface StartServerOptions {
  host?: string;
  port?: number;
}

export interface StartedServer {
  server: any;
  url: string;
}

export function createCopysumServer(): any;
export function startServer(options?: StartServerOptions): Promise<StartedServer>;
