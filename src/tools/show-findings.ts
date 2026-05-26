import { z } from "zod";
import { getWorklist } from "../adt/atc.js";
import { toErrorMessage } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import type { AtcFinding } from "../adt/types.js";

export const showFindingsSchema = z.object({
  runId: z.string().min(1).describe("Run ID returned from run_atc"),
  filterPriority: z
    .number()
    .int()
    .min(1)
    .max(3)
    .optional()
    .describe("Show only findings at this priority level or higher (1=errors only, 2=errors+warnings, 3=all)"),
  filterCategory: z
    .string()
    .optional()
    .describe("Filter by category (security, performance, clean_core, naming, robustness, quality, modernization)"),
});

export const showFindingsTool = {
  name: "show_findings",
  description:
    "Display ATC findings from a completed run in structured format, grouped by object and sorted by priority. Use the runId from run_atc.",
  inputSchema: {
    type: "object" as const,
    properties: {
      runId: {
        type: "string",
        description: "Run ID returned from run_atc",
      },
      filterPriority: {
        type: "number",
        description: "Show only findings at this priority or higher (1=errors, 2=warnings+errors, 3=all)",
      },
      filterCategory: {
        type: "string",
        description: "Filter by category: security, performance, clean_core, naming, robustness, quality, modernization",
      },
    },
    required: ["runId"],
  },
};

const PRIORITY_LABEL: Record<1 | 2 | 3, string> = {
  1: "ERROR",
  2: "WARNING",
  3: "INFO",
};

const PRIORITY_ICON: Record<1 | 2 | 3, string> = {
  1: "🔴",
  2: "🟡",
  3: "🔵",
};

export async function showFindings(input: z.infer<typeof showFindingsSchema>): Promise<string> {
  const parsed = showFindingsSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(parsed.error.errors[0]?.message ?? "Invalid parameters");
  }

  const { runId, filterPriority, filterCategory } = parsed.data;

  logger.info("Fetching findings", { runId, filterPriority, filterCategory });

  try {
    const result = await getWorklist(runId);
    let findings = result.findings;

    if (filterPriority !== undefined) {
      findings = findings.filter((f) => f.priority <= filterPriority);
    }

    if (filterCategory) {
      const cat = filterCategory.toLowerCase();
      findings = findings.filter((f) => f.category.toLowerCase().includes(cat));
    }

    findings.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.objectName.localeCompare(b.objectName);
    });

    if (findings.length === 0) {
      return `No findings for run ${runId}${filterPriority ? ` at priority ≤ ${filterPriority}` : ""}${filterCategory ? ` in category "${filterCategory}"` : ""}.`;
    }

    const errCount = findings.filter((f) => f.priority === 1).length;
    const warnCount = findings.filter((f) => f.priority === 2).length;
    const infoCount = findings.filter((f) => f.priority === 3).length;

    const lines: string[] = [
      `ATC Findings — Run: ${runId}`,
      `Total: ${findings.length} | Errors: ${errCount} | Warnings: ${warnCount} | Info: ${infoCount}`,
      "",
    ];

    const grouped = new Map<string, AtcFinding[]>();
    for (const f of findings) {
      const key = f.objectName || f.objectUri;
      const existing = grouped.get(key) ?? [];
      existing.push(f);
      grouped.set(key, existing);
    }

    for (const [objName, objFindings] of grouped) {
      lines.push(`── ${objName}`);
      for (const f of objFindings) {
        const icon = PRIORITY_ICON[f.priority];
        const label = PRIORITY_LABEL[f.priority];
        lines.push(
          `   ${icon} [${label}] Line ${f.line}${f.column > 0 ? `:${f.column}` : ""} | ${f.checkId} | ${f.category.toUpperCase()}`
        );
        lines.push(`      ${f.message}`);
        lines.push(
          `      → Use suggest_fix with objectUri="${f.objectUri}" line=${f.line} checkId="${f.checkId}"`
        );
      }
      lines.push("");
    }

    return lines.join("\n");
  } catch (err) {
    logger.error("Failed to fetch findings", { error: toErrorMessage(err) });
    throw new Error(`Failed to fetch findings: ${toErrorMessage(err)}`);
  }
}
