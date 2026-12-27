import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));

process.env.WRANGLER_SEND_METRICS = "false";
process.env.WRANGLER_HIDE_BANNER = "true";
export const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
export const local = "wrangler.generated.jsonc";
const bucket = config.r2_buckets[0].bucket_name;
const database = config.d1_databases[0].database_name;

function invoke(args, env = process.env) {
  execFileSync(
    process.execPath,
    ["node_modules/wrangler/bin/wrangler.js", ...args],
    { stdio: "inherit", env },
  );
}

export function wrangler(...args) {
  invoke(args);
}

// Wrangler can exit zero after a declined overwrite. Require a deployment
// record from this invocation before publishing the next Worker.
export function publish(worker, env, flags, run = invoke) {
  const args = ["deploy", "--config", local, "--env=" + env, ...flags];
  if (flags.includes("--dry-run")) return run(args);

  const dir = mkdtempSync(join(tmpdir(), "gorilla-deploy-"));
  const output = join(dir, "result.jsonl");
  try {
    run(args, { ...process.env, WRANGLER_OUTPUT_FILE_PATH: output });
    const lines = existsSync(output)
      ? readFileSync(output, "utf8").split("\n")
      : [];
    const published = lines.filter(Boolean).some((line) => {
      const entry = JSON.parse(line);
      return (
        entry.type === "deploy" &&
        entry.worker_name === worker.name &&
        entry.version_id
      );
    });
    if (!published) throw Error("No deployment confirmed for " + worker.name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function connect() {
  if (process.env.GITHUB_ACTIONS)
    throw Error(
      "Run setup and full deployments locally. Actions can only use --dry-run or --workers-only.",
    );
  if (existsSync(".env.deploy")) process.loadEnvFile(".env.deploy");
  // Use the same interactive login for API checks and Wrangler commands.
  // Keep the session token out of logs, arguments and generated config.
  let session;
  try {
    session = JSON.parse(
      execFileSync(
        process.execPath,
        ["node_modules/wrangler/bin/wrangler.js", "auth", "token", "--json"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
      ),
    );
  } catch {
    throw Error("Run npx wrangler login first");
  }
  if (session?.type !== "oauth" || !session.token)
    throw Error("Unset Cloudflare API credentials and run npx wrangler login");
  return cloudflare(session.token);
}

export function cloudflare(token) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!/^[a-f0-9]{32}$/.test(account)) throw Error("Set CLOUDFLARE_ACCOUNT_ID");

  if (!token) throw Error("Missing Cloudflare deployment token");
  return async (path, optional = false) => {
    const response = await fetch(
      "https://api.cloudflare.com/client/v4/accounts/" + account + path,
      {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      },
    );
    if (optional && response.status === 404) return null;
    const data = await response.json();
    if (!response.ok || !data.success)
      throw Error(
        "Cloudflare GET " + path + " failed (" + response.status + ")",
      );
    return data.result;
  };
}

// Only setup may create storage. Deployment must find the original database.
export async function storage(
  get,
  create = false,
  run = wrangler,
  expected = process.env.D1_DATABASE_ID,
) {
  const path = "/r2/buckets/" + bucket;
  const dbPath = "/d1/database/" + database + "?fields=uuid,name";
  let db = await get(dbPath, create && !expected);
  if (!db && create && !expected) {
    run("d1", "create", database, "--no-update-config");
    db = await get(dbPath);
  }
  if (db?.name !== database || !db.uuid) throw Error("Unexpected D1 database");
  if (expected && db.uuid !== expected)
    throw Error("D1_DATABASE_ID does not match the existing database");
  if (!(await get(path, create && !expected))) {
    if (!create || expected) throw Error("Missing R2 bucket");
    run("r2", "bucket", "create", bucket, "--no-update-config");
  }
  const managed = await get(path + "/domains/managed");
  const custom = await get(path + "/domains/custom");
  if (managed.enabled !== false || custom.domains.length)
    throw Error("R2 bucket must be private");
  const ruleName = "expire-packages";
  const expireDays = 16; // One day beyond the 15-day signed download window.
  const { rules } = await get(path + "/lifecycle");
  for (const r of rules) {
    if (r.id === ruleName) {
      const condition = r.deleteObjectsTransition?.condition;
      if (
        !r.enabled ||
        r.conditions.prefix !== "packages/" ||
        condition?.type !== "Age" ||
        condition.maxAge !== expireDays * 86400
      )
        throw Error(
          "Check the expire-packages lifecycle rule (packages/ must expire after 16 days)",
        );
    } else if (r.enabled && r.deleteObjectsTransition)
      throw Error("Unexpected expiration rule on dedicated bucket");
  }
  if (!rules.some((r) => r.id === ruleName)) {
    if (!create) throw Error("Missing package expiration rule");
    run(
      "r2",
      "bucket",
      "lifecycle",
      "add",
      bucket,
      ruleName,
      "packages/",
      "--expire-days",
      String(expireDays),
    );
  }
  return db.uuid;
}

export function configure(id, subdomain, sitekey) {
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    throw Error("Invalid D1 ID");
  if (!subdomain || !/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(subdomain))
    throw Error("Invalid workers.dev subdomain");
  if (
    !/^[a-zA-Z0-9_-]{10,100}$/.test(sitekey) ||
    sitekey === config.vars.TURNSTILE_SITE_KEY
  )
    throw Error("Set TURNSTILE_SITE_KEY");
  const c = structuredClone(config);
  const origin = (name) => "https://" + name + "." + subdomain + ".workers.dev";
  for (const worker of [c, c.env.admin]) {
    worker.d1_databases[0].database_id = id;
    worker.workers_dev = true;
    worker.preview_urls = false;
  }
  c.vars.PUBLIC_ORIGIN = origin(c.name);
  c.vars.TURNSTILE_SITE_KEY = sitekey;
  return c;
}

export function writeConfig(c) {
  writeFileSync(local, JSON.stringify(c, null, 2));
}

async function confirmMigration(db) {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    process.stdout.write(
      `Apply any pending migrations to remote D1 ${db.database_name} (${db.database_id})? [y/N] `,
    );
    for await (const line of input) return /^(y|yes)$/i.test(line.trim());
    return false;
  } finally {
    input.close();
  }
}

export async function migrate(
  c,
  dry = false,
  { confirm = confirmMigration, run = wrangler, save = writeConfig } = {},
) {
  // Wrangler exits successfully when its own migration prompt is declined.
  if (!dry && !(await confirm(c.d1_databases[0])))
    throw Error("Migration cancelled. Stopping before deployment.");
  save(c);
  run(
    "d1",
    "migrations",
    "apply",
    "DB",
    dry ? "--local" : "--remote",
    "--force",
    "--config",
    local,
    "--env=",
  );
}
