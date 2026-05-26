import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";
import { logger } from "./utils/logger.js";

async function main(): Promise<void> {
  logger.info("Starting mcp-abap-atc server");

  const server = createServer();
  const transport = new StdioServerTransport();

  await server.connect(transport);

  logger.info("mcp-abap-atc server running on stdio");

  process.on("SIGINT", async () => {
    logger.info("Shutting down mcp-abap-atc server");
    await server.close();
    process.exit(0);
  });
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Fatal error: ${message}\n`);
  process.exit(1);
});
