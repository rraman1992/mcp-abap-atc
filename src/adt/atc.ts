import { getClient } from "./client.js";
import { logger } from "../utils/logger.js";

import type {
  AdtSystemInfo,
  AdtAtcVariant,
  AtcFinding,
  AtcRunResult,
  ScopeType,
} from "./types.js";
import { ADT_PATH_MAP, ADT_TYPE_MAP } from "./types.js";

const CLEAN_CORE_VARIANT_PATTERNS = [
  "CLEAN_CORE",
  "S4_READY",
  "TIER_COMPATIBILITY",
  "CLOUD",
  "STEAMPUNK",
  "S4HANA_CLOUD",
];

function isCleanCoreVariant(name: string): boolean {
  const upper = name.toUpperCase();
  return CLEAN_CORE_VARIANT_PATTERNS.some((p) => upper.includes(p));
}

function detectSystemType(systemId: string, typeStr: string): AdtSystemInfo["systemType"] {
  const upper = (typeStr + systemId).toUpperCase();
  if (upper.includes("PROD") || upper.includes("PRD") || /P\d{2}/.test(systemId)) return "production";
  if (upper.includes("QA") || upper.includes("QUAL") || upper.includes("TEST")) return "quality";
  if (upper.includes("DEV") || upper.includes("DVL") || /D\d{2}/.test(systemId)) return "development";
  return "unknown";
}

export async function discoverSystem(): Promise<AdtSystemInfo> {
  const client = getClient();
  const config = client.getConfig();

  let systemId = "UNKNOWN";
  let release = "unknown";
  let kernel = "unknown";

  try {
    const sysRaw = await client.get<string>("/system/info", {
      headers: { Accept: "application/xml" },
    });
    type SysInfoXml = {
      "systemInfo"?: {
        "systemId"?: string;
        "releaseInfo"?: { "@_abapRelease"?: string; "@_kernelRelease"?: string };
      };
    };
    const sysXml = client.parseXml<SysInfoXml>(typeof sysRaw === "string" ? sysRaw : String(sysRaw));
    const info = sysXml["systemInfo"];
    if (info) {
      systemId = String(info["systemId"] ?? systemId);
      const relInfo = info["releaseInfo"];
      if (relInfo) {
        release = String(relInfo["@_abapRelease"] ?? release);
        kernel = String(relInfo["@_kernelRelease"] ?? kernel);
      }
    }
  } catch {
    logger.debug("System info endpoint not available");
  }

  return {
    systemId,
    host: config.host,
    client: config.client,
    user: config.user,
    release,
    kernel,
    systemType: detectSystemType(systemId, ""),
  };
}

export async function listVariants(filter?: string): Promise<AdtAtcVariant[]> {
  const client = getClient();

  const raw = await client.get<string>("/atc/customizing", {
    headers: { Accept: "application/xml" },
  });

  type CustomizingXml = {
    "customizing"?: {
      "properties"?: {
        "property"?: Array<{ "@_name"?: string; "@_value"?: string }> | { "@_name"?: string; "@_value"?: string };
      };
      "checkVariants"?: {
        "checkVariant"?: Array<{ "@_name"?: string; "@_description"?: string; "description"?: string }> |
                         { "@_name"?: string; "@_description"?: string; "description"?: string };
      };
    };
  };

  const parsed = client.parseXml<CustomizingXml>(typeof raw === "string" ? raw : String(raw));
  const variantContainer = parsed["customizing"]?.["checkVariants"]?.["checkVariant"];

  if (variantContainer) {
    const rawVariants = Array.isArray(variantContainer) ? variantContainer : [variantContainer];
    const variants: AdtAtcVariant[] = rawVariants.map((v) => {
      const name = String(v["@_name"] ?? "");
      const desc = String(v["@_description"] ?? v["description"] ?? "");
      return { variantName: name, description: desc, isCleanCore: isCleanCoreVariant(name) };
    });
    if (filter) {
      const upper = filter.toUpperCase();
      return variants.filter(v => v.variantName.toUpperCase().includes(upper) || v.description.toUpperCase().includes(upper));
    }
    return variants;
  }

  // Fallback: read systemCheckVariant from properties
  const props = parsed["customizing"]?.["properties"]?.["property"];
  const propsArr = props ? (Array.isArray(props) ? props : [props]) : [];
  const systemVariantProp = propsArr.find(p => p["@_name"] === "systemCheckVariant");
  const systemVariant = systemVariantProp ? String(systemVariantProp["@_value"] ?? "") : "";

  const variants: AdtAtcVariant[] = systemVariant
    ? [{ variantName: systemVariant, description: "System default check variant", isCleanCore: isCleanCoreVariant(systemVariant) }]
    : [];

  if (filter) {
    const upper = filter.toUpperCase();
    return variants.filter(v => v.variantName.toUpperCase().includes(upper) || v.description.toUpperCase().includes(upper));
  }
  return variants;
}

function parsePriority(val: unknown): 1 | 2 | 3 {
  const n = Number(val);
  if (n === 1 || n === 2 || n === 3) return n;
  return 3;
}

function inferCategory(checkId: string, message: string): string {
  const upper = (checkId + " " + message).toUpperCase();
  if (upper.includes("SEC") || upper.includes("SQL_INJ") || upper.includes("AUTH")) return "security";
  if (upper.includes("PERF") || upper.includes("LOOP") || upper.includes("SELECT")) return "performance";
  if (upper.includes("CLEAN") || upper.includes("TIER") || upper.includes("CLOUD") || upper.includes("S4_")) return "clean_core";
  if (upper.includes("NAMING") || upper.includes("CONV") || upper.includes("STYLE")) return "naming";
  if (upper.includes("OBSOLETE") || upper.includes("MODERN")) return "modernization";
  if (upper.includes("EXCEPTION") || upper.includes("CATCH") || upper.includes("DUMP")) return "robustness";
  return "quality";
}

function parseFindings(xml: string, parseXml: <T>(s: string) => T): AtcFinding[] {
  type WorklistTag = { "@_name"?: string; "@_value"?: string };
  type WorklistFinding = {
    "@_priority"?: string;
    "@_checkId"?: string;
    "@_checkTitle"?: string;
    "@_messageTitle"?: string;
    "@_location"?: string;
    "tags"?: { "tag"?: WorklistTag[] | WorklistTag };
  };
  type WorklistObject = {
    "@_uri"?: string;
    "@_name"?: string;
    "@_packageName"?: string;
    "findings"?: { "finding"?: WorklistFinding[] | WorklistFinding };
  };
  type WorklistXml = {
    "worklist"?: { "objects"?: { "object"?: WorklistObject[] | WorklistObject } };
  };

  const parsed = parseXml<WorklistXml>(xml);
  const objectContainer = parsed["worklist"]?.["objects"]?.["object"];
  if (!objectContainer) return [];

  const objects = Array.isArray(objectContainer) ? objectContainer : [objectContainer];
  const findings: AtcFinding[] = [];

  for (const obj of objects) {
    const objectUri = String(obj["@_uri"] ?? "");
    const objectName = String(obj["@_name"] ?? objectUri);
    const packageName = String(obj["@_packageName"] ?? "");
    const findingContainer = obj["findings"]?.["finding"];
    if (!findingContainer) continue;

    const rawFindings = Array.isArray(findingContainer) ? findingContainer : [findingContainer];

    for (const f of rawFindings) {
      const checkId = String(f["@_checkId"] ?? "UNKNOWN");
      const message = String(f["@_messageTitle"] ?? "");

      let line = 0;
      let column = 0;
      const locationUri = String(f["@_location"] ?? "");
      const lineMatch = locationUri.match(/#start=(\d+),(\d+)/);
      if (lineMatch) {
        line = parseInt(lineMatch[1] ?? "0", 10);
        column = parseInt(lineMatch[2] ?? "0", 10);
      }

      // Parse <tags><tag name="..." value="..."/></tags>
      const tagContainer = f["tags"]?.["tag"];
      const tagArr = tagContainer ? (Array.isArray(tagContainer) ? tagContainer : [tagContainer]) : [];
      const tagMap: Record<string, string> = {};
      for (const t of tagArr) {
        const n = String(t["@_name"] ?? "");
        const v = String(t["@_value"] ?? "");
        if (n) tagMap[n] = v;
      }

      findings.push({
        checkId,
        priority: parsePriority(f["@_priority"]),
        objectUri,
        objectName,
        packageName,
        line,
        column,
        message,
        checkTitle: String(f["@_checkTitle"] ?? checkId),
        category: inferCategory(checkId, message),
        refObjName: tagMap["REF_OBJ_NAME"] ?? "",
        refObjType: tagMap["REF_OBJ_TYPE"] ?? "",
        refPackage: tagMap["REF_PACKAGE"] ?? "",
        appComponent: tagMap["APPLICATION_COMPONENT"] ?? "",
        successor: tagMap["ADD_INFO"] ?? "",
      });
    }
  }

  return findings;
}

function extractWorklistId(location: string): string {
  try {
    const url = new URL(location, "https://dummy.host");
    const parts = url.pathname.split("/");
    const idx = parts.indexOf("worklists");
    if (idx !== -1 && parts[idx + 1]) return parts[idx + 1]!;
  } catch {
    // not a full URL
  }
  const stripped = location.split("?")[0] ?? location;
  return stripped.split("/").pop() ?? stripped;
}

// Normalise a name for comparison: uppercase, strip leading slash
function normaliseName(s: string): string {
  return s.toUpperCase().replace(/^\//, "");
}

// Returns true when a finding's objectUri or objectName matches the requested object
function matchesScope(finding: AtcFinding, scopeName: string, scopeType: ScopeType): boolean {
  const upper = normaliseName(scopeName);
  const uriUpper = normaliseName(finding.objectUri);
  const nameUpper = normaliseName(finding.objectName);

  // Direct name match
  if (nameUpper === upper) return true;

  // URI segment match – the object name always appears as the last path segment
  // e.g. /sap/bc/adt/programs/programs/ZTEST_CLEAN
  const uriLastSegment = uriUpper.split("/").pop() ?? "";
  if (uriLastSegment === upper) return true;

  // For classes ADT uses ...oo/classes/<NAME> and objectName is often the include
  // e.g. ZCLASS=====CCAU  →  strip the trailing padding
  if (scopeType === "class") {
    const strippedName = nameUpper.replace(/=+\w*$/, "");
    if (strippedName === upper) return true;
  }

  return false;
}

export async function runAtc(
  variant: string,
  scopeType: ScopeType,
  scopeName: string,
  maxFindings: number
): Promise<AtcRunResult> {
  const client = getClient();
  const adtPath = ADT_PATH_MAP[scopeType];
  const adtType = ADT_TYPE_MAP[scopeType];

  // URI must be lowercase; name must be uppercase
  const objectUri = `/sap/bc/adt/${adtPath}/${scopeName.toLowerCase()}`;
  const objectName = scopeName.toUpperCase();

  logger.info("Starting ATC run", { variant, scopeType, scopeName });

  // Step 1: create a variant-scoped worklist (required by this system as worklistId param)
  const variantRes = await client.post<string>(
    `/atc/worklists?checkVariant=${encodeURIComponent(variant)}`,
    undefined,
    { headers: { Accept: "text/plain" } }
  );
  const variantWorklistId = (typeof variantRes.data === "string" ? variantRes.data : String(variantRes.data)).trim();
  logger.debug("Variant worklist ID", { variantWorklistId });

  // Step 2: POST a scoped run — adtcore namespace format required by this system
  // URI must be lowercase, name uppercase
  const runXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<atc:run xmlns:atc="http://www.sap.com/adt/atc">`,
    '  <objectSets xmlns:adtcore="http://www.sap.com/adt/core">',
    '    <objectSet kind="inclusive">',
    '      <adtcore:objectReferences>',
    `        <adtcore:objectReference adtcore:uri="${objectUri}" adtcore:type="${adtType}" adtcore:name="${objectName}"/>`,
    '      </adtcore:objectReferences>',
    '    </objectSet>',
    '  </objectSets>',
    '</atc:run>',
  ].join('\n');

  logger.debug("ATC run XML", { xml: runXml });

  const runRes = await client.post<string>(
    `/atc/runs?worklistId=${encodeURIComponent(variantWorklistId)}`,
    runXml,
    { headers: { Accept: "application/xml", "Content-Type": "application/xml" } }
  );

  const responseBody = typeof runRes.data === "string" ? runRes.data : String(runRes.data);
  logger.debug("ATC run response", { body: responseBody.substring(0, 500) });

  // Extract the run-specific worklist ID from Location header or response body
  let worklistId = "";

  const location = runRes.headers["location"] as string | undefined;
  if (location) {
    const locId = extractWorklistId(location);
    if (locId && locId !== "00000000000000000000000000000000") worklistId = locId;
  }

  if (!worklistId && responseBody.trim()) {
    const idMatch = responseBody.match(/id="([0-9A-Fa-f]{32})"/);
    if (idMatch?.[1] && idMatch[1] !== "00000000000000000000000000000000") {
      worklistId = idMatch[1];
    }
  }

  // Fall back to variant worklist ID if no run-specific one returned
  if (!worklistId) worklistId = variantWorklistId;

  logger.info("Fetching worklist", { worklistId });

  // Brief pause to let the system complete the check
  await new Promise((resolve) => setTimeout(resolve, 500));

  const worklistRaw = await client.get<string>(
    `/atc/worklists/${worklistId}?includeExemptedFindings=false`,
    { headers: { Accept: "application/atc.worklist.v1+xml" } }
  );

  const rawXml = typeof worklistRaw === "string" ? worklistRaw : String(worklistRaw);
  logger.debug("Worklist raw length", { bytes: rawXml.length });

  const allFindings = parseFindings(rawXml, client.parseXml.bind(client));
  const findings = allFindings.filter((f) => matchesScope(f, scopeName, scopeType));

  logger.info("ATC run complete", {
    totalInWorklist: allFindings.length,
    filteredToScope: findings.length,
    scopeName,
  });

  return {
    runId: worklistId,
    status: "completed",
    findingsCount: findings.length,
    findings,
  };
}

export async function getWorklist(worklistId: string, filterName?: string): Promise<AtcRunResult> {
  const client = getClient();
  const raw = await client.get<string>(
    `/atc/worklists/${worklistId}?includeExemptedFindings=false`,
    { headers: { Accept: "application/atc.worklist.v1+xml" } }
  );

  const allFindings = parseFindings(
    typeof raw === "string" ? raw : String(raw),
    client.parseXml.bind(client)
  );

  const findings = filterName
    ? allFindings.filter((f) => matchesScope(f, filterName, "program"))
    : allFindings;

  return { runId: worklistId, status: "completed", findingsCount: findings.length, findings };
}
