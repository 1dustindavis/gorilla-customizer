import { spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { configure, storage } from "./cloudflare.mjs";
import { checkSites } from "./deploy.mjs";

const id = "00000000-0000-0000-0000-000000000001";
const site = configure(id, "demo", "example-key");
test("both Workers use the same private stores with separate secrets", () => {
  assert.equal(
    site.vars.PUBLIC_ORIGIN,
    "https://gorilla-customizer.demo.workers.dev",
  );
  assert.deepEqual(site.d1_databases, site.env.admin.d1_databases);
  assert.deepEqual(site.r2_buckets, site.env.admin.r2_buckets);
  assert.equal(site.env.admin.preview_urls, false);
  assert.ok(!site.secrets.required.includes("APPROVAL_KEY"));
  assert.ok(!site.env.admin.secrets.required.includes("RUNNER_TOKEN"));
  assert.throws(() => configure(id, "bad.domain", "example-key"));
  assert.throws(() => configure(id, "demo", "REPLACE_WITH_SITE_KEY"));
});

test("setup provisions once, preserves unrelated rules and refuses unsafe storage", async () => {
  const calls = [],
    rules = [{ id: "multipart", enabled: true }];
  let db = null,
    bucket = null;
  const managed = { enabled: false };
  const get = async (path) => {
    if (path.startsWith("/d1/")) return db;
    if (path.endsWith("/managed")) return managed;
    if (path.endsWith("/custom")) return { domains: [] };
    if (path.endsWith("/lifecycle")) return { rules };
    return bucket;
  };
  const run = (...args) => {
    calls.push(args);
    if (args[0] === "d1") db = { name: "gorilla-customizer", uuid: id };
    else if (args[2] === "create") bucket = {};
    else
      rules.push({
        id: args[5],
        enabled: true,
        conditions: { prefix: args[6] },
        deleteObjectsTransition: {
          condition: { type: "Age", maxAge: Number(args[8]) * 86400 },
        },
      });
  };
  await assert.rejects(storage(get, false, run, id));
  await assert.rejects(storage(get, true, run, id));
  assert.equal(calls.length, 0);
  assert.equal(await storage(get, true, run, null), id);
  assert.equal(await storage(get, true, run, id), id);
  assert.equal(await storage(get, false, run, id), id);
  assert.equal(calls.length, 3);
  await assert.rejects(storage(get, true, run, "other"), /D1_DATABASE_ID/);
  managed.enabled = true;
  await assert.rejects(storage(get, true, run, id), /private/);
  managed.enabled = false;
  rules[1].conditions.prefix = "";
  await assert.rejects(storage(get, true, run, id), /lifecycle/);
  assert.equal(calls.length, 3);
});

test("anonymous checks distinguish a Worker refusal from an Access login", async () => {
  let exposed = "";
  const request = async (url, opts) => {
    assert.equal(opts.redirect, "manual");
    if (url === site.vars.PUBLIC_ORIGIN)
      return new Response('<a href="/login">Sign in</a>');
    if (url.includes(exposed) && exposed)
      return new Response("Request refused", { status: 403 });
    if (url.includes("/runner/"))
      return new Response("Forbidden", { status: 403 });
    return Response.redirect("https://demo.cloudflareaccess.com/login");
  };
  await checkSites(site, request);
  for (exposed of ["-admin.", "/runner/"])
    await assert.rejects(checkSites(site, request), /Access/);
});

test("GitHub Actions refuses setup and live deployments before authentication", () => {
  for (const args of [
    ["scripts/setup.mjs"],
    ["scripts/deploy.mjs"],
    ["scripts/deploy.mjs", "--initial"],
  ]) {
    const result = spawnSync(process.execPath, args, {
      env: {
        ...process.env,
        GITHUB_ACTIONS: "true",
        CLOUDFLARE_ACCOUNT_ID: "",
        CLOUDFLARE_API_TOKEN: "dummy",
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Actions can only use --dry-run/);
  }
});
