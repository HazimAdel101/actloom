import { readFileSync, writeFileSync } from "node:fs";
import { openApi } from "../src/openapi";
const path = new URL("../openapi.json", import.meta.url);
const content = JSON.stringify(openApi(), null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== content) throw new Error("Regenerate OpenAPI using npm run openapi.");
} else writeFileSync(path, content);
