import { z } from "zod";
import { listVariants } from "../adt/atc.js";
import { toErrorMessage } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export const listVariantsSchema = z.object({
  filter: z.string().optional().describe("Optional filter pattern for variant names"),
});

export const listAtcVariantsTool = {
  name: "list_atc_variants",
  description:
    "List all available ATC check variants in the connected SAP system. Use the variant names returned here as the 'variant' parameter in run_atc.",
  inputSchema: {
    type: "object" as const,
    properties: {
      filter: {
        type: "string",
        description: "Optional filter pattern for variant names (case-insensitive substring match)",
      },
    },
    required: [],
  },
};

export async function listAtcVariants(input: z.infer<typeof listVariantsSchema>): Promise<string> {
  logger.info("Listing ATC variants", { filter: input.filter });

  try {
    const variants = await listVariants(input.filter);

    if (variants.length === 0) {
      return input.filter
        ? `No ATC variants found matching filter: "${input.filter}"`
        : "No ATC variants found in system. Ensure ATC is configured.";
    }

    const cleanCore = variants.filter((v) => v.isCleanCore);
    const standard = variants.filter((v) => !v.isCleanCore);

    const lines: string[] = [
      `Found ${variants.length} ATC variant(s)${input.filter ? ` matching "${input.filter}"` : ""}:\n`,
    ];

    if (standard.length > 0) {
      lines.push("## Standard ATC Variants\n");
      for (const v of standard) {
        lines.push(`  • ${v.variantName}${v.description ? ` — ${v.description}` : ""}`);
      }
    }

    if (cleanCore.length > 0) {
      lines.push("\n## Clean Core / Cloud Readiness Variants\n");
      for (const v of cleanCore) {
        lines.push(`  • ${v.variantName}${v.description ? ` — ${v.description}` : ""}`);
      }
    }

    lines.push("\nUse a variant name with the run_atc tool.");

    return lines.join("\n");
  } catch (err) {
    logger.error("Failed to list variants", { error: toErrorMessage(err) });
    throw new Error(`Failed to list ATC variants: ${toErrorMessage(err)}`);
  }
}
