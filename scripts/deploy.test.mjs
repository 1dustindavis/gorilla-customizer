import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { configure, migrate, publish, storage } from "./cloudflare.mjs";
import { checkSites, workerUpdate } from "./deploy.mjs";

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

test("both Workers omit request logs and traces", () => {
  for (const worker of [site, site.env.admin]) {
    assert.equal(worker.observability.logs.invocation_logs, false);
    assert.equal(worker.observability.traces.enabled, false);
  }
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
  const condition = rules[1].deleteObjectsTransition.condition;
  assert.equal(condition.maxAge, 16 * 86400);
  condition.maxAge = 2 * 86400;
  await assert.rejects(storage(get, false, run, id), /16 days/);
  condition.maxAge = 16 * 86400;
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

test("GitHub Actions refuses setup and full deployments before authentication", () => {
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

test("remote migrations require confirmation and skip Wrangler's second prompt", async () => {
  const calls = [];
  const options = {
    confirm: async () => false,
    run: (...args) => calls.push(args),
    save: () => calls.push(["save"]),
  };
  await assert.rejects(migrate(site, false, options), /Migration cancelled/);
  assert.deepEqual(calls, []);

  options.confirm = async (db) => db.database_id === id;
  await migrate(site, false, options);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].slice(0, 4), ["d1", "migrations", "apply", "DB"]);
  assert.ok(calls[1].includes("--remote"));
  assert.ok(calls[1].includes("--force"));

  options.confirm = () => assert.fail("Dry runs must be noninteractive");
  await migrate(site, true, options);
  assert.ok(calls.at(-1).includes("--local"));
});

test("only the current main commit can update existing Workers", async () => {
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_SHA: "a".repeat(40),
    MAIN_SHA: "a".repeat(40),
    D1_DATABASE_ID: id,
    TURNSTILE_SITE_KEY: "example-key",
  };
  const reads = [],
    commands = [];
  const get = async (path) => {
    reads.push(path);
    if (path.endsWith("/settings"))
      return {
        bindings: [
          { type: "d1", name: "DB", id },
          { type: "r2_bucket", name: "FILES", bucket_name: "gorilla-customizer" },
        ],
      };
    return {
      subdomain: {
        enabled: true,
        url: "https://" + path.split("/").at(-1) + ".demo.workers.dev",
      },
    };
  };
  const update = (settings, read = get) =>
    workerUpdate(
      settings,
      read,
      (worker, env, flags) => commands.push([worker.name, env, flags]),
      (c) => assert.deepEqual(c, site),
    );
  for (const event of ["pull_request", "pull_request_target", "workflow_run"])
    await assert.rejects(update({ ...env, GITHUB_EVENT_NAME: event }), /from main/);
  for (const event of ["push", "workflow_dispatch"]) {
    const ctx = { ...env, GITHUB_EVENT_NAME: event };
    for (const ref of ["refs/heads/other", "refs/tags/main"])
      await assert.rejects(update({ ...ctx, GITHUB_REF: ref }), /from main/);
    await assert.rejects(update({ ...ctx, GITHUB_ACTIONS: "" }), /from main/);
    for (const sha of [undefined, "b".repeat(40)])
      await assert.rejects(update({ ...ctx, MAIN_SHA: sha }), /current on main/);
  }
  assert.deepEqual(reads, []);
  await assert.rejects(
    update(env, async (path) => (path.endsWith("-admin") ? {} : get(path))),
    /local setup/,
  );
  await assert.rejects(
    update({ ...env, D1_DATABASE_ID: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }),
    /DB binding/,
  );
  for (const name of ["gorilla-customizer", "gorilla-customizer-admin"]) {
    for (const [index, change, error] of [
      [0, { id: "other" }, /DB binding/],
      [1, { bucket_name: "other" }, /FILES bucket/],
      [1, { type: "kv_namespace" }, /FILES bucket/],
      [1, { jurisdiction: "eu" }, /FILES bucket/],
      [0, { name: "missing" }, /DB binding/],
    ]) {
      await assert.rejects(
        update(env, async (path) => {
          const result = await get(path);
          if (path === "/workers/scripts/" + name + "/settings")
            Object.assign(result.bindings[index], change);
          return result;
        }),
        error,
      );
    }
  }
  assert.deepEqual(commands, []);
  reads.length = 0;
  await update(env);
  const manual = commands.splice(0);
  reads.length = 0;
  await update({ ...env, GITHUB_EVENT_NAME: "push" });
  assert.deepEqual(commands, manual);
  assert.deepEqual(reads, [
    "/workers/workers/gorilla-customizer",
    "/workers/workers/gorilla-customizer-admin",
    "/workers/scripts/gorilla-customizer/settings",
    "/workers/scripts/gorilla-customizer-admin/settings",
  ]);
  assert.deepEqual(commands, [
    ["gorilla-customizer-admin", "admin", []],
    ["gorilla-customizer", "", []],
  ]);
});

test("publication needs a version ID for the expected Worker", () => {
  const worker = site.env.admin;
  const entry = { type: "deploy", worker_name: worker.name, version_id: id };
  let path;
  const attempt = (record) => publish(worker, "admin", [], (args, env) => {
    assert.ok(args.includes("--env=admin"));
    path = env.WRANGLER_OUTPUT_FILE_PATH;
    if (record) writeFileSync(path, JSON.stringify(record) + "\n");
  });
  attempt(entry);
  assert.ok(!existsSync(path));
  for (const record of [
    null,
    { ...entry, version_id: null },
    { ...entry, worker_name: site.name },
    { ...entry, type: "version-upload" },
  ]) {
    assert.throws(() => attempt(record), /No deployment confirmed/);
    assert.ok(!existsSync(path));
  }
});
