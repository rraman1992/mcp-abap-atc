import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { connectSapSystemTool, connectSapSystem } from "./tools/connect.js";
import {
  listAtcVariantsTool,
  listAtcVariants,
  listVariantsSchema,
} from "./tools/list-variants.js";
import {
  runAtcTool,
  runAtcTool_handler,
  runAtcSchema,
} from "./tools/run-atc.js";
import {
  showFindingsTool,
  showFindings,
  showFindingsSchema,
} from "./tools/show-findings.js";
import {
  suggestFixTool,
  suggestFix,
  suggestFixSchema,
} from "./tools/suggest-fix.js";
import {
  applyFixTool,
  applyFix,
  applyFixSchema,
} from "./tools/apply-fix.js";

import { logger } from "./utils/logger.js";
import { toErrorMessage } from "./utils/errors.js";

export function createServer(): Server {
  const server = new Server(
    { name: "mcp-abap-atc", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      connectSapSystemTool,
      listAtcVariantsTool,
      runAtcTool,
      showFindingsTool,
      suggestFixTool,
      applyFixTool,
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const input = (args ?? {}) as Record<string, unknown>;

    logger.debug("Tool called", { tool: name });

    try {
      let content: string;

      switch (name) {
        case "connect_sap_system":
          content = await connectSapSystem();
          break;

        case "list_atc_variants":
          content = await listAtcVariants(
            listVariantsSchema.parse(input)
          );
          break;

        case "run_atc":
          content = await runAtcTool_handler(runAtcSchema.parse(input));
          break;

        case "show_findings":
          content = await showFindings(showFindingsSchema.parse(input));
          break;

        case "suggest_fix":
          content = await suggestFix(suggestFixSchema.parse(input));
          break;

        case "apply_fix":
          content = await applyFix(applyFixSchema.parse(input));
          break;

        default:
          throw new Error(`Unknown tool: ${name}`);
      }

      return {
        content: [{ type: "text" as const, text: content }],
      };
    } catch (err) {
      const message = toErrorMessage(err);
      logger.error("Tool error", { tool: name, error: message });

      if (err instanceof z.ZodError) {
        const details = err.errors.map((e) => `${e.path.join(".")}: ${e.message}`).join("; ");
        return {
          content: [{ type: "text" as const, text: `Validation error: ${details}` }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text" as const, text: message }],
        isError: true,
      };
    }
  });

  return server;
}
