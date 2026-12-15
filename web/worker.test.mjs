import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const { default: worker, sweep } = await import("./worker.js");

export function mock() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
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
  const user = { ...shared, ROLE: "user", RUNNER_TOKEN: "t".repeat(32) };
  function call(path, body, email = "user@example.test", options = {}) {
    const headers = { "X-Customizer": "1", Origin: "https://test", ...options };
    const data = typeof body === "string" ? body : JSON.stringify(body);
    if (data) headers["Content-Length"] = Buffer.byteLength(data);
    return worker.fetch(
      new Request("https://test/" + path, {
        headers,
        method: data ? "POST" : "GET",
        body: data,
      }),
      email === admin.ADMIN_EMAIL ? admin : user,
      email ? { access: { getIdentity: () => ({ email }) } } : {},
    );
  }
  return { call, files, db, user, admin };
}
const input = {
  name: "Example Center",
  pixels: Buffer.alloc(360000, 255).toString("base64"),
  save: true,
};
test("private approval, one-time claim, authenticated download, expiry, rebuild and revocation", async (t) => {
  const { call, files, db, user, admin } = mock();
  const jobs = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    jobs.push(JSON.parse(options.body));
    return new Response(null, { status: 204 });
  });
  const review = (p, b, h) => call(p, b, admin.ADMIN_EMAIL, h);
  const runner = (action, body = "") =>
    call(
      "runner/" + jobs.at(-1).inputs.request_id + "/" + action,
      body || "x",
      null,
      { Authorization: "Bearer " + user.RUNNER_TOKEN },
    );
  const other = "other@example.test";
  assert.equal((await call("list", null, null)).status, 403);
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
  assert.equal(claim.email, undefined);
  assert.equal(
    claim.proof,
    "10465c6d8c19cfe59136b235fbbfee6d5303e967a2cd0263acacd2abbda64104",
  );
  assert.equal(claim.revision, 1);
  assert.equal(claim.pixels, input.pixels);
  assert.equal((await runner("claim")).status, 409);
  assert.equal((await runner("check")).status, 200);
  assert.equal((await runner("upload", "package")).status, 200);
  assert.equal((await call(id + "/download", undefined, other)).status, 404);
  assert.equal(await (await call(id + "/download")).text(), "package");
  assert.equal((await call(id + "/build", {})).status, 429);
  db.exec("UPDATE requests SET download_until=1,started=1; DELETE FROM quota");
  await sweep(user);
  assert.equal(files.size, 1);
  assert.equal((await call(id + "/build", {})).status, 200);
  assert.equal((await (await runner("claim")).json()).revision, 2);
  await runner("fail");
  db.exec("DELETE FROM quota");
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
test("cannot substitute branding after review", async () => {
  const { call, admin, files } = mock();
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
