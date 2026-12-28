import { checkRunner, checkSettings } from "../scripts/verify.mjs";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

registerHooks({
  load(url, ctx, next) {
    if (url.endsWith(".html") || url.endsWith(".json"))
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export default " +
          (url.endsWith(".html")
            ? JSON.stringify(readFileSync(new URL(url), "utf8"))
            : readFileSync(new URL(url), "utf8")),
      };
    return next(url, ctx);
  },
});
import { discover, selectReleases } from "./releases.mjs";
function release(version, prerelease = false) {
  return {
    tag_name: "v" + version,
    prerelease,
    draft: false,
    published_at: "2026-12-01T00:00:00Z",
    assets: [
      {
        name: "gorilla-" + version + ".msix",
        state: "uploaded",
        digest: "sha256:" + "a".repeat(64),
      },
    ],
  };
}
const { default: worker, sweep } = await import("./worker.js");

function mock(t, push) {
  const tasks = [];
  const waitUntil = (task) => tasks.push(task);
  const drain = () => Promise.all(tasks.splice(0));
  const origin = push ? "https://gorilla-customizer.demo.workers.dev" : "https://test";
  const db = new DatabaseSync(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(new URL(name, dir), "utf8"));
  assert.equal(db.prepare("SELECT enabled FROM budget").get().enabled, 0);
  db.exec("UPDATE budget SET enabled=1");
  const files = new Map();
  const shared = {
    OWNER_KEY: "o".repeat(32),
    DB: {
      prepare(q) {
        const stmt = db.prepare(q);
        const build = (params) => ({
          bind: (...p) => build(p),
          first: () => stmt.get(...params),
          all: () => ({ results: stmt.all(...params) }),
          run: () => ({ meta: stmt.run(...params) }),
        });
        return build([]);
      },
    },
    FILES: {
      async put(k, v, opts) {
        if (opts && files.has(k)) return null;
        files.set(k, typeof v === "string" ? v : await new Response(v).text());
        return true;
      },
      get(k) {
        return files.has(k)
          ? { body: files.get(k), json: () => JSON.parse(files.get(k)) }
          : null;
      },
      delete(keys) {
        for (const k of [keys].flat()) files.delete(k);
      },
    },
  };
  const admin = {
    ...shared,
    ROLE: "admin",
    ADMIN_EMAIL: "admin@example.test",
    APPROVAL_KEY: "a".repeat(32),
  };
  const user = {
    ...shared,
    ROLE: "user",
    RUNNER_TOKEN: "t".repeat(32),
    PUBLIC_ORIGIN: origin,
    OAUTH_CLIENT_ID: "test",
    OAUTH_CLIENT_SECRET: "secret",
    SESSION_KEY: "s".repeat(32),
    BURST: { limit: () => ({ success: true }) },
    TURNSTILE_SECRET: "test",
  };
  const jobs = [];
  const recent = [release("2.31.18", true)];
  const profile = {
    id: 42,
    login: "member",
    type: "User",
    created_at: "2015-01-01T00:00:00Z",
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    // The pinned Workers compatibility date rejects redirect mode "error".
    assert.equal(options.redirect, "manual");
    if (url === "https://api.pushover.net/1/messages.json") return push(options);
    if (url.endsWith("/releases/latest"))
      return Response.json(release("2.31.0"));
    if (url.endsWith("/releases?per_page=20")) return Response.json(recent);
    if (url === "https://github.com/login/oauth/access_token") {
      const challenge = createHash("sha256")
        .update(options.body.get("code_verifier"))
        .digest("base64url");
      return Response.json({
        access_token: challenge === profile.challenge ? "fake" : null,
      });
    }
    if (url === "https://api.github.com/user") return Response.json(profile);
    if (url.endsWith("/siteverify")) {
      const token = options.body.get("response");
      return Response.json({
        success: token !== "invalid",
        hostname: token === "wrong" ? "bad" : new URL(origin).hostname,
        action: token === "other" ? "other" : "branding",
      });
    }
    if (!url.endsWith("/dispatches")) throw Error("unexpected URL");
    jobs.push(JSON.parse(options.body));
    return new Response(null, { status: 204 });
  });
  function session(id) {
    const hmac = (key, v) => createHmac("sha256", key).update(v).digest("hex");
    const data =
      hmac(user.OWNER_KEY, "github:" + id) +
      ".member." +
      (Math.floor(Date.now() / 1000) + 300);
    return "__Host-session=" + data + "." + hmac(user.SESSION_KEY, data);
  }
  function call(path, body, email = 42, options = {}) {
    const headers = {
      "Content-Type": "application/json",
      Cookie: typeof email === "number" ? session(email) : "",
      "X-Customizer": "1",
      Origin: origin,
      ...options,
    };
    const data = typeof body === "string" ? body : JSON.stringify(body);
    if (data) headers["Content-Length"] = Buffer.byteLength(data);
    return worker.fetch(
      new Request(origin + "/" + path, {
        headers,
        method: data ? "POST" : "GET",
        body: data,
      }),
      email === admin.ADMIN_EMAIL ? admin : user,
      { waitUntil, access: { getIdentity: () => ({ email }) } },
    );
  }
  function tick() {
    worker.scheduled({}, user, { waitUntil });
    return drain();
  }
  return { call, files, db, user, admin, jobs, profile, recent, drain, tick };
}
const input = {
  token: "ok",
  name: "Example Center",
  pixels: Buffer.alloc(360000, 255).toString("base64"),
  save: true,
};
test("private approval, one-time claim, authenticated download, expiry, rebuild and revocation", async (t) => {
  const { call, files, db, user, admin, jobs } = mock(t);
  const review = (p, b, h) => call(p, b, admin.ADMIN_EMAIL, h);
  const runner = (action, body = "") =>
    call(
      "runner/" + jobs.at(-1).inputs.request_id + "/" + action,
      body || "x",
      null,
      { Authorization: "Bearer " + user.RUNNER_TOKEN },
    );
  const other = 43;
  assert.equal((await call("list", undefined, null)).status, 401);
  assert.equal(
    (await call("submit", input, undefined, { Origin: "https://elsewhere" }))
      .status,
    403,
  );
  assert.equal((await call("submit", { ...input, pixels: "123" })).status, 400);
  assert.equal((await call("submit", { ...input, name: "<x>" })).status, 400);
  const { id } = await (await call("submit", input)).json();
  assert.equal(jobs.length, 0);
  assert.equal((await call(id + "/preview", undefined, other)).status, 404);
  assert.equal((await call(id + "/approve", {})).status, 403);
  const preview = await (await review(id + "/preview")).json();
  assert.equal((await review(id + "/approve", {})).status, 409);
  const headers = { "X-Reviewed": preview.fingerprint };
  assert.equal((await review(id + "/approve", {}, headers)).status, 200);
  assert.deepEqual(Object.keys(jobs[0].inputs), ["request_id"]);
  assert.equal(
    (await call("runner/" + jobs[0].inputs.request_id + "/claim", {})).status,
    403,
  );
  const claim = await (await runner("claim")).json();
  assert.equal(claim.login, undefined);
  assert.equal(
    claim.proof,
    "0cbf0f8219dba030648537e15e7a7a0a12bc0a92ffc3895793b7f608c1e45b56",
  );
  assert.equal(claim.revision, 1);
  assert.equal(claim.pixels, input.pixels);
  assert.equal((await runner("claim")).status, 409);
  assert.equal((await runner("check")).status, 200);
  assert.equal((await runner("upload", "package")).status, 200);
  assert.equal(
    (await call(id + "/download?version=2.31.0.1", undefined, other)).status,
    404,
  );
  assert.equal(
    await (await call(id + "/download?version=2.31.0.1")).text(),
    "package",
  );
  assert.equal((await (await call(id + "/build", {})).json()).reused, true);
  assert.equal(
    (await (await call("submit", { ...input, token: null })).json()).id,
    id,
  );
  assert.equal(jobs.length, 1);
  db.exec(
    "UPDATE requests SET download_until=1,started=1; DELETE FROM usage WHERE kind='build'",
  );
  await sweep(user);
  assert.equal(files.size, 1);
  assert.equal((await call(id + "/build", {})).status, 200);
  assert.equal((await (await runner("claim")).json()).revision, 2);
  await runner("fail");
  db.exec("DELETE FROM usage WHERE kind='build'");
  const duplicate = await (
    await call("submit", { ...input, save: false })
  ).json();
  assert.equal(jobs.length, 3);
  await runner("claim");
  await runner("upload", "package");
  assert.ok(!files.has("brands/" + duplicate.id));
  await call("submit", input, other);
  await call("submit", { ...input, name: "Different Name" });
  assert.equal(jobs.length, 3);
  assert.equal((await review("revoke/" + preview.fingerprint, {})).status, 200);
  assert.equal((await call(id + "/preview")).status, 404);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get().n, 0);
  db.exec("UPDATE requests SET expires=1");
  await sweep(user);
  assert.equal(files.size, 0);
});
test("cannot substitute branding after review", async (t) => {
  const { call, admin, files } = mock(t);
  const { id } = await (await call("submit", input)).json();
  const { fingerprint } = await (await call(id + "/preview")).json();
  files.set(
    "brands/" + id,
    JSON.stringify({ ...input, name: "Different App" }),
  );
  assert.equal(
    (
      await call(id + "/approve", {}, admin.ADMIN_EMAIL, {
        "X-Reviewed": fingerprint,
      })
    ).status,
    409,
  );
  assert.equal((await call(id + "/reject", {}, admin.ADMIN_EMAIL)).status, 200);
  assert.equal(files.size, 0);
});

test("OAuth binds the callback to the browser, enforces age and signs a host-only session", async (t) => {
  const { call, profile } = mock(t);
  const login = await call("login", undefined, null);
  const query = new URL(login.headers.get("Location")).searchParams;
  assert.equal(query.get("scope"), "");
  assert.equal(query.get("code_challenge_method"), "S256");
  profile.challenge = query.get("code_challenge");
  const flow = { Cookie: login.headers.get("Set-Cookie").split(";")[0] };
  assert.equal(
    (await call("callback?code=x&state=bad", undefined, null, flow)).status,
    403,
  );
  const finish = () =>
    call("callback?code=x&state=" + query.get("state"), undefined, null, flow);
  profile.created_at = new Date().toISOString();
  assert.equal((await finish()).headers.get("Location"), "/?error=age");
  profile.created_at = "2014-01-01";
  const session = (await finish()).headers
    .getSetCookie()
    .find((c) => c.startsWith("__Host-session="));
  assert.match(session, /Secure; HttpOnly; SameSite=Lax/);
  const Cookie = session.split(";")[0];
  assert.equal((await call("list", undefined, null, { Cookie })).status, 200);
  assert.equal(
    (
      await call("list", undefined, null, {
        Cookie: Cookie.replace("member", "fake"),
      })
    ).status,
    401,
  );
  assert.match(
    (await call("logout", {}, null, { Cookie })).headers.get("Set-Cookie"),
    /Max-Age=0/,
  );
});
test("verification and rolling review quota apply before storage and survive deletion", async (t) => {
  const { call, db, files, user } = mock(t);
  for (const token of [null, "wrong", "invalid", "other"])
    assert.equal(
      (await call("submit", { ...input, token })).status,
      token ? 403 : 428,
    );
  assert.equal(files.size, 0);
  for (let i = 0; i < 10; i++) {
    const { id } = await (await call("submit", input)).json();
    assert.equal((await call("submit", input)).status, 429);
    await call(id + "/delete", {});
  }
  assert.equal((await call("submit", input)).status, 429);
  db.exec("UPDATE usage SET at=1");
  await sweep(user);
  assert.equal((await call("submit", input)).status, 200);
  user.BURST.limit = () => ({ success: false });
  assert.equal((await call("login")).status, 429);
});
test("one global slot, two concurrent approvals, pause and per-account limits", async (t) => {
  const { call, db, admin, jobs, user } = mock(t);
  const budget = db
    .prepare("SELECT daily,monthly FROM budget WHERE id=1")
    .get();
  assert.equal(budget.daily, 250);
  assert.equal(budget.monthly, 1000);
  db.exec("UPDATE budget SET monthly=1");
  const prepare = async (id) => {
    const r = await (await call("submit", input, id)).json();
    const fp = (
      await (await call(r.id + "/preview", undefined, admin.ADMIN_EMAIL)).json()
    ).fingerprint;
    return () =>
      call(r.id + "/approve", {}, admin.ADMIN_EMAIL, { "X-Reviewed": fp });
  };
  const a = await prepare(42),
    b = await prepare(43);
  await Promise.all([a(), b()]);
  assert.equal(jobs.length, 1);
  const row = db.prepare("SELECT * FROM requests WHERE state='ready'").get();
  assert.equal(row.login, null);
  const account =
    db.prepare("SELECT id FROM requests ORDER BY rowid").get().id === row.id
      ? 42
      : 43;
  const build = async () => (await call(row.id + "/build", {}, account)).json();
  db.exec("UPDATE budget SET enabled=0,monthly=1000");
  assert.equal((await build()).limited, true);
  const claim = await call(
    "runner/" + jobs[0].inputs.request_id + "/claim",
    "x",
    null,
    { Authorization: "Bearer " + user.RUNNER_TOKEN },
  );
  assert.equal(claim.status, 503);
  db.exec("UPDATE budget SET enabled=1,daily=1");
  assert.equal((await build()).limited, true);
  db.exec("UPDATE budget SET daily=250");
  const time = Date.UTC(2026, 11, 15, 12) / 1000;
  t.mock.method(Date, "now", () => time * 1000);
  const add = db.prepare("INSERT INTO usage VALUES (?,'build',?)");
  for (let i = 0; i < 10; i++) add.run(row.owner, time - 120);
  assert.equal((await build()).limited, true);
  db.exec("DELETE FROM usage");
  for (let i = 0; i < 100; i++) add.run(row.owner, time - 86400);
  assert.equal((await build()).limited, true);
  assert.equal(db.prepare("SELECT last FROM revisions").get().last, 1);
  db.exec("DELETE FROM usage");
  for (let i = 0; i < 9; i++) add.run(row.owner, time - 120);
  for (let i = 0; i < 90; i++) add.run(row.owner, time - 86400);
  await build();
  assert.equal(jobs.length, 2);
});

test("a replacement preserves the review slot and invalidates the old preview", async (t) => {
  const { call, db, files, admin, jobs } = mock(t);
  const { id } = await (await call("submit", input)).json();
  const old = db.prepare("SELECT * FROM requests").get();
  const replacement = {
    ...input,
    replace: id,
    name: "Revised Center",
    save: false,
    pixels: Buffer.alloc(360000, 88).toString("base64"),
  };
  assert.equal((await call("submit", replacement, 43)).status, 409);
  assert.equal(
    (await call("submit", { ...replacement, token: null })).status,
    428,
  );
  assert.equal(files.size, 1);
  const decisions = await Promise.all([
    call("submit", replacement),
    call("submit", replacement),
  ]);
  assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
  const current = db.prepare("SELECT * FROM requests").get();
  assert.notEqual(current.id, id);
  assert.equal(current.saved, 0);
  assert.equal(current.created, old.created);
  assert.equal(current.expires, old.expires);
  assert.equal(db.prepare("SELECT count(*) FROM usage").get()["count(*)"], 1);
  assert.deepEqual([...files.keys()], ["brands/" + current.id]);
  const review = (key, fp) =>
    call(key + "/approve", {}, admin.ADMIN_EMAIL, { "X-Reviewed": fp });
  assert.equal((await review(id, old.fingerprint)).status, 404);
  assert.equal((await review(current.id, old.fingerprint)).status, 409);
  assert.equal(jobs.length, 0);
  const preview = await (
    await call(current.id + "/preview", undefined, admin.ADMIN_EMAIL)
  ).json();
  assert.equal(preview.name, replacement.name);
  assert.equal(preview.pixels, replacement.pixels);
  assert.equal((await review(current.id, preview.fingerprint)).status, 200);
  assert.equal(jobs.length, 1);
  assert.equal(
    (await call("submit", { ...input, replace: current.id })).status,
    409,
  );
});

test("a failed review cannot leave a reusable approval after rejection", async (t) => {
  const { db, call, admin, jobs } = mock(t);
  const { id } = await (await call("submit", input)).json();
  const { fingerprint } = await (
    await call(id + "/preview", undefined, admin.ADMIN_EMAIL)
  ).json();
  db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE OF state ON requests WHEN NEW.state='ready'
BEGIN SELECT RAISE(ABORT,'interrupted'); END;`);
  assert.equal(
    (
      await call(id + "/approve", {}, admin.ADMIN_EMAIL, {
        "X-Reviewed": fingerprint,
      })
    ).status,
    500,
  );
  assert.equal(db.prepare("SELECT 1 FROM approvals").get(), undefined);
  assert.equal((await call(id + "/reject", {}, admin.ADMIN_EMAIL)).status, 200);
  assert.equal((await call("submit", { ...input, token: null })).status, 428);
  assert.equal(jobs.length, 0);
});

test("revocation cuts off every matching request even when R2 deletion fails", async (t) => {
  const { db, call, admin, user, jobs, files } = mock(t);
  const { id } = await (await call("submit", input)).json();
  const { fingerprint } = await (
    await call(id + "/preview", undefined, admin.ADMIN_EMAIL)
  ).json();
  const runner = (action) =>
    call("runner/" + jobs.at(-1).inputs.request_id + "/" + action, "x", null, {
      Authorization: "Bearer " + user.RUNNER_TOKEN,
    });
  assert.equal(
    (
      await call(id + "/approve", {}, admin.ADMIN_EMAIL, {
        "X-Reviewed": fingerprint,
      })
    ).status,
    200,
  );
  await runner("claim");
  await runner("fail");
  db.exec("DELETE FROM usage WHERE kind='build'");
  const second = await (await call("submit", { ...input, save: false })).json();
  assert.notEqual(id, second.id);
  await runner("claim");
  const remove = user.FILES.delete;
  user.FILES.delete = () => {
    throw Error("Unavailable");
  };
  await runner("upload");
  assert.ok(files.has("brands/" + second.id));
  assert.equal((await call(second.id + "/preview")).status, 404);
  assert.equal(
    (await call(second.id + "/download?version=2.31.0.2")).status,
    200,
  );
  assert.equal(
    (await call("revoke/" + fingerprint, {}, admin.ADMIN_EMAIL)).status,
    200,
  );
  assert.equal(
    (await call(second.id + "/download?version=2.31.0.2")).status,
    404,
  );
  assert.equal((await call(id + "/preview")).status, 404);
  assert.equal(db.prepare("SELECT 1 FROM requests").get(), undefined);
  assert.ok(files.size > 0);
  user.FILES.delete = remove;
  db.exec("UPDATE cleanup SET due=0");
  await sweep(user);
  assert.equal(files.size, 0);
  assert.equal(db.prepare("SELECT 1 FROM cleanup").get(), undefined);
});

test("interrupted uploads stay private and are collected without losing published artwork", async (t) => {
  const { db, user, files, call } = mock(t);
  const put = user.FILES.put;
  user.FILES.put = async (...args) => {
    await put(...args);
    throw Error("Lost response");
  };
  assert.equal((await call("submit", input)).status, 500);
  assert.equal(db.prepare("SELECT 1 FROM requests").get(), undefined);
  user.FILES.put = put;
  const { id } = await (await call("submit", input)).json();
  db.exec(`CREATE TRIGGER interrupt BEFORE UPDATE OF id ON requests
BEGIN SELECT RAISE(ABORT,'interrupted'); END;`);
  const replacement = { ...input, name: "Updated", replace: id };
  assert.equal((await call("submit", replacement)).status, 500);
  assert.equal(files.size, 3);
  db.exec("DROP TRIGGER interrupt; UPDATE cleanup SET due=0");
  await sweep(user);
  assert.deepEqual([...files.keys()], ["brands/" + id]);
  const remove = user.FILES.delete;
  user.FILES.delete = () => {
    throw Error("Unavailable");
  };
  const next = await (await call("submit", replacement)).json();
  assert.equal(files.size, 2);
  user.FILES.delete = remove;
  db.exec("UPDATE cleanup SET due=0");
  await sweep(user);
  assert.deepEqual([...files.keys()], ["brands/" + next.id]);
  db.exec("UPDATE requests SET state='deleted',expires=0");
  await sweep(user);
  assert.equal(files.size, 0);
  assert.equal(db.prepare("SELECT 1 FROM requests").get(), undefined);
});

test("configuration check authenticates against a paused Worker without a job", async (t) => {
  const { user, db } = mock(t);
  db.exec("UPDATE budget SET enabled=0");
  const env = {
    RUNNER_ORIGIN: "https://gorilla-customizer.1dustindavis.workers.dev",
    RUNNER_TOKEN: "a".repeat(64),
    CF_ACCESS_CLIENT_ID: "client",
    CF_ACCESS_CLIENT_SECRET: "secret",
    APPROVAL_KEY: "b".repeat(64),
    AZURE_CLIENT_ID: "client",
    AZURE_TENANT_ID: "tenant",
    AZURE_SUBSCRIPTION_ID: "subscription",
    ARTIFACT_SIGNING_ACCOUNT: "account",
    ARTIFACT_SIGNING_PROFILE: "profile",
    ARTIFACT_SIGNING_ENDPOINT: "https://wus3.codesigning.azure.net/",
  };
  checkSettings(env);
  for (const key of Object.keys(env))
    assert.throws(() => checkSettings({ ...env, [key]: "" }), new RegExp(key));
  assert.throws(
    () => checkSettings({ ...env, APPROVAL_KEY: "bad" }),
    /APPROVAL_KEY/,
  );

  user.PUBLIC_ORIGIN = env.RUNNER_ORIGIN;
  user.RUNNER_TOKEN = env.RUNNER_TOKEN;
  const calls = [];
  const probe = async (url, options) => {
    const req = new Request(url, options);
    calls.push(req);
    if (
      req.headers.get("CF-Access-Client-Id") !== "client" ||
      req.headers.get("CF-Access-Client-Secret") !== "secret"
    )
      return new Response("Forbidden", { status: 403 });
    return worker.fetch(req, user, {});
  };
  await checkRunner(env, probe);
  assert.equal(calls.length, 3);
  for (const req of calls) {
    assert.equal(req.redirect, "manual");
    assert.equal(req.method, "POST");
    assert.match(new URL(req.url).pathname, /^\/runner\/[a-f0-9-]{36}\/check$/);
  }
  assert.equal(calls[0].headers.has("CF-Access-Client-Secret"), false);
  assert.equal(calls[1].headers.has("Authorization"), false);
  await assert.rejects(
    checkRunner({ ...env, RUNNER_TOKEN: "wrong" }, probe),
    /RUNNER_TOKEN/,
  );
  await assert.rejects(
    checkRunner({ ...env, CF_ACCESS_CLIENT_SECRET: "bad" }, probe),
    /service token/,
  );
  // Keep authenticated responses valid so a false pass cannot hide behind
  // an unrelated failure in a later probe.
  const withAnonymous = (response) => (url, opts) =>
    opts.headers["CF-Access-Client-Id"] ? probe(url, opts) : response;
  const login = Response.redirect(
    "https://team.cloudflareaccess.com/login",
    302,
  );
  await checkRunner(env, withAnonymous(login));
  for (const response of [
    Response.redirect("https://example.org/login", 302),
    Response.redirect("https://team.cloudflareaccess.com.example.org/", 302),
    Response.redirect("http://team.cloudflareaccess.com/login", 302),
    new Response(null, { status: 302 }),
    new Response(null, { status: 302, headers: { Location: "https://[" } }),
    new Response("Request refused", { status: 403 }),
    new Response(" Request refused\n", { status: 403 }),
  ]) {
    const before = calls.length;
    await assert.rejects(
      checkRunner(env, withAnonymous(response)),
      /Access policy/,
    );
    assert.equal(calls.length, before, "credentials must not be sent");
  }
  await assert.rejects(
    checkRunner(env, async (url, opts) =>
      opts.headers.Authorization
        ? new Response("Proxy error", { status: 404 })
        : probe(url, opts),
    ),
    /RUNNER_TOKEN/,
  );
  const count = calls.length;
  await assert.rejects(
    checkRunner({ ...env, RUNNER_ORIGIN: "https://invalid.test" }, probe),
    /RUNNER_ORIGIN/,
  );
  assert.equal(calls.length, count);
});

test("only published, newer Gorilla previews with a matching hashed MSIX are offered", () => {
  const stable = release("2.31.9");
  const preview = release("2.31.18", true);
  assert.deepEqual(
    selectReleases(stable, [preview]).map((r) => r.version),
    ["2.31.9", "2.31.18"],
  );
  for (const bad of [
    release("2.31.8", true),
    { ...preview, draft: true },
    { ...preview, assets: [] },
    { ...preview, tag_name: "v2.31.19" },
    release("2.31.65536", true),
    release("2.31.19/evil", true),
  ]) {
    assert.equal(selectReleases(stable, [bad]).length, 1);
  }
  stable.assets[0].digest = null;
  assert.throws(() => selectReleases(stable, [preview]));
});

test("the 30-request cap is distinct from temporary limits", async (t) => {
  const { call, db, files } = mock(t);
  const { id } = await (await call("submit", input)).json();
  const pending = await call("submit", input);
  assert.equal(pending.status, 429);
  assert.notEqual(await pending.text(), "request-cap");
  const { owner } = db.prepare("SELECT owner FROM requests").get();
  const add = db.prepare(
    "INSERT INTO requests(id,owner,fingerprint,saved,state,created) VALUES(?,?,?,1,'done',1)",
  );
  for (let i = 0; i < 30; i++) add.run(String(i), owner, String(i));
  await call(id + "/delete", {});
  const full = await call("submit", input);
  assert.equal(full.status, 429);
  assert.equal(await full.text(), "request-cap");
  assert.equal(files.size, 0);
  // An unsaved download expires before the scheduled cleanup removes its row.
  db.exec("UPDATE requests SET saved=0, expires=unixepoch()-1 WHERE id='0'");
  const list = async () => (await (await call("list")).json()).rows;
  assert.equal((await list()).length, 29);
  const replacement = await call("submit", input);
  assert.equal(replacement.status, 200);
  assert.equal((await list()).length, 30);
  const { id: next } = await replacement.json();
  await call(next + "/delete", {});
  assert.equal((await call("submit", input)).status, 200);
});

test("stable and prerelease keep independent downloads, ownership and deadlines", async (t) => {
  const { call, admin, jobs, user, db, files } = mock(t);
  const list = async () => (await (await call("list")).json()).rows;
  assert.deepEqual((await (await call("list")).json()).versions, [
    "2.31.0",
    "2.31.18",
  ]);
  assert.equal(
    (await call("submit", { ...input, version: "2.31.17" })).status,
    409,
  );
  const { id } = await (await call("submit", input)).json();
  const { fingerprint } = await (await call(id + "/preview")).json();
  await call(id + "/approve", {}, admin.ADMIN_EMAIL, {
    "X-Reviewed": fingerprint,
  });
  const runner = (action, body = "x") =>
    call("runner/" + jobs.at(-1).inputs.request_id + "/" + action, body, null, {
      Authorization: "Bearer " + user.RUNNER_TOKEN,
    });
  const build = async (version) =>
    (await call(id + "/build", { version })).json();
  const preview = () => build("2.31.18");
  const resetLimit = () => db.exec("DELETE FROM usage WHERE kind='build'");
  const stable = id + "/download?version=2.31.0.1";
  assert.equal((await (await runner("claim")).json()).version, "2.31.0");
  const start = Math.floor(Date.now() / 1000);
  await runner("upload", "stable");
  const deadline = (await list())[0].download_until;
  assert.ok(
    deadline >= start + 15 * 86400 &&
      deadline <= Math.floor(Date.now() / 1000) + 15 * 86400,
  );
  assert.equal((await call(id + "/build", { version: "bogus" })).status, 409);
  db.exec("UPDATE budget SET enabled=0");
  assert.equal((await preview()).limited, true);
  assert.equal((await list()).length, 1);
  assert.equal(files.size, 2);
  db.exec("UPDATE budget SET enabled=1");
  resetLimit();
  // Hold both uploads until both requests have passed the active-build lookup.
  const gate = Promise.withResolvers();
  const put = user.FILES.put;
  let uploads = 0;
  const staged = t.mock.method(user.FILES, "put", async (...args) => {
    if (++uploads === 2) gate.resolve();
    await gate.promise;
    return put(...args);
  });
  const results = await Promise.all([preview(), preview()]);
  staged.mock.restore();
  const { id: other } = results.find((r) => !r.reused);
  assert.deepEqual(results.find((r) => r.reused), { id: other, reused: true });
  assert.equal(jobs.length, 2);
  assert.equal((await list()).length, 2);
  assert.equal(files.size, 3);
  assert.ok(other && other !== id);
  assert.equal((await preview()).reused, true);
  assert.equal((await call(stable)).status, 200);
  assert.equal((await (await runner("claim")).json()).version, "2.31.18");
  await runner("fail");
  assert.equal(await (await call(stable)).text(), "stable");
  resetLimit();
  await call(other + "/build", { version: "2.31.18" });
  const claim = await (await runner("claim")).json();
  assert.equal(claim.revision, 2);
  await runner("upload", "preview");
  const current = other + "/download?version=2.31.18.2";
  const rows = await list();
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.id === id).download_until, deadline);
  const extra = rows.find((r) => r.id === other);
  assert.equal(extra.saved, 0);
  assert.equal(extra.previewId, id);
  assert.deepEqual(extra.activeVersions.sort(), ["2.31.0", "2.31.18"]);
  assert.ok(!files.has("brands/" + other));
  assert.equal((await preview()).reused, true);
  assert.equal(jobs.length, 3);
  assert.equal((await call(current, undefined, 43)).status, 404);
  const reads = t.mock.method(user.FILES, "get");
  for (const stale of [
    other + "/download",
    other + "/download?version=2.31.18.1",
    id + "/download?version=2.31.18.2",
  ]) {
    assert.equal((await call(stale)).status, 410);
  }
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(await (await call(stable)).text(), "stable");
  const download = await call(current);
  assert.match(
    download.headers.get("content-disposition"),
    /gorilla-2\.31\.18\.2\.msix/,
  );
  assert.equal(await download.text(), "preview");
  db.prepare("UPDATE requests SET download_until=1 WHERE id=?").run(id);
  await sweep(user);
  assert.equal((await call(stable)).status, 410);
  assert.equal(await (await call(current)).text(), "preview");
  await call("revoke/" + fingerprint, {}, admin.ADMIN_EMAIL);
  assert.equal((await call(current)).status, 404);
  assert.equal(files.size, 0);
});

test("a superseded prerelease never silently switches channels on approval", async (t) => {
  const { call, admin, jobs, recent } = mock(t);
  const { id } = await (
    await call("submit", { ...input, version: "2.31.18" })
  ).json();
  recent.length = 0;
  const { fingerprint } = await (await call(id + "/preview")).json();
  const result = await call(id + "/approve", {}, admin.ADMIN_EMAIL, {
    "X-Reviewed": fingerprint,
  });
  assert.equal((await result.json()).needsVersion, true);
  assert.equal(jobs.length, 0);
  assert.equal((await (await call("list")).json()).rows[0].state, "ready");
});

test("stable discovery survives a failed or malformed prerelease lookup", async (t) => {
  let recent;
  t.mock.method(globalThis, "fetch", async (url) =>
    url.endsWith("/latest") ? Response.json(release("2.31.0")) : recent(),
  );
  for (const failure of [
    () => new Response(null, { status: 503 }),
    () => Promise.reject(Error("timeout")),
    () => new Response("invalid JSON"),
    () => Response.json({}),
    () => Response.json([null]),
    () => Response.json([{ ...release("2.31.18", true), assets: null }]),
  ]) {
    recent = failure;
    assert.deepEqual(await discover(), [
      { version: "2.31.0", sha256: "a".repeat(64) },
    ]);
  }
});

test("prerelease metadata cannot substitute for a failed stable lookup", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) =>
    url.endsWith("/latest")
      ? new Response(null, { status: 503 })
      : Response.json([release("2.31.18", true)]),
  );
  await assert.rejects(discover(), /lookup failed/);
});

function alerts(t, send = () => Response.json({ status: 1 })) {
  const messages = [];
  const site = mock(t, (options) => {
    messages.push(options);
    return send();
  });
  site.user.PUSHOVER_APP_TOKEN = "test-app";
  site.user.PUSHOVER_USER_KEY = "test-user";
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  return { ...site, messages, advance: (seconds) => (time += seconds * 1000) };
}

test("Pushover only gets a generic review link after a new pending submission", async (t) => {
  const { call, drain, messages, advance, admin, tick } = alerts(t);
  assert.equal((await call("submit", { ...input, token: "invalid" })).status, 403);
  await drain();
  assert.equal(messages.length, 0);
  const { id } = await (await call("submit", input)).json();
  await drain();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].method, "POST");
  assert.equal(messages[0].redirect, "manual");
  assert.deepEqual(Object.fromEntries(messages[0].body), {
    token: "test-app",
    user: "test-user",
    title: "Gorilla Customizer",
    message: "Branding is waiting for your review.",
    url: "https://gorilla-customizer-admin.demo.workers.dev/",
    url_title: "Review requests",
  });
  advance(700);
  const edited = { ...input, name: "New Name" };
  const update = await (await call("submit", { ...edited, replace: id })).json();
  assert.ok(update.replaced);
  await tick();
  const row = await (await call(update.id + "/preview")).json();
  const approve = await call(update.id + "/approve", {}, admin.ADMIN_EMAIL, {
    "X-Reviewed": row.fingerprint,
  });
  assert.equal(approve.status, 200);
  assert.equal((await call("submit", { ...edited, version: "2.31.18" })).status, 200);
  advance(86401);
  await tick();
  assert.equal(messages.length, 1);
});

test("bursts share a cooldown, and reminders stop once reviews expire", async (t) => {
  const { call, messages, advance, tick, drain } = alerts(t);
  await call("submit", input);
  advance(10);
  await call("submit", input, 43);
  await drain();
  assert.equal(messages.length, 1);
  advance(600);
  await Promise.all([tick(), tick()]);
  assert.equal(messages.length, 2);
  advance(86399);
  await tick();
  assert.equal(messages.length, 2);
  advance(1);
  await tick();
  assert.equal(messages.length, 3);
  advance(7 * 86400);
  await tick();
  assert.equal(messages.length, 3);
});

test("submission succeeds before provider response and cron retries transient errors", async (t) => {
  const pending = Promise.withResolvers();
  const { call, messages, advance, tick, drain } = alerts(t, () =>
    messages.length === 1 ? pending.promise : Response.json({ status: 1 }),
  );
  assert.equal((await call("submit", input)).status, 200);
  pending.resolve(new Response(null, { status: 503 }));
  await drain();
  await tick();
  assert.equal(messages.length, 1);
  advance(600);
  await tick();
  advance(600);
  await tick();
  assert.equal(messages.length, 2);
});

test("missing Pushover settings disable delivery and invalid credentials back off", async (t) => {
  const { call, user, messages, advance, tick } = alerts(t, () =>
    Response.json({ status: 0 }, { status: 400 }),
  );
  delete user.PUSHOVER_APP_TOKEN;
  assert.equal((await call("submit", input)).status, 200);
  await tick();
  assert.equal(messages.length, 0);
  user.PUSHOVER_APP_TOKEN = "new-token";
  await tick();
  advance(3600);
  await tick();
  assert.equal(messages.length, 1);
});
