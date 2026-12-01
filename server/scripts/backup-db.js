import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";
import { serverDir, dataDir } from "./_cli.js";
import { readDbConfig } from "../settings/env.js";
import { createPostgresMaintenance } from "../lib/postgresMaintenance.js";

const projectRootDir = path.resolve(serverDir, "..");
dotenv.config({ path: path.join(projectRootDir, ".env"), quiet: true });
dotenv.config({ path: path.join(serverDir, ".env"), override: true, quiet: true });

const backupDir = path.join(dataDir, "backups");

async function main() {
  const dbConfig = readDbConfig();
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `chatdesk-backup-${stamp}.dump`);
  await createPostgresMaintenance({ config: dbConfig }).backup(backupPath);
  console.log(`PostgreSQL backup created: ${backupPath}`);
}

// Run the CLI flow only when executed directly (node scripts/backup-db.js).
// Importing the module (e.g. from tests) must stay side-effect-free so the
// backup flow is unit-testable.
const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  await main();
}
