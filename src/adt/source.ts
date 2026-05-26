import { getClient } from "./client.js";
import { logger } from "../utils/logger.js";
import { AdtError, LockError, ActivationError } from "../utils/errors.js";
import type { AdtLockResult, AdtActivationMessage } from "./types.js";

type ObjectCategory = "class" | "program" | "interface" | "function_group" | "include";

function detectObjectCategory(objectUri: string): ObjectCategory {
  const lower = objectUri.toLowerCase();
  if (lower.includes("/oo/classes/") || lower.includes("clas")) return "class";
  if (lower.includes("/oo/interfaces/") || lower.includes("intf")) return "interface";
  if (lower.includes("/functions/groups/") || lower.includes("fugr")) return "function_group";
  if (lower.includes("/programs/includes/") || lower.includes("incl")) return "include";
  return "program";
}

function buildSourceUrl(objectUri: string): string {
  const category = detectObjectCategory(objectUri);

  if (category === "class") {
    const match = objectUri.match(/\/oo\/classes\/([^/?]+)/i);
    const name = match?.[1] ?? objectUri.split("/").pop() ?? "";
    return `/oo/classes/${encodeURIComponent(name)}/source/main`;
  }

  if (category === "interface") {
    const match = objectUri.match(/\/oo\/interfaces\/([^/?]+)/i);
    const name = match?.[1] ?? objectUri.split("/").pop() ?? "";
    return `/oo/interfaces/${encodeURIComponent(name)}/source/main`;
  }

  if (category === "function_group") {
    const match = objectUri.match(/\/functions\/groups\/([^/?]+)/i);
    const name = match?.[1] ?? objectUri.split("/").pop() ?? "";
    return `/functions/groups/${encodeURIComponent(name)}/source/main`;
  }

  const match = objectUri.match(/\/programs\/programs\/([^/?]+)/i);
  const name = match?.[1] ?? objectUri.split("/").pop() ?? "";
  return `/programs/programs/${encodeURIComponent(name)}/source/main`;
}

function buildLockUrl(objectUri: string): string {
  const category = detectObjectCategory(objectUri);

  if (category === "class") {
    const match = objectUri.match(/\/oo\/classes\/([^/?]+)/i);
    const name = match?.[1] ?? objectUri.split("/").pop() ?? "";
    return `/oo/classes/${encodeURIComponent(name)}`;
  }

  if (category === "interface") {
    const match = objectUri.match(/\/oo\/interfaces\/([^/?]+)/i);
    const name = match?.[1] ?? objectUri.split("/").pop() ?? "";
    return `/oo/interfaces/${encodeURIComponent(name)}`;
  }

  const match = objectUri.match(/\/programs\/programs\/([^/?]+)/i);
  const name = match?.[1] ?? objectUri.split("/").pop() ?? "";
  return `/programs/programs/${encodeURIComponent(name)}`;
}

export async function readSource(objectUri: string): Promise<string> {
  const client = getClient();
  const sourceUrl = buildSourceUrl(objectUri);

  logger.debug("Reading source", { sourceUrl });

  const source = await client.get<string>(sourceUrl, {
    headers: { Accept: "text/plain" },
  });

  return typeof source === "string" ? source : String(source);
}

export function extractCodeContext(
  fullSource: string,
  targetLine: number,
  contextLines: number = 15
): string {
  const lines = fullSource.split("\n");
  const start = Math.max(0, targetLine - 1 - contextLines);
  const end = Math.min(lines.length, targetLine + contextLines);
  return lines.slice(start, end).join("\n");
}

export async function lockObject(objectUri: string): Promise<AdtLockResult> {
  const client = getClient();
  const lockUrl = buildLockUrl(objectUri);

  logger.debug("Locking object", { lockUrl });

  try {
    const res = await client.post<string>(
      `${lockUrl}?_action=LOCK&accessMode=MODIFY`,
      undefined,
      {
        headers: {
          Accept: "application/vnd.sap.as+xml; dataname=com.sap.adt.lock.result;charset=utf8",
          "Content-Type": "application/vnd.sap.as+xml; dataname=com.sap.adt.lock.result;charset=utf8",
        },
      }
    );

    type LockXml = {
      "lockResult"?: {
        "@_lockHandle"?: string;
        "lockHandle"?: string;
      };
      "DATA"?: {
        "LOCK_HANDLE"?: string;
      };
    };

    const parsed = client.parseXml<LockXml>(
      typeof res.data === "string" ? res.data : JSON.stringify(res.data)
    );

    const handle =
      String(
        parsed["lockResult"]?.["@_lockHandle"] ??
          parsed["lockResult"]?.["lockHandle"] ??
          parsed["DATA"]?.["LOCK_HANDLE"] ??
          ""
      );

    if (!handle) {
      throw new LockError("Lock succeeded but no lock handle returned");
    }

    logger.debug("Object locked", { handle });
    return { lockHandle: handle };
  } catch (err) {
    if (err instanceof AdtError && err.statusCode === 409) {
      const lockHolder = err.adtMessage?.match(/locked by user ([^\s,]+)/i)?.[1];
      throw new LockError(
        `Object is locked${lockHolder ? ` by user ${lockHolder}` : ""}`,
        lockHolder
      );
    }
    throw err;
  }
}

export async function writeSource(
  objectUri: string,
  source: string,
  lockHandle: string,
  transportRequest: string
): Promise<void> {
  const client = getClient();
  const sourceUrl = buildSourceUrl(objectUri);

  logger.debug("Writing source", { sourceUrl, transport: transportRequest });

  await client.put<void>(sourceUrl, source, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Lock-Handle": lockHandle,
    },
    params: { corrNr: transportRequest },
  });

  logger.debug("Source written successfully");
}

export async function activateObject(objectUri: string): Promise<AdtActivationMessage[]> {
  const client = getClient();

  const name = objectUri.split("/").pop() ?? objectUri;
  const activationXml = `<?xml version="1.0" encoding="utf-8"?>
<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">
  <adtcore:objectReference adtcore:uri="${objectUri}" adtcore:name="${name}"/>
</adtcore:objectReferences>`;

  logger.debug("Activating object", { objectUri });

  try {
    const res = await client.post<string>("/activation", activationXml, {
      headers: {
        Accept: "application/xml",
        "Content-Type": "application/xml",
      },
    });

    const messages = parseActivationMessages(
      client.parseXml.bind(client),
      typeof res.data === "string" ? res.data : String(res.data)
    );

    const errors = messages.filter((m) => m.type === "error");
    if (errors.length > 0) {
      throw new ActivationError(
        `Activation failed: ${errors[0]?.message ?? "unknown error"}`,
        errors.map((e) => e.message)
      );
    }

    return messages;
  } catch (err) {
    if (err instanceof ActivationError) throw err;
    if (err instanceof AdtError) {
      throw new ActivationError(`Activation request failed: ${err.message}`, [err.message]);
    }
    throw err;
  }
}

function parseActivationMessages(
  parseXmlFn: <T>(s: string) => T,
  xml: string
): AdtActivationMessage[] {
  if (!xml || xml.trim() === "") return [];

  type ActivationXml = {
    "messages"?: {
      "message"?: Array<ActivationMsg> | ActivationMsg;
    };
  };

  type ActivationMsg = {
    "@_type"?: string;
    "@_text"?: string;
    "@_objUri"?: string;
    "text"?: string;
  };

  const parsed = parseXmlFn<ActivationXml>(xml);
  const msgContainer = parsed["messages"]?.["message"];
  if (!msgContainer) return [];

  const rawMsgs = Array.isArray(msgContainer) ? msgContainer : [msgContainer];

  return rawMsgs.map((m) => {
    const uri = m["@_objUri"] !== undefined ? String(m["@_objUri"]) : undefined;
    const base: AdtActivationMessage = {
      type: String(m["@_type"] ?? "info").toLowerCase() as AdtActivationMessage["type"],
      message: String(m["@_text"] ?? m["text"] ?? ""),
    };
    if (uri !== undefined) base.objectUri = uri;
    return base;
  });
}

export async function unlockObject(objectUri: string, lockHandle: string): Promise<void> {
  const client = getClient();
  const lockUrl = buildLockUrl(objectUri);

  logger.debug("Unlocking object", { lockUrl });

  try {
    await client.delete(`${lockUrl}?_action=UNLOCK&lockHandle=${encodeURIComponent(lockHandle)}`);
    logger.debug("Object unlocked");
  } catch (err) {
    logger.warn("Unlock failed (non-fatal)", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
