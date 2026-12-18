import { readFileSync } from "node:fs";
import {
  cloudflare,
  config,
  writeConfig,
  connect,
  storage,
  configure,
  migrate,
  publish,
} from "./cloudflare.mjs";

function checkSecrets(worker) {
  const file = ".env." + worker.vars.ROLE + ".json";
  let values;
  try {
    values = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw Error("Missing or invalid secret file " + file);
  }
  const names = worker.secrets.required;
  if (
    !values ||
    Object.keys(values).length !== names.length ||
    names.some(
      (name) => typeof values[name] !== "string" || !values[name].trim(),
    )
  )
    throw Error("Check secret names and values in " + file);
  for (const key of [
    "OWNER_KEY",
    "SESSION_KEY",
    "APPROVAL_KEY",
    "RUNNER_TOKEN",
  ])
    if (names.includes(key) && !/^[a-f0-9]{64}$/i.test(values[key]))
      throw Error("Use 32 random bytes in hex for " + key);
  return ["--secrets-file", file];
}

// Never send credentials or follow login redirects during smoke checks.
export async function checkSites(c, request = fetch) {
  const origin = c.vars.PUBLIC_ORIGIN;
  const admin = origin.replace(
    "https://" + c.name + ".",
    "https://" + c.env.admin.name + ".",
  );
  const probe = (url, method = "GET") =>
    request(url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: { "User-Agent": "gorilla-customizer-deploy/1" },
    });
  const page = await probe(origin);
  if (page.status !== 200 || !(await page.text()).includes('href="/login"'))
    throw Error("Public sign-in page unavailable");
  for (const result of [
    await probe(admin),
    await probe(origin + "/runner/" + crypto.randomUUID() + "/check", "POST"),
  ]) {
    const login =
      result.status === 302 &&
      new URL(result.headers.get("location"), origin).hostname.endsWith(
        ".cloudflareaccess.com",
      );
    const denied =
      [401, 403].includes(result.status) &&
      (await result.text()).trim() !== "Request refused";
    if (!login && !denied)
      throw Error("Check Cloudflare Access on admin and /runner/*");
  }
}

// Query each existing Worker directly. An individual Worker token cannot
// read the account subdomain, inspect storage or run migrations.
export async function workerUpdate(
  env,
  get,
  run = publish,
  save = writeConfig,
) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) ||
    env.GITHUB_REF !== "refs/heads/main"
  )
    throw Error("Worker updates require a push or manual deployment from main");
  if (!env.GITHUB_SHA || env.GITHUB_SHA !== env.MAIN_SHA)
    throw Error("Commit is no longer current on main. Deploy the latest main.");
  const hosts = [];
  for (const worker of [config, config.env.admin]) {
    const { subdomain } = await get("/workers/workers/" + worker.name);
    if (!subdomain?.enabled || !subdomain.url)
      throw Error("Complete local setup for " + worker.name);
    hosts.push(new URL(subdomain.url));
  }
  const prefix = hosts[0].hostname.split(".")[1];
  const c = configure(env.D1_DATABASE_ID, prefix, env.TURNSTILE_SITE_KEY);
  for (const [index, worker] of [c, c.env.admin].entries()) {
    if (
      hosts[index].origin !==
      "https://" + worker.name + "." + prefix + ".workers.dev"
    )
      throw Error("Unexpected workers.dev host for " + worker.name);

    // A Workers-only release must preserve the stores from local setup.
    const { bindings } = await get(
      "/workers/scripts/" + worker.name + "/settings",
    );
    const [db] = worker.d1_databases;
    const [bucket] = worker.r2_buckets;
    const currentDB = bindings?.find((b) => b.name === db.binding);
    const currentFiles = bindings?.find((b) => b.name === bucket.binding);
    if (currentDB?.type !== "d1" || currentDB.id !== db.database_id)
      throw Error("Check the DB binding and D1_DATABASE_ID for " + worker.name);
    if (
      currentFiles?.type !== "r2_bucket" ||
      currentFiles.bucket_name !== bucket.bucket_name ||
      (currentFiles.jurisdiction ?? "") !== (bucket.jurisdiction ?? "")
    )
      throw Error("Check the FILES bucket for " + worker.name);
  }
  save(c);
  run(c.env.admin, "admin", []);
  run(c, "", []);
  return c;
}

async function deploy(mode) {
  if (mode === "--workers-only") {
    const c = await workerUpdate(
      process.env,
      cloudflare(process.env.CLOUDFLARE_API_TOKEN),
    );
    await checkSites(c);
    return;
  }
  if (mode && !["--initial", "--dry-run"].includes(mode))
    throw Error("Expected --initial or --dry-run");
  const dry = mode === "--dry-run";
  const initial = mode === "--initial";
  const get = dry ? null : connect();
  const c = dry
    ? configure(
        "00000000-0000-0000-0000-000000000001",
        "example",
        "dry-run-site-key",
      )
    : configure(
        process.env.D1_DATABASE_ID,
        (await get("/workers/subdomain")).subdomain,
        process.env.TURNSTILE_SITE_KEY,
      );
  const workers = [c.env.admin, c].map((worker) => ({
    worker,
    env: worker === c ? "" : "admin",
    flags: initial ? checkSecrets(worker) : dry ? ["--dry-run"] : [],
  }));
  if (!dry) await storage(get);
  await migrate(c, dry);
  for (const { worker, env, flags } of workers) publish(worker, env, flags);
  if (!dry) {
    await checkSites(c);
    console.log("Sign-in page and anonymous access checks passed");
  }
}
if (import.meta.main) {
  if (process.argv.length > 3) throw Error("Pass only one deployment mode");
  await deploy(process.argv[2]);
}
