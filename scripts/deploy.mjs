import { readFileSync } from "node:fs";
import {
  connect,
  storage,
  configure,
  local,
  migrate,
  wrangler,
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

async function deploy(mode) {
  if (mode && !["--initial", "--dry-run"].includes(mode))
    throw Error("Expected --initial or --dry-run");
  const dry = mode === "--dry-run";
  const initial = mode === "--initial";
  if (initial && process.env.GITHUB_ACTIONS)
    throw Error("Use --initial locally only");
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
    env: worker === c ? "" : "admin",
    flags: initial ? checkSecrets(worker) : dry ? ["--dry-run"] : [],
  }));
  if (!dry) await storage(get);
  migrate(c, dry);
  for (const { env, flags } of workers)
    wrangler("deploy", "--config", local, "--env=" + env, ...flags);
  if (!dry) {
    await checkSites(c);
    console.log("Sign-in page and anonymous access checks passed");
  }
}
if (import.meta.main) {
  if (process.argv.length > 3) throw Error("Pass only one deployment mode");
  await deploy(process.argv[2]);
}
