import { getClient } from "./client.js";
import { logger } from "../utils/logger.js";
import { AdtError } from "../utils/errors.js";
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
  if (upper.includes("PROD") || upper.includes("PRD") || /P\d{2}/.test(systemId)) {
    return "production";
  }
  if (upper.includes("QA") || upper.includes("QUAL") || upper.includes("TEST")) {
    return "quality";
  }
  if (upper.includes("DEV") || upper.includes("DVL") || /D\d{2}/.test(systemId)) {
    return "development";
  }
  return "unknown";
}

export async function discoverSystem(): Promise<AdtSystemInfo> {
  const client = getClient();
  const config = client.getConfig();

  const raw = await client.get<string>("/core/discovery", {
    headers: { Accept: "application/atomsvc+xml", "x-csrf-token": "Fetch" },
  });

  type DiscoveryXml = {
    "service"?: {
      "workspace"?: {
        "collection"?: Array<{ "@_href": string; "title"?: string }>;
      };
    };
  };

  const parsed = client.parseXml<DiscoveryXml>(typeof raw === "string" ? raw : String(raw));

  let systemId = "UNKNOWN";
  let release = "unknown";
  let kernel = "unknown";

  try {
    const collections =
      parsed["service"]?.["workspace"]?.["collection"] ?? [];
    const titles = Array.isArray(collections)
      ? collections
          .map((c) => String(c["title"] ?? ""))
          .filter(Boolean)
      : [];
    if (titles.length > 0) {
      logger.debug("Discovery collections found", { count: titles.length });
    }
  } catch {
    logger.debug("Could not parse discovery collections");
  }

  try {
    const sysRaw = await client.get<string>("/system/info", {
      headers: { Accept: "application/xml" },
    });
    type SysInfoXml = {
      "systemInfo"?: {
        "systemId"?: string;
        "releaseInfo"?: { "@_abapRelease"?: string; "@_kernelRelease"?: string };
        "systemType"?: string;
      };
    };
    const sysXml = client.parseXml<SysInfoXml>(
      typeof sysRaw === "string" ? sysRaw : String(sysRaw)
    );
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
    logger.debug("System info endpoint not available, using defaults");
  }

  const systemType = detectSystemType(systemId, "");

  return {
    systemId,
    host: config.host,
    client: config.client,
    user: config.user,
    release,
    kernel,
    systemType,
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
        "checkVariant"?: Array<{
          "@_name"?: string;
          "@_description"?: string;
          "description"?: string;
        }> | {
          "@_name"?: string;
          "@_description"?: string;
          "description"?: string;
        };
      };
    };
  };

  const parsed = client.parseXml<CustomizingXml>(typeof raw === "string" ? raw : String(raw));

  // Try checkVariants first (newer SAP versions)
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

  // Fallback: extract systemCheckVariant from properties
  const props = parsed["customizing"]?.["properties"]?.["property"];
  const propsArr = props ? (Array.isArray(props) ? props : [props]) : [];
  const systemVariantProp = propsArr.find(p => p["@_name"] === "systemCheckVariant");
  const systemVariant = systemVariantProp ? String(systemVariantProp["@_value"] ?? "") : "";

  const variants: AdtAtcVariant[] = systemVariant
    ? [{ variantName: systemVariant, description: "System default check variant", isCleanCore: isCleanCoreVariant(systemVariant) }]
    : [];

  if (filter) {
    const upper = filter.toUpperCase();
    return variants.filter(
      (v) =>
        v.variantName.toUpperCase().includes(upper) ||
        v.description.toUpperCase().includes(upper)
    );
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
  // With removeNSPrefix:true all namespace prefixes are stripped from element/attr names
  type WorklistFinding = {
    "@_priority"?: string;
    "@_checkId"?: string;
    "@_checkTitle"?: string;
    "@_messageTitle"?: string;
    "@_location"?: string;
  };

  type WorklistObject = {
    "@_uri"?: string;
    "@_name"?: string;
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

      findings.push({
        checkId,
        priority: parsePriority(f["@_priority"]),
        objectUri,
        objectName,
        line,
        column,
        message,
        checkTitle: String(f["@_checkTitle"] ?? checkId),
        category: inferCategory(checkId, message),
      });
    }
  }

  return findings;
}

function extractWorklistId(location: string): string {
  // Location header format: /sap/bc/adt/atc/worklists/{id}?...  OR just the ID
  try {
    const url = new URL(location, "https://dummy.host");
    const parts = url.pathname.split("/");
    const idx = parts.indexOf("worklists");
    if (idx !== -1 && parts[idx + 1]) return parts[idx + 1]!;
  } catch {
    // not a full URL — try splitting on "/"
  }
  const stripped = location.split("?")[0] ?? location;
  return stripped.split("/").pop() ?? stripped;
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
  const objectUri = `/sap/bc/adt/${adtPath}/${encodeURIComponent(scopeName.toUpperCase())}`;

  // Step 1: Get the variant-specific worklist ID
  // POST /atc/worklists?checkVariant={variant} returns a variant-scoped worklist ID
  logger.info("Starting ATC run", { variant, scopeType, scopeName });

  const variantRes = await client.post<string>(
    `/atc/worklists?checkVariant=${encodeURIComponent(variant)}`,
    undefined,
    { headers: { Accept: "text/plain" } }
  );
  const variantWorklistId = typeof variantRes.data === "string" ? variantRes.data.trim() : String(variantRes.data).trim();
  logger.debug("Variant worklist ID", { variantWorklistId });

  // Step 2: Run ATC scoped to the object, using the variant worklist
  const runXml = `<?xml version="1.0" encoding="UTF-8"?>
<atc:run maximumVerdicts="${maxFindings}" xmlns:atc="http://www.sap.com/adt/atc">
	<objectSets xmlns:adtcore="http://www.sap.com/adt/core">
		<objectSet kind="inclusive">
			<adtcore:objectReferences>
				<adtcore:objectReference adtcore:uri="${objectUri}" adtcore:type="${adtType}"/>
			</adtcore:objectReferences>
		</objectSet>
	</objectSets>
</atc:run>`;

  logger.debug("ATC run XML", { xml: runXml });

  const runRes = await client.post<string>(
    `/atc/runs?worklistId=${encodeURIComponent(variantWorklistId)}`,
    runXml,
    {
      headers: {
        Accept: "application/xml",
        "Content-Type": "application/xml",
      },
    }
  );

  const responseBody = typeof runRes.data === "string" ? runRes.data : String(runRes.data);
  logger.debug("ATC run response", { body: responseBody.substring(0, 300) });

  // The run response may return a different worklist ID; fall back to variant worklist
  type RunResponseXml = {
    "worklistRun"?: { "worklistId"?: string };
  };

  let worklistId = variantWorklistId;

  if (responseBody.trim()) {
    const parsed = client.parseXml<RunResponseXml>(responseBody);
    const raw = parsed["worklistRun"]?.["worklistId"];
    if (raw !== undefined && String(raw).length > 0 && String(raw) !== "00000000000000000000000000000000") {
      worklistId = String(raw);
    }
  }

  // Fallback to Location header
  const location = runRes.headers["location"] as string | undefined;
  if (location && worklistId === variantWorklistId) {
    const locId = extractWorklistId(location);
    if (locId && locId !== "00000000000000000000000000000000") worklistId = locId;
  }

  logger.info("ATC run triggered, fetching worklist", { worklistId });

  // Give the system time to complete the run
  await new Promise((resolve) => setTimeout(resolve, 2000));

  const worklistRaw = await client.get<string>(
    `/atc/worklists/${worklistId}?includeExemptedFindings=false`,
    { headers: { Accept: "application/atc.worklist.v1+xml" } }
  );

  const rawXml = typeof worklistRaw === "string" ? worklistRaw : String(worklistRaw);
  logger.debug("Worklist raw length", { bytes: rawXml.length });

  const allFindings = parseFindings(rawXml, client.parseXml.bind(client));
  const upperName = scopeName.toUpperCase();
  const findings = allFindings.filter(
    (f) =>
      f.objectName.toUpperCase() === upperName ||
      f.objectUri.toUpperCase().includes(`/${upperName}`)
  );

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
    ? allFindings.filter(
        (f) =>
          f.objectName.toUpperCase() === filterName.toUpperCase() ||
          f.objectUri.toUpperCase().includes(`/${filterName.toUpperCase()}`)
      )
    : allFindings;

  return {
    runId: worklistId,
    status: "completed",
    findingsCount: findings.length,
    findings,
  };
}
