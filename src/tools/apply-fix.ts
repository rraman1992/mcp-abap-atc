import { z } from "zod";
import { lockObject, writeSource, activateObject, unlockObject } from "../adt/source.js";
import { discoverSystem } from "../adt/atc.js";
import { getClient } from "../adt/client.js";
import { logger } from "../utils/logger.js";
import { toErrorMessage, ProductionSystemError, LockError, ActivationError } from "../utils/errors.js";

export const applyFixSchema = z.object({
  objectUri: z
    .string()
    .min(1)
    .describe("ADT URI of the object to modify (from the ATC finding)"),
  afterCode: z
    .string()
    .min(1)
    .describe("Complete corrected source code of the object"),
  transportRequest: z
    .string()
    .regex(/^[A-Z0-9]{3}K\d{6}$/, "Transport request must match format like S4DK900123")
    .describe("Transport request number (e.g. S4DK900123). Required — local objects ($TMP) cannot be modified."),
  activate: z
    .boolean()
    .optional()
    .default(true)
    .describe("Whether to activate the object after saving (default: true)"),
});

const DRY_RUN = process.env["DRY_RUN"] === "true";

let cachedSystemType: string | null = null;

async function getSystemType(): Promise<string> {
  if (cachedSystemType !== null) return cachedSystemType;
  const info = await discoverSystem();
  cachedSystemType = info.systemType;
  return info.systemType;
}

export const applyFixTool = {
  name: "apply_fix",
  description:
    "Apply an approved fix to the SAP system by writing corrected source code to a single object. " +
    "Requires a transport request. Disabled on production systems. " +
    "SAFETY: Process one object at a time — loop and get user approval for each.",
  inputSchema: {
    type: "object" as const,
    properties: {
      objectUri: {
        type: "string",
        description: "ADT URI of the object to modify",
      },
      afterCode: {
        type: "string",
        description: "Complete corrected source code",
      },
      transportRequest: {
        type: "string",
        description: "Transport request number (e.g. S4DK900123)",
      },
      activate: {
        type: "boolean",
        description: "Activate after saving (default: true)",
      },
    },
    required: ["objectUri", "afterCode", "transportRequest"],
  },
};

export async function applyFix(input: z.infer<typeof applyFixSchema>): Promise<string> {
  const parsed = applyFixSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(parsed.error.errors[0]?.message ?? "Invalid parameters");
  }

  const { objectUri, afterCode, transportRequest, activate } = parsed.data;
  const config = getClient().getConfig();
  const user = config.user;

  if (transportRequest.toUpperCase().includes("TMP") || transportRequest === "$TMP") {
    logger.audit(user, objectUri, transportRequest, "fail", "Local object rejected");
    throw new Error(
      "Local objects ($TMP) cannot be used as transport. " +
        "Assign the object to a proper transport request before applying fixes."
    );
  }

  const systemType = await getSystemType();
  if (systemType === "production") {
    logger.audit(user, objectUri, transportRequest, "fail", "Production system blocked");
    throw new ProductionSystemError("PRODUCTION");
  }

  if (DRY_RUN) {
    logger.info("DRY RUN: apply_fix called", { objectUri, transport: transportRequest });
    logger.audit(user, objectUri, transportRequest, "success", "DRY_RUN");
    return [
      `DRY RUN MODE — no changes applied`,
      `Object: ${objectUri}`,
      `Transport: ${transportRequest}`,
      `Activate: ${activate}`,
      ``,
      `Source code that would be written (${afterCode.split("\n").length} lines):`,
      "```abap",
      afterCode.substring(0, 500) + (afterCode.length > 500 ? "\n... [truncated]" : ""),
      "```",
      ``,
      `Set DRY_RUN=false to actually apply changes.`,
    ].join("\n");
  }

  logger.info("Applying fix", { objectUri, transport: transportRequest, activate });

  let lockHandle: string | null = null;
  const warnings: string[] = [];

  try {
    const lockResult = await lockObject(objectUri);
    lockHandle = lockResult.lockHandle;

    await writeSource(objectUri, afterCode, lockHandle, transportRequest);

    let activationStatus: "activated" | "inactive" | "error" | "skipped" = "inactive";

    if (activate) {
      try {
        const messages = await activateObject(objectUri);
        activationStatus = "activated";
        for (const msg of messages) {
          if (msg.type === "warning") warnings.push(msg.message);
        }
      } catch (err) {
        if (err instanceof ActivationError) {
          activationStatus = "error";
          warnings.push(...err.activationMessages);
          logger.warn("Activation failed, source saved as inactive", {
            errors: err.activationMessages,
          });
        } else {
          throw err;
        }
      }
    } else {
      activationStatus = "skipped";
    }

    logger.audit(user, objectUri, transportRequest, "success");

    const lines = [
      `Fix Applied Successfully`,
      `Object: ${objectUri}`,
      `Transport: ${transportRequest}`,
      `Activation: ${activationStatus.toUpperCase()}`,
    ];

    if (warnings.length > 0) {
      lines.push(``, `Warnings:`);
      lines.push(...warnings.map((w) => `  ⚠️  ${w}`));
    }

    if (activationStatus === "error") {
      lines.push(
        ``,
        `⚠️  Source was saved but activation failed. `,
        `Fix the syntax errors shown above, then re-run apply_fix or activate manually in SE80/ABAP Development Tools.`
      );
    }

    return lines.join("\n");
  } catch (err) {
    logger.audit(user, objectUri, transportRequest, "fail", toErrorMessage(err));

    if (err instanceof LockError) {
      throw new Error(
        `Cannot lock ${objectUri}: ${err.message}. ` +
          (err.lockHolder
            ? `Ask user ${err.lockHolder} to release the lock.`
            : "Check if another session has the object locked.")
      );
    }
    if (err instanceof ProductionSystemError) throw err;

    throw new Error(`Failed to apply fix: ${toErrorMessage(err)}`);
  } finally {
    if (lockHandle) {
      await unlockObject(objectUri, lockHandle);
    }
  }
}
