import { z } from "zod";
import { discoverSystem } from "../adt/atc.js";
import { resetClient } from "../adt/client.js";
import { toErrorMessage } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

export const connectSapSystemSchema = z.object({});

export const connectSapSystemTool = {
  name: "connect_sap_system",
  description:
    "Validate connectivity to the SAP ABAP system and return system information (SID, release, system type). Uses environment variables SAP_HOST, SAP_PORT, SAP_CLIENT, SAP_USER, SAP_PASSWORD.",
  inputSchema: {
    type: "object" as const,
    properties: {},
    required: [],
  },
};

export async function connectSapSystem(): Promise<string> {
  resetClient();
  logger.info("Connecting to SAP system");

  try {
    const info = await discoverSystem();
    logger.info("Connection successful", {
      systemId: info.systemId,
      systemType: info.systemType,
    });

    const warning =
      info.systemType === "production"
        ? "\n\n⚠️  WARNING: This is a PRODUCTION system. apply_fix is disabled."
        : "";

    return JSON.stringify(
      {
        systemId: info.systemId,
        host: info.host,
        client: info.client,
        user: info.user,
        release: info.release,
        kernel: info.kernel,
        systemType: info.systemType,
        connected: true,
        warning: info.systemType === "production" ? "apply_fix disabled on production" : null,
      },
      null,
      2
    ) + warning;
  } catch (err) {
    logger.error("Connection failed", { error: toErrorMessage(err) });
    throw new Error(`Failed to connect to SAP system: ${toErrorMessage(err)}`);
  }
}
