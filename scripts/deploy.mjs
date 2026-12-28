import fs from "node:fs";
import path from "node:path";
import process from "node:process";

function readVaultFromEnvLocal(rootDir) {
  const envPath = path.join(rootDir, ".env.local");
  if (!fs.existsSync(envPath)) return null;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (key !== "OBSIDIAN_VAULT") continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    return val;
  }
  return null;
}

const rootDir = process.cwd();
const vaultPath =
  process.argv[2] ||
  process.env.OBSIDIAN_VAULT ||
  readVaultFromEnvLocal(rootDir);

if (!vaultPath) {
  console.error(
    [
      "Missing target Obsidian vault path.",
      "Provide it via one of:",
      '  1. OBSIDIAN_VAULT="/path/to/YourVault" npm run deploy',
      '  2. Create a .env.local file with: OBSIDIAN_VAULT="/path/to/YourVault"',
      '  3. npm run deploy -- "/path/to/YourVault"',
    ].join("\n")
  );
  process.exit(1);
}

const resolvedVault = path.resolve(vaultPath);
if (!fs.existsSync(resolvedVault)) {
  console.error(`Vault path does not exist: ${resolvedVault}`);
  process.exit(1);
}

const pluginDir = path.join(resolvedVault, ".obsidian", "plugins", "pasteboard");

// Guard against accidentally overwriting if target is currently a symlink
if (fs.existsSync(pluginDir) && fs.lstatSync(pluginDir).isSymbolicLink()) {
  console.error(
    `Target is a symlink (${pluginDir}). Remove it first with:\n  unlink "${pluginDir}"`
  );
  process.exit(1);
}

fs.mkdirSync(pluginDir, { recursive: true });

const files = ["manifest.json", "main.js", "styles.css"];
for (const file of files) {
  const src = path.join(rootDir, file);
  if (!fs.existsSync(src)) {
    console.error(`Missing built file: ${src}. Run "npm run build" first.`);
    process.exit(1);
  }
  fs.copyFileSync(src, path.join(pluginDir, file));
}

console.log(`Deployed Pasteboard (${files.join(", ")}) -> ${pluginDir}`);
