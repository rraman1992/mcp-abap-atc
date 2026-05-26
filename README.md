# mcp-abap-atc

An MCP (Model Context Protocol) server that connects to SAP ABAP systems via ADT REST APIs and provides AI-assisted ATC (ABAP Test Cockpit) code remediation. It enables AI agents (Claude, Cursor, VS Code Copilot) to run static analysis checks, inspect findings, and apply fixes to ABAP source code — all through a structured, safe, audited interface.

## Prerequisites

- Node.js 20 or higher
- An SAP ABAP system with ADT (ABAP Development Tools) REST services activated
  - Transaction SICF: activate `/sap/bc/adt`
  - User must have role `SAP_BC_DWB_ABAPDEVELOPER` or equivalent ADT authorizations
  - ATC must be configured (transaction ATC)

## Installation

```bash
git clone <repo>
cd mcp-abap-atc
npm install
npm run build
```

The build output is `dist/index.js`.

## Configuration

Set these environment variables before starting the server:

| Variable | Required | Default | Description |
|---|---|---|---|
| `SAP_HOST` | ✅ | — | SAP hostname (e.g. `myhost.cloud.sap`) |
| `SAP_PORT` | — | `44300` | HTTPS port |
| `SAP_CLIENT` | — | `000` | SAP client number |
| `SAP_USER` | ✅ | — | SAP username |
| `SAP_PASSWORD` | ✅ | — | SAP password |
| `SAP_LANG` | — | `EN` | Logon language |
| `SAP_SSL_VERIFY` | — | `true` | Set `false` for self-signed certificates |
| `DRY_RUN` | — | `false` | Set `true` to simulate apply_fix without writing to SAP |

## MCP Client Configuration

Add to your MCP client configuration (e.g. `.cursor/mcp.json`, Claude Desktop `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "mcp-abap-atc": {
      "command": "node",
      "args": ["./dist/index.js"],
      "env": {
        "SAP_HOST": "your-sap-host.cloud.sap",
        "SAP_PORT": "44300",
        "SAP_CLIENT": "100",
        "SAP_USER": "YOUR_USER",
        "SAP_PASSWORD": "YOUR_PASSWORD",
        "SAP_LANG": "EN",
        "SAP_SSL_VERIFY": "true",
        "DRY_RUN": "false"
      }
    }
  }
}
```

## Available Tools

### `connect_sap_system`
Validates connectivity and returns system information (SID, release, system type). Run this first to confirm the connection and detect if the system is production (which disables `apply_fix`).

### `list_atc_variants`
Lists all ATC check variants available in the system. Variants are grouped into Standard and Clean Core categories. Use the returned variant names with `run_atc`.

**Parameters:**
- `filter` (optional): case-insensitive substring to filter variant names

### `run_atc`
Executes ATC checks on an ABAP object. **The `variant` parameter is required** — there is no default. Returns a `runId` used with `show_findings`.

**Parameters:**
- `variant` (required): ATC variant name from `list_atc_variants`
- `scopeType` (required): `package` | `class` | `program` | `function_group` | `transport`
- `scopeName` (required): name of the object to check
- `maxFindings` (optional): max findings returned (default 100, max 500)

### `show_findings`
Displays findings from a completed ATC run grouped by object, sorted by priority (errors first).

**Parameters:**
- `runId` (required): ID from `run_atc`
- `filterPriority` (optional): 1 = errors only, 2 = errors + warnings, 3 = all
- `filterCategory` (optional): `security` | `performance` | `clean_core` | `naming` | `robustness` | `quality` | `modernization`

### `suggest_fix`
Analyzes an ATC finding and suggests code remediation with before/after snippets. Uses a built-in pattern registry covering SQL injection, SELECT *, LOOP+SELECT, obsolete statements, Clean Core API violations, missing SY-SUBRC checks, naming conventions, empty CATCH blocks, hardcoded values, and unused variables.

**Parameters:**
- `objectUri` (required): ADT URI from the finding
- `line` (required): line number of the finding
- `checkId` (required): ATC check identifier
- `message` (required): finding message text

### `apply_fix`
Applies a fix to the SAP system after user approval. Locks the object, writes the source, optionally activates, then unlocks. One object at a time.

**Parameters:**
- `objectUri` (required): ADT URI of the object
- `afterCode` (required): complete corrected source code
- `transportRequest` (required): TR number (e.g. `S4DK900123`)
- `activate` (optional): activate after saving (default `true`)

## Security Considerations

1. **Production protection**: On connect, the server detects production systems (by SID pattern or system type). `apply_fix` is automatically disabled on production systems.
2. **Transport required**: `apply_fix` always requires a transport request. Local objects (`$TMP`) are rejected.
3. **One object at a time**: `apply_fix` processes exactly one object per call. The AI agent must loop and seek user approval for each change.
4. **Audit log**: Every `apply_fix` call writes a structured audit entry to stderr: `[AUDIT] timestamp | USER=... | OBJECT=... | TR=... | STATUS=...`
5. **Dry-run mode**: Set `DRY_RUN=true` to simulate all write operations without modifying the SAP system.
6. **Credentials**: Never commit credentials. Use environment variables or a secrets manager.

## Example Session

```
User: Connect to the SAP system and check package ZMYAPP for Clean Core issues.

AI calls: connect_sap_system
→ { systemId: "S4D", systemType: "development", release: "758" }

AI calls: list_atc_variants { filter: "CLEAN" }
→ Clean Core / Cloud Readiness Variants:
  • CLEAN_CORE — Clean Core readiness check
  • S4_READY   — S/4HANA Cloud compatibility

AI calls: run_atc { variant: "CLEAN_CORE", scopeType: "package", scopeName: "ZMYAPP" }
→ ATC Run Complete | Run ID: abc123 | Total findings: 14 | Errors: 3 | Warnings: 11

AI calls: show_findings { runId: "abc123", filterPriority: 1 }
→ 🔴 [ERROR] Line 45 | TIER_CHECK | CLEAN_CORE
     Access to table BKPF via direct SELECT not allowed in ABAP Cloud

AI calls: suggest_fix { objectUri: "/sap/bc/adt/oo/classes/ZCL_FI_READER",
                        line: 45, checkId: "TIER_CHECK", message: "..." }
→ ## Fix Suggestion | Confidence: MEDIUM
  Replace direct table access with released CDS view or API...

User: Looks good, apply it with TR S4DK901234.

AI calls: apply_fix { objectUri: "...", afterCode: "...", transportRequest: "S4DK901234" }
→ Fix Applied Successfully | Activation: ACTIVATED
```

## Development

```bash
npm run dev        # watch mode
npm run typecheck  # type-check without building
npm run build      # production build
```

Logs go to stderr. The MCP transport uses stdout exclusively for protocol messages.
