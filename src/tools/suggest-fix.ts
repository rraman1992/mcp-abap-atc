import { z } from "zod";
import { readSource, extractCodeContext } from "../adt/source.js";
import { toErrorMessage } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import type { FixSuggestion } from "../adt/types.js";

export const suggestFixSchema = z.object({
  objectUri: z.string().min(1).describe("ADT URI of the object containing the finding"),
  line: z.number().int().min(1).describe("Line number of the finding"),
  checkId: z.string().min(1).describe("ATC check identifier (e.g. SLIN_SEC, CL_CI_TEST_AMDP)"),
  message: z.string().describe("Finding message text from the ATC result"),
});

export const suggestFixTool = {
  name: "suggest_fix",
  description:
    "Analyze a specific ATC finding and suggest a code remediation with before/after code snippets. Returns explanation, fixed code, and confidence level.",
  inputSchema: {
    type: "object" as const,
    properties: {
      objectUri: {
        type: "string",
        description: "ADT URI of the object from the finding (e.g. /sap/bc/adt/oo/classes/ZCL_EXAMPLE)",
      },
      line: {
        type: "number",
        description: "Line number of the finding",
      },
      checkId: {
        type: "string",
        description: "ATC check identifier",
      },
      message: {
        type: "string",
        description: "Finding message text",
      },
    },
    required: ["objectUri", "line", "checkId", "message"],
  },
};

interface FixPattern {
  matches: (checkId: string, message: string) => boolean;
  explain: (checkId: string, message: string) => string;
  transform: (code: string, line: number, message: string) => string | null;
  references: string[];
  confidence: FixSuggestion["confidence"];
  category: string;
}

function matchesAny(str: string, patterns: string[]): boolean {
  const upper = str.toUpperCase();
  return patterns.some((p) => upper.includes(p));
}

const FIX_PATTERNS: FixPattern[] = [
  {
    category: "sql_injection",
    confidence: "high",
    references: [
      "SAP Note 1520305 – ABAP SQL Injection",
      "https://help.sap.com/docs/abap-cloud/abap-concepts/sql-injection",
    ],
    matches: (id) => matchesAny(id, ["SLIN_SEC", "SQL_INJ", "INJECT", "DYNAMIC_SQL"]),
    explain: () =>
      "Dynamic SQL construction using user-supplied input can allow SQL injection attacks. " +
      "Replace dynamic WHERE clauses with static conditions and bind host variables. " +
      "If dynamic SQL is required, use CL_ABAP_DYN_PRG=>CHECK_WHITELIST_STR to sanitize input.",
    transform: (code) => {
      const lines = code.split("\n");
      const result = lines.map((line) => {
        if (/\bSELECT\b.*\bFROM\b.*\(.*\)/i.test(line) || /&.*&/i.test(line)) {
          return (
            `* TODO: Replace dynamic SQL. Original: ${line.trim()}\n` +
            `* Use: SELECT ... FROM <static_table> WHERE <static_field> = @lv_value.`
          );
        }
        if (/cl_abap_dyn_prg=>/i.test(line)) return line;
        return line;
      });
      return result.join("\n");
    },
  },

  {
    category: "select_star",
    confidence: "medium",
    references: [
      "ABAP Performance Guide: Avoid SELECT *",
      "https://help.sap.com/docs/ABAP_PLATFORM/abap-sql-reference/select",
    ],
    matches: (id, msg) => matchesAny(id, ["FUNC_PERF", "SELECT_STAR", "PERF"]) || matchesAny(msg, ["SELECT *", "SELECT ALL"]),
    explain: () =>
      "SELECT * transfers all columns from the database, including columns your program doesn't use. " +
      "This wastes network bandwidth and memory. Specify only the fields you actually need.",
    transform: (code, targetLine) => {
      const lines = code.split("\n");
      const idx = targetLine - 1;
      if (idx < 0 || idx >= lines.length) return null;

      const result = [...lines];
      const original = lines[idx] ?? "";
      if (/SELECT\s+\*/i.test(original)) {
        result[idx] = original.replace(
          /SELECT\s+\*/i,
          "SELECT field1, field2, field3  \" TODO: specify only needed fields"
        );
      }
      return result.join("\n");
    },
  },

  {
    category: "loop_select",
    confidence: "high",
    references: [
      "ABAP Performance: Avoid SELECT inside LOOP",
      "SAP Note 1580756 – FOR ALL ENTRIES",
      "https://help.sap.com/docs/ABAP_PLATFORM/abap-performance/select-for-all-entries",
    ],
    matches: (id, msg) =>
      matchesAny(id, ["LOOP_SELECT", "SELECT_IN_LOOP", "NESTED_SELECT"]) ||
      matchesAny(msg, ["SELECT IN LOOP", "SELECT WITHIN LOOP"]),
    explain: () =>
      "A SELECT statement inside a LOOP creates N database roundtrips (one per loop iteration). " +
      "This is a severe performance anti-pattern. Collect keys before the loop and use " +
      "FOR ALL ENTRIES IN or a JOIN to fetch all needed data in a single query.",
    transform: (code) => {
      const lines = code.split("\n");
      const loopIdx = lines.findIndex((l) => /^\s*LOOP\s+AT\s+/i.test(l));
      if (loopIdx === -1) return null;

      const selectIdx = lines.findIndex(
        (l, i) => i > loopIdx && /^\s*SELECT\b/i.test(l)
      );
      if (selectIdx === -1) return null;

      const beforeLoop = lines.slice(0, loopIdx);
      const loopLine = lines[loopIdx] ?? "";
      const selectLines: string[] = [];
      let i = selectIdx;
      while (i < lines.length && !/\bENDSELECT\b|\bINTO\s+TABLE\b/i.test(lines[i] ?? "")) {
        selectLines.push(lines[i] ?? "");
        i++;
      }
      selectLines.push(lines[i] ?? "");

      const tableMatch = loopLine.match(/LOOP\s+AT\s+(\w+)/i);
      const tableName = tableMatch?.[1] ?? "lt_data";

      const transformed = [
        ...beforeLoop,
        `* --- PERFORMANCE FIX: Move SELECT before LOOP, use FOR ALL ENTRIES ---`,
        `* Collect keys first:`,
        `* DATA lt_keys LIKE TABLE OF <key_structure>.`,
        `* ... populate lt_keys from ${tableName} ...`,
        `* Then fetch with FOR ALL ENTRIES:`,
        ...selectLines.map((l) =>
          /^\s*SELECT\b/i.test(l)
            ? l + "  \" TODO: add: FOR ALL ENTRIES IN lt_keys WHERE key = lt_keys-key"
            : l
        ),
        `* Original LOOP (now processes already-fetched data):`,
        ...lines.slice(loopIdx),
      ];

      return transformed.join("\n");
    },
  },

  {
    category: "obsolete_statement",
    confidence: "high",
    references: [
      "ABAP Modernization Guide",
      "https://help.sap.com/docs/ABAP_PLATFORM/modern-abap",
    ],
    matches: (id, msg) =>
      matchesAny(id, ["OBSOLETE", "MODERN", "DEPRECATED"]) ||
      matchesAny(msg, ["MOVE", "COMPUTE", "ADD TO", "SUBTRACT FROM", "MULTIPLY BY", "DIVIDE BY"]),
    explain: () =>
      "The code uses obsolete ABAP statements that have been superseded by modern equivalents. " +
      "Modernizing these improves readability and ensures compatibility with ABAP Cloud.",
    transform: (code) => {
      return code
        .split("\n")
        .map((line) => {
          let result = line;
          result = result.replace(/\bMOVE\s+(\S+)\s+TO\s+(\S+)\b/gi, "$2 = $1");
          result = result.replace(/\bCOMPUTE\s+(\S+)\s+=\s+/gi, "$1 = ");
          result = result.replace(/\bADD\s+(\S+)\s+TO\s+(\S+)\b/gi, "$2 = $2 + $1");
          result = result.replace(/\bSUBTRACT\s+(\S+)\s+FROM\s+(\S+)\b/gi, "$2 = $2 - $1");
          result = result.replace(/\bMULTIPLY\s+(\S+)\s+BY\s+(\S+)\b/gi, "$1 = $1 * $2");
          result = result.replace(/\bDIVIDE\s+(\S+)\s+BY\s+(\S+)\b/gi, "$1 = $1 / $2");
          return result;
        })
        .join("\n");
    },
  },

  {
    category: "clean_core",
    confidence: "medium",
    references: [
      "SAP Clean Core Guide",
      "SAP Note 3259328 – ABAP Cloud API Restrictions",
      "https://help.sap.com/docs/abap-cloud/abap-concepts/clean-core",
    ],
    matches: (id) =>
      matchesAny(id, ["CLEAN_CORE", "TIER", "S4_", "CLOUD", "STEAMPUNK", "API_RELEASE"]),
    explain: (_, message) =>
      `This code uses an SAP internal or classic API that is not released for use in ABAP Cloud / S/4HANA Public Cloud. ${message}. ` +
      "Replace with the corresponding released API (Clean Core Level A). " +
      "Use the SAP API Browser (api.sap.com) or transaction SYCM to find released successors.",
    transform: (code, targetLine) => {
      const lines = code.split("\n");
      const idx = targetLine - 1;
      if (idx < 0 || idx >= lines.length) return null;

      const result = [...lines];
      result[idx] =
        `* ⚠️  CLEAN CORE: Line below uses non-released API — replace with released alternative\n` +
        `* Check: https://api.sap.com or run SYCM to find the released successor\n` +
        (result[idx] ?? "");
      return result.join("\n");
    },
  },

  {
    category: "sy_subrc",
    confidence: "high",
    references: [
      "ABAP Robustness Guide: Always check sy-subrc after DB operations",
    ],
    matches: (id, msg) =>
      matchesAny(id, ["SUBRC", "SY-SUBRC", "RETURN_CODE"]) ||
      matchesAny(msg, ["SY-SUBRC", "RETURN CODE", "NOT CHECKED"]),
    explain: () =>
      "The return code (SY-SUBRC) after a database operation is not checked. " +
      "This can lead to silent data integrity errors where the operation fails but processing continues. " +
      "Always check SY-SUBRC after SELECT, INSERT, UPDATE, DELETE, and CALL FUNCTION statements.",
    transform: (code, targetLine) => {
      const lines = code.split("\n");
      const idx = targetLine - 1;
      if (idx < 0 || idx >= lines.length) return null;

      let endIdx = idx;
      while (
        endIdx < lines.length - 1 &&
        !/\bENDSELECT\b|\bINTO\s+TABLE\b|\bINTO\s+@?\w/i.test(lines[endIdx] ?? "")
      ) {
        endIdx++;
      }

      const result = [...lines];
      result.splice(
        endIdx + 1,
        0,
        `      IF sy-subrc <> 0.`,
        `        \" TODO: Handle case where operation did not find data / failed`,
        `        RAISE EXCEPTION TYPE cx_sy_table_access.  \" or log/message as appropriate`,
        `      ENDIF.`
      );
      return result.join("\n");
    },
  },

  {
    category: "naming_convention",
    confidence: "medium",
    references: [
      "ABAP Naming Conventions Guide",
      "Clean ABAP Style Guide: Naming",
      "https://github.com/SAP/styleguides/blob/main/clean-abap/CleanABAP.md#names",
    ],
    matches: (id, msg) =>
      matchesAny(id, ["NAMING", "CONVENTION", "VARIABLE_NAME", "SLIN_NAMING"]) ||
      matchesAny(msg, ["NAMING CONVENTION", "VARIABLE NAME", "PREFIX"]),
    explain: (_, message) =>
      `Naming convention violation: ${message}. ` +
      "ABAP naming conventions: lv_ (local variable), lt_ (local table), ls_ (local structure), " +
      "lr_ (local reference), gv_/gt_/gs_ (global), mv_/mt_/ms_ (class instance), " +
      "cv_/ct_/cs_ (class static), iv_/it_/is_ (import param), ev_/et_/es_ (export param), " +
      "rv_/rt_/rs_ (returning param).",
    transform: (_code, _line, message) => {
      const varMatch = message.match(/variable\s+'?(\w+)'?/i);
      if (!varMatch) return null;
      return null;
    },
  },

  {
    category: "empty_catch",
    confidence: "high",
    references: [
      "Clean ABAP: Never swallow exceptions",
      "https://github.com/SAP/styleguides/blob/main/clean-abap/CleanABAP.md#dont-swallow-exceptions",
    ],
    matches: (id, msg) =>
      matchesAny(id, ["EMPTY_CATCH", "SWALLOW_EXCEPTION", "CATCH_IGNORE"]) ||
      matchesAny(msg, ["EMPTY CATCH", "SWALLOW", "IGNORED EXCEPTION"]),
    explain: () =>
      "A CATCH block is empty or only contains comments. Swallowing exceptions hides errors and makes " +
      "debugging extremely difficult. Either handle the exception properly, re-raise it, " +
      "or log it before continuing.",
    transform: (code, targetLine) => {
      const lines = code.split("\n");
      const idx = targetLine - 1;

      const catchIdx = lines.findIndex((l, i) => i >= idx && /^\s*CATCH\b/i.test(l));
      if (catchIdx === -1) return null;

      const result = [...lines];
      result.splice(
        catchIdx + 1,
        0,
        `        \" TODO: Handle exception properly — do not swallow silently`,
        `        DATA(lx_error) = cx_root=>get_text( ).  \" requires adjustment to actual exception class`,
        `        \" Option 1: Log and continue`,
        `        \" logger->log_error( lx_error ).`,
        `        \" Option 2: Re-raise`,
        `        \" RAISE EXCEPTION lx_error.`,
        `        \" Option 3: Return error status`,
        `        \" ev_success = abap_false.`
      );
      return result.join("\n");
    },
  },

  {
    category: "hardcoded_value",
    confidence: "medium",
    references: [
      "Clean ABAP: No magic numbers",
      "https://github.com/SAP/styleguides/blob/main/clean-abap/CleanABAP.md#use-meaningful-constants",
    ],
    matches: (id, msg) =>
      matchesAny(id, ["HARDCODE", "MAGIC_NUMBER", "LITERAL"]) ||
      matchesAny(msg, ["HARDCODED", "MAGIC NUMBER", "LITERAL VALUE"]),
    explain: () =>
      "Magic numbers or hardcoded values make code fragile and hard to understand. " +
      "Extract to named constants using CONSTANTS or class attributes to make the intent clear " +
      "and allow values to be changed in one place.",
    transform: (code, targetLine) => {
      const lines = code.split("\n");
      const idx = targetLine - 1;
      if (idx < 0 || idx >= lines.length) return null;

      const line = lines[idx] ?? "";
      const numMatch = line.match(/\b(\d+)\b/);
      const strMatch = line.match(/'([^']+)'/);

      const value = numMatch?.[1] ?? strMatch?.[1];
      if (!value) return null;

      const insertionPoint = Math.max(0, idx - 1);
      const result = [...lines];
      result.splice(
        insertionPoint,
        0,
        `      \" TODO: Extract to constant`,
        `      \" CONSTANTS lc_<meaningful_name> TYPE <type> VALUE ${numMatch ? value : `'${value}'`}.`
      );
      return result.join("\n");
    },
  },

  {
    category: "unused_variable",
    confidence: "high",
    references: [
      "Clean ABAP: Remove dead code",
      "https://github.com/SAP/styleguides/blob/main/clean-abap/CleanABAP.md#remove-dead-code",
    ],
    matches: (id, msg) =>
      matchesAny(id, ["UNUSED_VAR", "DEAD_CODE", "UNREFERENCED"]) ||
      matchesAny(msg, ["UNUSED", "NEVER USED", "DEAD CODE", "NOT REFERENCED"]),
    explain: (_, message) =>
      `Unused variable detected: ${message}. ` +
      "Unused variables add noise to the code, confuse readers, and indicate potential logic errors. " +
      "Remove the declaration if the variable is truly unused, or add the missing usage.",
    transform: (code, targetLine) => {
      const lines = code.split("\n");
      const idx = targetLine - 1;
      if (idx < 0 || idx >= lines.length) return null;

      const line = lines[idx] ?? "";
      const varMatch = line.match(/\bDATA\s*(?:\(|:)?\s*(\w+)/i);
      const varName = varMatch?.[1] ?? "unknown";

      const result = [...lines];
      result[idx] = `* TODO: Remove unused variable '${varName}' or add the missing usage\n* ${line.trim()}`;
      return result.join("\n");
    },
  },
];

function findMatchingPattern(checkId: string, message: string): FixPattern | undefined {
  return FIX_PATTERNS.find((p) => p.matches(checkId, message));
}

export async function suggestFix(input: z.infer<typeof suggestFixSchema>): Promise<string> {
  const parsed = suggestFixSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(parsed.error.errors[0]?.message ?? "Invalid parameters");
  }

  const { objectUri, line, checkId, message } = parsed.data;

  logger.info("Suggesting fix", { objectUri, line, checkId });

  let fullSource: string;
  try {
    fullSource = await readSource(objectUri);
  } catch (err) {
    throw new Error(`Cannot read source for ${objectUri}: ${toErrorMessage(err)}`);
  }

  const beforeCode = extractCodeContext(fullSource, line, 15);
  const pattern = findMatchingPattern(checkId, message);

  let suggestion: FixSuggestion;

  if (pattern) {
    const transformed = pattern.transform(fullSource, line, message);
    const afterCode = transformed
      ? extractCodeContext(transformed, line, 15)
      : beforeCode + "\n* TODO: Manual fix required for this pattern";

    suggestion = {
      explanation: pattern.explain(checkId, message),
      beforeCode,
      afterCode,
      diffSummary: `[${pattern.category.toUpperCase()}] ${checkId}: ${message.substring(0, 80)}`,
      references: pattern.references,
      confidence: pattern.confidence,
    };

    if (transformed !== null) {
      suggestion.afterCode = afterCode;
    } else {
      suggestion.confidence = "low";
      suggestion.afterCode = `* No automatic transformation available for this check.\n* Review manually:\n${beforeCode}`;
    }
  } else {
    suggestion = {
      explanation:
        `ATC finding: ${message}. ` +
        "This check does not have a built-in fix pattern. Review the finding manually " +
        "and consult the SAP documentation for the specific check.",
      beforeCode,
      afterCode: `* TODO: Manual fix required\n* Check: ${checkId}\n* Message: ${message}\n\n${beforeCode}`,
      diffSummary: `[MANUAL] ${checkId}: requires manual review`,
      references: [
        `SAP Help: Search for check ${checkId}`,
        "https://help.sap.com/docs/abap-cloud",
      ],
      confidence: "low",
    };
  }

  const output = [
    `## Fix Suggestion`,
    `**Check:** ${checkId}`,
    `**Confidence:** ${suggestion.confidence.toUpperCase()}`,
    `**Summary:** ${suggestion.diffSummary}`,
    ``,
    `### Explanation`,
    suggestion.explanation,
    ``,
    `### Code Before (around line ${line})`,
    "```abap",
    suggestion.beforeCode,
    "```",
    ``,
    `### Code After (suggested fix)`,
    "```abap",
    suggestion.afterCode,
    "```",
    ``,
    `### References`,
    ...suggestion.references.map((r) => `- ${r}`),
    ``,
    suggestion.confidence === "high"
      ? `Use apply_fix with objectUri="${objectUri}" and the corrected full source to apply this change.`
      : `⚠️  Confidence is ${suggestion.confidence.toUpperCase()} — review the suggestion carefully before applying.`,
  ];

  return output.join("\n");
}
