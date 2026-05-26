import { z } from "zod";
import { runAtc } from "../adt/atc.js";
import { toErrorMessage, AdtError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import type { ScopeType } from "../adt/types.js";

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
    .describe("Name of the object to check (e.g. package name, class name, program name)"),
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
    "Execute ATC checks on an ABAP object using a specific check variant. The variant parameter is REQUIRED — use list_atc_variants first to see available variants. Returns a run ID and findings.",
  inputSchema: {
    type: "object" as const,
    properties: {
      variant: {
        type: "string",
        description:
          "ATC check variant name (REQUIRED). Use list_atc_variants to see available variants.",
      },
      scopeType: {
        type: "string",
        enum: ["package", "class", "program", "function_group", "transport"],
        description: "Type of ABAP object scope",
      },
      scopeName: {
        type: "string",
        description: "Name of the ABAP object to check",
      },
      maxFindings: {
        type: "number",
        description: "Maximum findings to return (default: 100, max: 500)",
      },
    },
    required: ["variant", "scopeType", "scopeName"],
  },
};

export async function runAtcTool_handler(input: z.infer<typeof runAtcSchema>): Promise<string> {
  const parsed = runAtcSchema.safeParse(input);
  if (!parsed.success) {
    const firstError = parsed.error.errors[0];
    throw new Error(firstError?.message ?? "Invalid parameters for run_atc");
  }

  const { variant, scopeType, scopeName, maxFindings } = parsed.data;

  if (!variant || variant.trim() === "") {
    throw new Error(
      "Variant name is required. Use list_atc_variants to see available variants."
    );
  }

  logger.info("Running ATC", { variant, scopeType, scopeName, maxFindings });

  try {
    const result = await runAtc(variant, scopeType as ScopeType, scopeName, maxFindings ?? 100);

    const priorityCount = { errors: 0, warnings: 0, info: 0 };
    for (const f of result.findings) {
      if (f.priority === 1) priorityCount.errors++;
      else if (f.priority === 2) priorityCount.warnings++;
      else priorityCount.info++;
    }

    const summary = [
      `ATC Run Complete`,
      `Run ID: ${result.runId}`,
      `Variant: ${variant}`,
      `Scope: ${scopeType} "${scopeName}"`,
      `Total findings: ${result.findingsCount}`,
      `  Errors (P1):   ${priorityCount.errors}`,
      `  Warnings (P2): ${priorityCount.warnings}`,
      `  Info (P3):     ${priorityCount.info}`,
      "",
      result.findingsCount > 0
        ? `Use show_findings with runId="${result.runId}" to see detailed findings.`
        : "No findings — clean check.",
    ];

    return summary.join("\n");
  } catch (err) {
    const rawBody = err instanceof AdtError ? err.rawBody : undefined;
    logger.error("ATC run failed", { error: toErrorMessage(err), rawBody });
    throw new Error(`ATC run failed: ${toErrorMessage(err)}${rawBody ? `\nServer response: ${rawBody}` : ""}`);
  }
}
