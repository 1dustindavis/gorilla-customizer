import page from "./index.html";
import release from "../release.json";

const hour = 3600,
  day = 24 * hour;
const now = () => Math.floor(Date.now() / 1000);
const uuid = () => crypto.randomUUID();
const encoder = new TextEncoder();
const hex = (bytes) =>
  Array.from(new Uint8Array(bytes), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
const sha = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));
const namePattern = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{1,48}[A-Za-z0-9)]$/;
const json = (value) => Response.json(value);
function requireThat(ok, status = 400) {
  if (!ok) throw new Response("Request refused", { status });
}
function sql(env, text, ...params) {
  const stmt = env.DB.prepare(text);
  return params.length ? stmt.bind(...params) : stmt;
}
async function mac(secret, value) {
  requireThat(secret?.length >= 32, 503);
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}
export async function fingerprint(owner, { name, pixels }) {
  requireThat(
    typeof name === "string" &&
      namePattern.test(name) &&
      typeof pixels === "string" &&
      pixels.length === 480000,
  );
  const prefix = encoder.encode("v1:" + owner + ":" + name + ":");
  const data = new Uint8Array(prefix.length + 360000);
  data.set(prefix);
  const raw = atob(pixels);
  requireThat(raw.length === 360000);
  for (let i = 0; i < raw.length; i++)
    data[prefix.length + i] = raw.charCodeAt(i);
  return sha(data);
}
async function brand(env, row) {
  const obj = await env.FILES.get("brands/" + row.id);
  requireThat(obj, 410);
  const value = await obj.json();
  requireThat((await fingerprint(row.owner, value)) === row.fingerprint, 409);
  return { name: value.name, pixels: value.pixels };
}
async function dispatch(env, row) {
  const job = uuid(),
    time = now();
  const allowed = await sql(
    env,
    `INSERT INTO quota VALUES (?,?,1,?)
    ON CONFLICT(owner) DO UPDATE SET day=excluded.day,started=excluded.started,
    builds=CASE WHEN day=excluded.day THEN builds+1 ELSE 1 END
    WHERE started<=excluded.started-60 AND (day<>excluded.day OR builds<10)
    RETURNING builds`,
    row.owner,
    Math.floor(time / day),
    time,
  ).first();
  requireThat(allowed, 429);
  // Gaps are fine. A previously allocated full package name must never be reused.
  const rev = await sql(
    env,
    `INSERT INTO revisions VALUES (?,1)
    ON CONFLICT(version) DO UPDATE SET last=last+1 WHERE last<65535 RETURNING last`,
    release.version,
  ).first();
  requireThat(rev, 503);
  const result = await sql(
    env,
    `UPDATE requests SET job=?,revision=?,version=?,state='queued',started=?,email=NULL,
    expires=CASE WHEN saved=1 THEN NULL ELSE ? END,download_until=NULL
    WHERE id=? AND state=? AND (expires IS NULL OR expires>?)
    AND EXISTS(SELECT 1 FROM approvals WHERE fingerprint=requests.fingerprint AND owner=requests.owner)`,
    job,
    rev.last,
    release.version,
    time,
    time + day,
    row.id,
    row.state,
    time,
  ).run();
  requireThat(result.meta.changes, 429);
  try {
    const response = await fetch(
      "https://api.github.com/repos/" +
        env.REPOSITORY +
        "/actions/workflows/build.yml/dispatches",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + env.DISPATCH_TOKEN,
          "User-Agent": "gorilla-customizer",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main", inputs: { request_id: job } }),
      },
    );
    if (!response.ok) throw new Error();
  } catch {
    await sql(
      env,
      "UPDATE requests SET state='failed' WHERE job=? AND state='queued'",
      job,
    ).run();
    throw new Response("Could not start build", { status: 503 });
  }
}
async function remove(env, row) {
  await sql(
    env,
    "UPDATE requests SET state='deleted',email=NULL,expires=0,download_until=NULL WHERE id=?",
    row.id,
  ).run();
  await env.FILES.delete([
    "brands/" + row.id,
    "packages/" + (row.job || row.id),
  ]);
  await sql(env, "DELETE FROM requests WHERE id=?", row.id).run();
}
async function runner(req, env, path) {
  const route = path.match(
    /^\/runner\/([a-f0-9-]{36})\/(claim|check|upload|fail)$/,
  );
  requireThat(
    route &&
      req.method === "POST" &&
      env.RUNNER_TOKEN?.length >= 32 &&
      req.headers.get("Authorization") === "Bearer " + env.RUNNER_TOKEN,
    403,
  );
  const [, job, action] = route;
  const row = await sql(
    env,
    `SELECT r.*,a.proof FROM requests r JOIN approvals a
    ON a.fingerprint=r.fingerprint AND a.owner=r.owner WHERE job=? AND started>? AND version=?`,
    job,
    now() - hour,
    release.version,
  ).first();
  requireThat(row, 404);
  if (action === "claim") {
    const data = await brand(env, row);
    const changed = await sql(
      env,
      "UPDATE requests SET state='building' WHERE job=? AND state='queued'",
      job,
    ).run();
    requireThat(changed.meta.changes, 409);
    return json({
      ...data,
      proof: row.proof,
      owner: row.owner,
      version: row.version,
      revision: row.revision,
    });
  }
  requireThat(row.state === "building", 409);
  if (action === "check") return json(true);
  if (action === "fail") {
    await sql(
      env,
      "UPDATE requests SET state='failed' WHERE job=? AND state='building'",
      job,
    ).run();
    return json(true);
  }
  requireThat(Number(req.headers.get("Content-Length")) > 0 && req.body);
  const put = await env.FILES.put("packages/" + job, req.body, {
    onlyIf: { etagDoesNotMatch: "*" },
  });
  requireThat(put, 409);
  const until = now() + day;
  const result = await sql(
    env,
    `UPDATE requests SET state='done',download_until=?,expires=CASE WHEN saved=1 THEN NULL ELSE ? END
    WHERE job=? AND state='building' AND EXISTS(SELECT 1 FROM approvals WHERE fingerprint=requests.fingerprint)`,
    until,
    until,
    job,
  ).run();
  if (!result.meta.changes) {
    await env.FILES.delete("packages/" + job);
    requireThat(false, 409);
  }
  if (!row.saved) await env.FILES.delete("brands/" + row.id);
  return json(true);
}
async function submit(req, env, owner, email) {
  const size = Number(req.headers.get("Content-Length"));
  requireThat(size > 0 && size < 482000, 413);
  const { name, pixels, save } = await req.json();
  const fp = await fingerprint(owner, { name, pixels });
  const approved = await sql(
    env,
    "SELECT 1 FROM approvals WHERE fingerprint=? AND owner=?",
    fp,
    owner,
  ).first();
  const id = uuid(),
    time = now();
  const state = approved ? "ready" : "pending";
  const inserted = await sql(
    env,
    `INSERT INTO requests(id,owner,fingerprint,email,saved,state,created,expires)
    SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM requests WHERE owner=? AND created>?)<10
    AND (SELECT count(*) FROM requests WHERE owner=?)<30`,
    id,
    owner,
    fp,
    approved ? null : email,
    save === true ? 1 : 0,
    state,
    time,
    time + 7 * day,
    owner,
    time - day,
    owner,
  ).run();
  requireThat(inserted.meta.changes, 429);
  try {
    await env.FILES.put("brands/" + id, JSON.stringify({ name, pixels }));
  } catch {
    await sql(env, "DELETE FROM requests WHERE id=?", id).run();
    throw new Error();
  }
  if (approved) {
    try {
      await dispatch(env, { id, state, owner });
    } catch (err) {
      if (err.status !== 429) throw err;
    }
  }
  return json({ id });
}
async function route(req, env, ctx) {
  const { pathname: path, origin } = new URL(req.url);
  const admin = env.ROLE === "admin";
  if (path.startsWith("/runner/")) {
    requireThat(!admin, 403);
    return runner(req, env, path);
  }
  const identity = await ctx.access?.getIdentity();
  const email = identity?.email?.toLowerCase();
  requireThat(
    email &&
      (admin ? email === env.ADMIN_EMAIL?.toLowerCase() : env.ROLE === "user"),
    403,
  );
  const owner = await mac(env.OWNER_KEY, email);
  const post = req.method === "POST";
  requireThat(
    req.method === "GET" ||
      (post &&
        req.headers.get("Origin") === origin &&
        req.headers.get("X-Customizer") === "1"),
    403,
  );
  if (path === "/" && !post)
    return new Response(page, {
      headers: { "Content-Type": "text/html;charset=utf-8" },
    });
  if (path === "/list" && !post) {
    const rows = admin
      ? await sql(
          env,
          "SELECT id,email,created,saved,state FROM requests WHERE state='pending' AND expires>? ORDER BY created LIMIT 50",
          now(),
        ).all()
      : await sql(
          env,
          `SELECT id,created,saved,state,version,revision,download_until FROM requests
        WHERE owner=? AND (expires IS NULL OR expires>?) ORDER BY created DESC`,
          owner,
          now(),
        ).all();
    const grants = admin
      ? await sql(
          env,
          "SELECT fingerprint,approved FROM approvals ORDER BY approved DESC",
        ).all()
      : null;
    return json({
      admin,
      version: release.version,
      rows: rows.results,
      grants: grants?.results,
    });
  }
  if (!admin && post && path === "/submit")
    return submit(req, env, owner, email);
  if (admin && post && /^\/revoke\/[a-f0-9]{64}$/.test(path)) {
    const fp = path.slice(8);
    await sql(env, "DELETE FROM approvals WHERE fingerprint=?", fp).run();
    const rows = await sql(
      env,
      "SELECT * FROM requests WHERE fingerprint=?",
      fp,
    ).all();
    for (const r of rows.results) await remove(env, r);
    return json(true);
  }
  const parts = path.match(
    /^\/([a-f0-9-]{36})\/(preview|approve|reject|delete|build|download)$/,
  );
  requireThat(parts, 404);
  const [, id, action] = parts;
  const row = await sql(
    env,
    "SELECT * FROM requests WHERE id=? AND (expires IS NULL OR expires>?)",
    id,
    now(),
  ).first();
  requireThat(
    row && (admin ? row.state === "pending" : row.owner === owner),
    404,
  );
  if (!post && action === "preview")
    return json({ ...(await brand(env, row)), fingerprint: row.fingerprint });
  if (!admin && !post && action === "download" && row.download_until > now()) {
    const obj = await env.FILES.get("packages/" + row.job);
    requireThat(obj, 410);
    return new Response(obj.body, {
      headers: {
        "Content-Type": "application/msix",
        "Content-Disposition": 'attachment; filename="gorilla.msix"',
      },
    });
  }
  requireThat(post, 405);
  if (action === (admin ? "reject" : "delete")) await remove(env, row);
  else if (admin && action === "approve") {
    requireThat(req.headers.get("X-Reviewed") === row.fingerprint, 409);
    await brand(env, row);
    const proof = await mac(env.APPROVAL_KEY, row.fingerprint);
    await sql(
      env,
      `INSERT OR IGNORE INTO approvals SELECT fingerprint,owner,?,? FROM requests
      WHERE id=? AND fingerprint=? AND state='pending' AND expires>?`,
      proof,
      now(),
      id,
      row.fingerprint,
      now(),
    ).run();
    const changed = await sql(
      env,
      "UPDATE requests SET state='ready',email=NULL WHERE id=? AND state='pending'",
      id,
    ).run();
    requireThat(changed.meta.changes, 409);
    await dispatch(env, { ...row, state: "ready" });
  } else if (
    !admin &&
    action === "build" &&
    (["failed", "ready"].includes(row.state) ||
      (row.saved && row.state === "done"))
  ) {
    await brand(env, row);
    await dispatch(env, row);
    if (row.download_until) await env.FILES.delete("packages/" + row.job);
  } else requireThat(false, 403);
  return json(true);
}
export async function sweep(env) {
  const time = now();
  await sql(env, "DELETE FROM quota WHERE started<?", time - day).run();
  await sql(
    env,
    "UPDATE requests SET state='failed' WHERE state IN ('queued','building') AND started<=?",
    time - hour,
  ).run();
  const rows = await sql(
    env,
    "SELECT * FROM requests WHERE expires<=? OR download_until<=? LIMIT 15",
    time,
    time,
  ).all();
  for (const row of rows.results) {
    if (row.expires && row.expires <= time) await remove(env, row);
    else {
      await env.FILES.delete("packages/" + row.job);
      await sql(
        env,
        "UPDATE requests SET download_until=NULL WHERE job=?",
        row.job,
      ).run();
    }
  }
}
export default {
  async fetch(req, env, ctx) {
    let response;
    try {
      response = await route(req, env, ctx);
    } catch (err) {
      response =
        err instanceof Response
          ? err
          : new Response("Request failed", { status: 500 });
    }
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Referrer-Policy", "no-referrer");
    response.headers.set(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    return response;
  },
  scheduled(_, env, ctx) {
    ctx.waitUntil(sweep(env));
  },
};
