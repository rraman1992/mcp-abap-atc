import { z } from "zod";
import { runAtc } from "../adt/atc.js";
import { toErrorMessage, AdtError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import type { ScopeType, AtcFinding } from "../adt/types.js";

export const runAtcSchema = z.object({
  variant: z
    .string()
    .min(1, "Variant name is required. Use list_atc_variants to see available variants.")
    .describe("ATC check variant name (REQUIRED). Use list_atc_variants to get available variants."),
  scopeType: z
    .enum(["package", "class", "program", "function_group", "transport"])
    .describe("Type of ABAP object to check"),
  scopeName: z
    .string()
    .min(1)
    .describe("Name of the object to check (e.g. ZTEST_CLEAN, ZCL_MY_CLASS, ZFUGR_UTILS)"),
  maxFindings: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .default(100)
    .describe("Maximum number of findings to return (default 100, max 500)"),
});

export const runAtcTool = {
  name: "run_atc",
  description:
    "Run ATC checks on a single ABAP object (program, class, function group, etc.) and return all findings in tabular format. Variant is REQUIRED — use list_atc_variants first.",
  inputSchema: {
    type: "object" as const,
    properties: {
      variant: {
        type: "string",
        description: "ATC check variant name (REQUIRED). Use list_atc_variants to see available variants.",
      },
      scopeType: {
        type: "string",
        enum: ["package", "class", "program", "function_group", "transport"],
        description: "Type of ABAP object",
      },
      scopeName: {
        type: "string",
        description: "Name of the ABAP object (e.g. ZTEST_CLEAN)",
      },
      maxFindings: {
        type: "number",
        description: "Maximum findings to return (default: 100, max: 500)",
      },
    },
    required: ["variant", "scopeType", "scopeName"],
  },
};

const PRIORITY_LABEL: Record<1 | 2 | 3, string> = { 1: "Error", 2: "Warning", 3: "Info" };
const PRIORITY_ICON: Record<1 | 2 | 3, string> = { 1: "🔴", 2: "🟡", 3: "🔵" };

function wrap(text: string, width: number): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length + word.length + 1 > width) {
      if (current) lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [""];
}

function row(label: string, value: string): string[] {
  const W = 64;
  const wrapped = wrap(value || "—", W);
  return wrapped.map((line, i) =>
    `│ ${(i === 0 ? label : "").padEnd(12)} │ ${line.padEnd(W)} │`
  );
}

function renderTable(findings: AtcFinding[], objectName: string, packageName: string): string {
  if (findings.length === 0) return "";

  const lines: string[] = [];

  for (const f of findings) {
    const prio = `${PRIORITY_ICON[f.priority]} ${PRIORITY_LABEL[f.priority]}`;
    const refObj = f.refObjType ? `${f.refObjType}  ${f.refObjName}` : f.refObjName;

    lines.push(
      `┌─────────────────────────────────────────────────────────────────────────────────┐`,
      `│ Priority: ${prio.padEnd(70)} │`,
      `├──────────────┬──────────────────────────────────────────────────────────────────┤`,
      ...row("Program",     objectName),
      ...row("Package",     packageName),
      ...row("Line",        f.line > 0 ? String(f.line) : "-"),
      `├──────────────┼──────────────────────────────────────────────────────────────────┤`,
      ...row("Check Title", f.checkTitle),
      ...row("Message",     f.message),
      `├──────────────┼──────────────────────────────────────────────────────────────────┤`,
      ...row("Ref Object",  refObj),
      ...row("Ref Package", f.refPackage),
      ...row("App Comp.",   f.appComponent),
      ...row("Successor",   f.successor),
      `└──────────────┴──────────────────────────────────────────────────────────────────┘`,
      "",
    );
  }

  return lines.join("\n");
}

export async function runAtcTool_handler(input: z.infer<typeof runAtcSchema>): Promise<string> {
  const parsed = runAtcSchema.safeParse(input);
  if (!parsed.success) {
    const firstError = parsed.error.errors[0];
    throw new Error(firstError?.message ?? "Invalid parameters for run_atc");
  }

  const { variant, scopeType, scopeName, maxFindings } = parsed.data;

  logger.info("Running ATC", { variant, scopeType, scopeName, maxFindings });

  try {
    const result = await runAtc(variant, scopeType as ScopeType, scopeName, maxFindings ?? 100);

    const errCount   = result.findings.filter((f) => f.priority === 1).length;
    const warnCount  = result.findings.filter((f) => f.priority === 2).length;
    const infoCount  = result.findings.filter((f) => f.priority === 3).length;

    const lines: string[] = [
      `ATC Results — ${scopeType.toUpperCase()}: ${scopeName.toUpperCase()}`,
      `Variant : ${variant}`,
      `Run ID  : ${result.runId}`,
      `Findings: ${result.findingsCount}  (🔴 Errors: ${errCount}  🟡 Warnings: ${warnCount}  🔵 Info: ${infoCount})`,
      "",
    ];

    if (result.findingsCount === 0) {
      lines.push("✅ No findings — object is clean.");
    } else {
      // Sort: errors first, then warnings, then info; within group by line number
      const sorted = [...result.findings].sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.line - b.line;
      });
      lines.push(renderTable(sorted, scopeName.toUpperCase(), result.findings[0]?.packageName ?? ""));
    }

    return lines.join("\n");
  } catch (err) {
    const rawBody = err instanceof AdtError ? err.rawBody : undefined;
    logger.error("ATC run failed", { error: toErrorMessage(err), rawBody });
    throw new Error(
      `ATC run failed: ${toErrorMessage(err)}${rawBody ? `\nServer response: ${rawBody}` : ""}`
    );
  }
}
