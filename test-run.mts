// Quick test runner — not shipped, only for local testing
// Run: npx tsx --no-warnings --env-file=.env test-run.mts
import { runAtcTool_handler } from "./src/tools/run-atc.js";

const result = await runAtcTool_handler({
  variant: "ZABAP_CLOUD_CLEAN_CORE",
  scopeType: "program",
  scopeName: "ZTEST_CLEAN",
  maxFindings: 100,
});

console.log(result);
