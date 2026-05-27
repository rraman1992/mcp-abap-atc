export interface AdtSystemInfo {
  systemId: string;
  host: string;
  client: string;
  user: string;
  release: string;
  kernel: string;
  systemType: "development" | "quality" | "production" | "unknown";
}

export interface AdtAtcVariant {
  variantName: string;
  description: string;
  isCleanCore: boolean;
}

export interface AtcFinding {
  checkId: string;
  priority: 1 | 2 | 3;
  objectUri: string;
  objectName: string;
  line: number;
  column: number;
  message: string;
  checkTitle: string;
  category: string;
  packageName: string;
  refObjName: string;
  refObjType: string;
  refPackage: string;
  appComponent: string;
  successor: string;
}

export interface AtcRunResult {
  runId: string;
  status: "completed" | "running" | "error";
  findingsCount: number;
  findings: AtcFinding[];
}

export interface FixSuggestion {
  explanation: string;
  beforeCode: string;
  afterCode: string;
  diffSummary: string;
  references: string[];
  confidence: "high" | "medium" | "low";
}

export interface ApplyFixResult {
  success: boolean;
  message: string;
  activationStatus: "activated" | "inactive" | "error" | "skipped";
  warnings: string[];
}

export interface AdtLockResult {
  lockHandle: string;
  lockOwner?: string;
}

export interface AdtActivationMessage {
  type: "error" | "warning" | "info";
  message: string;
  objectUri?: string;
}

export interface AdtDiscoveryResponse {
  workspaceData?: {
    systemId?: string;
    systemType?: string;
    release?: string;
  };
}

export type ScopeType = "package" | "class" | "program" | "function_group" | "transport";

export const ADT_TYPE_MAP: Record<ScopeType, string> = {
  package: "DEVC/K",
  class: "CLAS/OC",
  program: "PROG/P",
  function_group: "FUGR/F",
  transport: "R3TR/CORR",
};

export const ADT_PATH_MAP: Record<ScopeType, string> = {
  package: "packages",
  class: "oo/classes",
  program: "programs/programs",
  function_group: "functions/groups",
  transport: "cts/transportrequests",
};
