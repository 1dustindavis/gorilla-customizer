import { notifyReviews } from "./notifications.mjs";
import { identity, oauth, checkChallenge } from "./auth.js";
import page from "./index.html";
import { discover } from "./releases.mjs";

// Cache only public versions. Never share request-scoped promises across Worker requests.
const catalogs = new WeakMap();
async function versions(env) {
  const cached = catalogs.get(env);
  if (cached?.until > now()) return cached.values;
  try {
    const values = (await discover(env.DISPATCH_TOKEN)).map((r) => r.version);
    catalogs.set(env, { values, until: now() + 300 });
    return values;
  } catch {
    // Keep existing downloads and approvals accessible during a GitHub outage.
    return [];
  }
}

async function choose(env, requested) {
  const available = await versions(env);
  requireThat(available.length, 503);
  const version = requested === undefined ? available[0] : requested;
  requireThat(available.includes(version), 409);
  return version;
}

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
  requireThat(/^[A-Za-z0-9+\/]+$/.test(pixels));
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
async function dispatch(env, row, version) {
  const job = uuid(),
    time = now();
  const today = time - (time % day);
  const date = new Date(time * 1000);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
  // D1 serializes this write. The trigger records usage and assigns a revision
  // only when the same statement admits the job.
  const result = await sql(
    env,
    `UPDATE requests SET job=?,version=?,state='queued',started=?,login=NULL,
    expires=CASE WHEN saved=1 THEN NULL ELSE ? END,download_until=NULL
    WHERE id=? AND state=? AND (expires IS NULL OR expires>?)
    AND (download_until IS NULL OR download_until<=?)
    AND EXISTS(SELECT 1 FROM approvals WHERE fingerprint=requests.fingerprint AND owner=requests.owner)
    AND NOT EXISTS(SELECT 1 FROM requests r WHERE r.fingerprint=requests.fingerprint AND r.version=?
      AND (r.state IN ('queued','building') OR r.download_until>?))
    AND EXISTS(SELECT 1 FROM budget WHERE enabled=1
      AND (SELECT count(*) FROM usage WHERE kind='build' AND at>=?) < daily
      AND (SELECT count(*) FROM usage WHERE kind='build' AND at>=?) < monthly)
    AND (SELECT count(*) FROM usage WHERE kind='build' AND owner=? AND at>=?)<10
    AND (SELECT count(*) FROM usage WHERE kind='build' AND owner=? AND at>=?)<100
    AND NOT EXISTS(SELECT 1 FROM usage WHERE kind='build' AND owner=? AND at>?)`,
    job,
    version,
    time,
    time + day,
    row.id,
    row.state,
    time,
    time,
    version,
    time,
    today,
    month,
    row.owner,
    today,
    row.owner,
    month,
    row.owner,
    time - 60,
  ).run();
  if (!result.meta.changes) return false;
  try {
    const response = await fetch(
      "https://api.github.com/repos/" +
        env.REPOSITORY +
        "/actions/workflows/build.yml/dispatches",
      {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: "Bearer " + env.DISPATCH_TOKEN,
          "User-Agent": "gorilla-customizer",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main", inputs: { request_id: job } }),
      },
    );
    if (!response.ok) throw new Error();
    return true;
  } catch {
    await sql(
      env,
      "UPDATE requests SET state='failed' WHERE job=? AND state='queued'",
      job,
    ).run();
    throw new Response("Could not start build", { status: 503 });
  }
}
// Never couple the lifetime of an authorization to an R2 operation. Failures
// stay queued and move behind the other keys, so one file cannot block cleanup.
async function cleanFiles(env) {
  const due = now();
  const { results } = await sql(
    env,
    "SELECT object_key FROM cleanup WHERE due<=? ORDER BY due,rowid LIMIT 15",
    due,
  ).all();
  for (const { object_key: key } of results) {
    try {
      await env.FILES.delete(key);
      await sql(env, "DELETE FROM cleanup WHERE object_key=?", key).run();
    } catch {
      await sql(
        env,
        "UPDATE cleanup SET due=? WHERE object_key=?",
        due + 600,
        key,
      ).run();
    }
  }
}

// Reserve an orphan cleanup before uploading. Publication removes it in the
// same D1 statement that makes the request visible. A lost response is safe.
async function stageBrand(env, id, name, pixels) {
  const key = "brands/" + id;
  await sql(env, "INSERT INTO cleanup VALUES(?,?)", key, now() + hour).run();
  await env.FILES.put(key, JSON.stringify({ name, pixels }));
}
async function discardStage(env, id) {
  await sql(
    env,
    "UPDATE cleanup SET due=unixepoch() WHERE object_key=?",
    "brands/" + id,
  ).run();
  await cleanFiles(env);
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
    ON a.fingerprint=r.fingerprint AND a.owner=r.owner WHERE job=? AND started>?`,
    job,
    now() - hour,
  ).first();
  requireThat(row, 404);
  if (action === "claim" || action === "check")
    requireThat(
      await sql(env, "SELECT 1 FROM budget WHERE enabled=1").first(),
      503,
    );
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
  const until = now() + 15 * day;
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
  if (!row.saved) await cleanFiles(env);
  return json(true);
}
// Use a fresh ID so a reviewer with an old tab cannot act on the new artwork.
// Updating the pending row preserves its review slot, queue position and expiry.
async function replacePending(
  env,
  owner,
  previous,
  fp,
  name,
  pixels,
  save,
  version,
) {
  const pending = await sql(
    env,
    "SELECT 1 FROM requests WHERE id=? AND owner=? AND state='pending' AND expires>?",
    previous,
    owner,
    now(),
  ).first();
  requireThat(pending, 409);
  const id = uuid();
  await stageBrand(env, id, name, pixels);
  const changed = await sql(
    env,
    `UPDATE requests SET id=?,fingerprint=?,saved=?,version=?
     WHERE id=? AND owner=? AND state='pending' AND expires>?
     AND NOT EXISTS(SELECT 1 FROM approvals WHERE fingerprint IN (requests.fingerprint,?))
     AND EXISTS(SELECT 1 FROM cleanup WHERE object_key=? AND due>unixepoch())`,
    id,
    fp,
    save === true ? 1 : 0,
    version,
    previous,
    owner,
    now(),
    fp,
    "brands/" + id,
  ).run();
  if (!changed.meta.changes) {
    await discardStage(env, id);
    throw new Response("Request changed", { status: 409 });
  }
  await cleanFiles(env);
  return json({ id, replaced: true });
}
async function submit(req, env, owner, login, ctx) {
  requireThat(
    req.headers.get("Content-Type")?.split(";")[0] === "application/json",
    415,
  );
  const size = Number(req.headers.get("Content-Length"));
  requireThat(size > 0 && size < 483000, 413);
  const {
    name,
    pixels,
    save,
    token,
    replace,
    version: requested,
  } = await req.json();
  const fp = await fingerprint(owner, { name, pixels });
  const version = await choose(env, requested);
  const approved = await sql(
    env,
    "SELECT 1 FROM approvals WHERE fingerprint=? AND owner=?",
    fp,
    owner,
  ).first();
  if (replace !== undefined) {
    requireThat(typeof replace === "string" && /^[a-f0-9-]{36}$/.test(replace));
    requireThat(!approved, 422);
    await checkChallenge(env, token);
    return replacePending(env, owner, replace, fp, name, pixels, save, version);
  }
  if (!approved) await checkChallenge(env, token);
  return createRequest(env, {
    owner,
    login,
    fp,
    name,
    pixels,
    save,
    approved,
    ctx,
    version,
  });
}

async function activeBuild(env, owner, fp, version) {
  return sql(
    env,
    `SELECT id FROM requests WHERE owner=? AND fingerprint=? AND version=? AND
    (state IN ('queued','building') OR download_until>?)`,
    owner,
    fp,
    version,
    now(),
  ).first();
}

// Additional releases use normal unsaved requests. Keep the original download,
// URL, saved artwork and expiration untouched even if the new build fails.
async function createRequest(
  env,
  { owner, login, fp, name, pixels, save, approved, version, source, ctx },
) {
  const existing = await activeBuild(env, owner, fp, version);
  if (existing) return json({ id: existing.id, reused: true });
  const id = uuid(),
    time = now();
  const state = approved ? "ready" : "pending";
  // Check limits before writing R2 and again atomically at publication.
  const room = `(SELECT count(*) FROM requests
    WHERE owner=? AND (expires IS NULL OR expires>?))<30`;
  const review = `(?='ready' OR (
      NOT EXISTS(SELECT 1 FROM requests WHERE owner=? AND state='pending' AND expires>?)
      AND (SELECT count(*) FROM usage WHERE kind='review' AND owner=? AND at>?)<10))`;
  const limits = [owner, time, state, owner, time, owner, time - 7 * day];
  const check = await sql(
    env,
    `SELECT ${room} AS room, ${review} AS allowed`,
    ...limits,
  ).first();
  if (!check.room) throw new Response("request-cap", { status: 429 });
  requireThat(check.allowed, 429);
  await stageBrand(env, id, name, pixels);
  const inserted = await sql(
    env,
    `INSERT INTO requests(id,owner,fingerprint,login,saved,state,created,expires,version)
    SELECT ?,?,?,?,?,?,?,?,? WHERE ${room} AND ${review}
      AND EXISTS(SELECT 1 FROM cleanup WHERE object_key=? AND due>unixepoch())
      AND (? IS NULL OR EXISTS(SELECT 1 FROM requests WHERE id=? AND owner=? AND fingerprint=? AND saved=1))
      AND ((?='ready') = EXISTS(SELECT 1 FROM approvals WHERE fingerprint=? AND owner=?))`,
    id,
    owner,
    fp,
    approved ? null : login,
    save === true ? 1 : 0,
    state,
    time,
    time + 7 * day,
    version,
    ...limits,
    "brands/" + id,
    source ?? null,
    source ?? null,
    owner,
    fp,
    state,
    fp,
    owner,
  ).run();
  if (!inserted.meta.changes) {
    await discardStage(env, id);
    throw new Response("Request changed", { status: 409 });
  }
  if (!approved) ctx.waitUntil(notifyReviews(env));
  if (approved && !(await dispatch(env, { id, state, owner }, version))) {
    // A concurrent request may have queued this version after our first lookup.
    const winner = await activeBuild(env, owner, fp, version);
    if (source || winner) {
      // Only discard our own redundant, unqueued copy.
      await sql(
        env,
        "DELETE FROM requests WHERE id=? AND state='ready'",
        id,
      ).run();
      await cleanFiles(env);
      if (winner) return json({ id: winner.id, reused: true });
      return json({ limited: true });
    }
    return json({ id, limited: true });
  }
  return json({ id });
}
function loginPage(error) {
  const message =
    error === "age"
      ? "Your GitHub account must be at least 30 days old."
      : error
        ? "Sign-in failed. Please try again."
        : "";
  return `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Gorilla Customizer</title>
 <style>body{font:17px/1.55 system-ui;background:#f5f6f3;color:#152c28}main{max-width:32rem;margin:12vh auto;padding:2rem}a{background:#126953;padding:.8rem 1rem;display:inline-block;color:white;border-radius:8px;text-decoration:none}</style>
 <main><strong>Gorilla Customizer</strong><h1>Customize App Catalog</h1>
 <p>Choose a name and icon for Gorilla. An administrator reviews new branding before signing.</p>
 <p>Sign in with a GitHub account at least 30 days old. We use your public profile to check account age and identify your requests.</p>
 <p role="status">${message}</p><a href="/login">Sign in with GitHub</a></main></html>`;
}
async function route(req, env, ctx) {
  const { pathname: path, origin, searchParams } = new URL(req.url);
  const admin = env.ROLE === "admin";
  requireThat(
    admin || (env.ROLE === "user" && origin === env.PUBLIC_ORIGIN),
    403,
  );
  if (path.startsWith("/runner/")) {
    requireThat(!admin, 403);
    return runner(req, env, path);
  }
  const post = req.method === "POST";
  requireThat(
    req.method === "GET" ||
      (post &&
        req.headers.get("Origin") === origin &&
        req.headers.get("X-Customizer") === "1"),
    403,
  );
  let owner, login;
  if (admin) {
    const email = (await ctx.access?.getIdentity())?.email?.toLowerCase();
    requireThat(email && email === env.ADMIN_EMAIL?.toLowerCase(), 403);
  } else {
    if (
      ["/login", "/callback", "/submit"].includes(path) ||
      path.endsWith("/build")
    ) {
      const { success } = await env.BURST.limit({
        key: req.headers.get("CF-Connecting-IP") || "unknown",
      });
      requireThat(success, 429);
    }
    if (
      (!post && ["/login", "/callback"].includes(path)) ||
      (post && path === "/logout")
    )
      return oauth(req, env);
    const account = await identity(req, env);
    if (!account && path === "/" && !post)
      return new Response(
        loginPage(new URL(req.url).searchParams.get("error")),
        { headers: { "Content-Type": "text/html;charset=utf-8" } },
      );
    requireThat(account, 401);
    ({ owner, login } = account);
  }
  if (path === "/" && !post)
    return new Response(page, {
      headers: { "Content-Type": "text/html;charset=utf-8" },
    });
  if (path === "/list" && !post) {
    const rows = admin
      ? await sql(
          env,
          "SELECT id,login,created,saved,state,version FROM requests WHERE state='pending' AND expires>? ORDER BY created LIMIT 50",
          now(),
        ).all()
      : await sql(
          env,
          `SELECT id,created,saved,state,version,revision,download_until,fingerprint FROM requests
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
      sitekey: admin ? undefined : env.TURNSTILE_SITE_KEY,
      versions: await versions(env),
      rows: admin
        ? rows.results
        : rows.results.map(({ fingerprint, ...row }) => {
            const matching = rows.results.filter(
              (r) => r.fingerprint === fingerprint,
            );
            const activeVersions = matching
              .filter(
                (r) =>
                  ["queued", "building"].includes(r.state) ||
                  r.download_until > now(),
              )
              .map((r) => r.version);
            // An unsaved completed request no longer has its own source artwork.
            const previewId =
              !row.saved && row.state === "done"
                ? matching.find((r) => r.saved)?.id
                : row.id;
            return { ...row, activeVersions, previewId };
          }),
      grants: grants?.results,
    });
  }
  if (!admin && post && path === "/submit")
    return submit(req, env, owner, login, ctx);
  if (admin && post && /^\/revoke\/[a-f0-9]{64}$/.test(path)) {
    const fp = path.slice(8);
    await sql(env, "DELETE FROM approvals WHERE fingerprint=?", fp).run();
    await cleanFiles(env);
    return json(true);
  }
  const parts = path.match(
    /^\/([a-f0-9-]{36})\/(preview|approve|reject|delete|build|download)$/,
  );
  requireThat(parts, 404);
  const [, id, action] = parts;
  const row = await sql(
    env,
    `SELECT * FROM requests WHERE id=? AND (expires IS NULL OR expires>?)
      AND (state='pending' OR EXISTS(SELECT 1 FROM approvals WHERE fingerprint=requests.fingerprint AND owner=requests.owner))`,
    id,
    now(),
  ).first();
  requireThat(
    row && (admin ? row.state === "pending" : row.owner === owner),
    404,
  );
  if (!post && action === "preview") {
    requireThat(row.saved || row.state !== "done", 404);
    return json({ ...(await brand(env, row)), fingerprint: row.fingerprint });
  }
  if (!admin && !post && action === "download") {
    const build = row.version + "." + row.revision;
    const requested = searchParams.getAll("version");
    if (
      row.download_until <= now() ||
      requested.length !== 1 ||
      requested[0] !== build
    )
      throw new Response(
        "Download expired or replaced. Refresh your requests for the current version.",
        { status: 410 },
      );
    const obj = await env.FILES.get("packages/" + row.job);
    requireThat(obj, 410);
    return new Response(obj.body, {
      headers: {
        "Content-Type": "application/msix",
        "Content-Disposition": `attachment; filename="gorilla-${build}.msix"`,
      },
    });
  }
  requireThat(post, 405);
  if (action === (admin ? "reject" : "delete")) {
    const result = await sql(
      env,
      "DELETE FROM requests WHERE id=? AND (owner=? OR (?=1 AND state='pending'))",
      id,
      owner ?? null,
      admin ? 1 : 0,
    ).run();
    requireThat(result.meta.changes, 409);
    await cleanFiles(env);
  } else if (admin && action === "approve") {
    requireThat(req.headers.get("X-Reviewed") === row.fingerprint, 409);
    await brand(env, row);
    const proof = await mac(env.APPROVAL_KEY, row.fingerprint);
    const changed = await sql(
      env,
      `INSERT INTO approvals SELECT fingerprint,owner,?,? FROM requests
      WHERE id=? AND fingerprint=? AND state='pending' AND expires>?`,
      proof,
      now(),
      id,
      row.fingerprint,
      now(),
    ).run();
    requireThat(changed.meta.changes, 409);
    const available = await versions(env);
    // Older pending rows predate version selection and requested stable.
    const version = row.version ?? available[0];
    if (!available.includes(version)) return json({ needsVersion: true });
    if (!(await dispatch(env, { ...row, state: "ready" }, version)))
      return json({ limited: true });
  } else if (
    !admin &&
    action === "build" &&
    (["failed", "ready"].includes(row.state) ||
      (row.saved && row.state === "done"))
  ) {
    const version = await choose(env, (await req.json()).version);
    const artwork = await brand(env, row);
    if (row.download_until > now())
      return createRequest(env, {
        owner,
        fp: row.fingerprint,
        ...artwork,
        approved: true,
        version,
        source: id,
      });
    const existing = await activeBuild(env, owner, row.fingerprint, version);
    if (existing) return json({ id: existing.id, reused: true });
    if (!(await dispatch(env, row, version))) {
      const winner = await activeBuild(env, owner, row.fingerprint, version);
      return winner
        ? json({ id: winner.id, reused: true })
        : json({ limited: true });
    }
    if (row.download_until) await cleanFiles(env);
  } else requireThat(false, 403);
  return json(true);
}
export async function sweep(env) {
  const time = now();
  await sql(env, "DELETE FROM usage WHERE at<?", time - 31 * day).run();
  await sql(
    env,
    "UPDATE requests SET state='failed' WHERE state IN ('queued','building') AND started<=?",
    time - hour,
  ).run();
  await sql(env, "DELETE FROM requests WHERE expires<=?", time).run();
  await sql(
    env,
    "UPDATE requests SET download_until=NULL WHERE download_until<=?",
    time,
  ).run();
  await cleanFiles(env);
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
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    return response;
  },
  scheduled(_, env, ctx) {
    ctx.waitUntil(sweep(env));
    ctx.waitUntil(notifyReviews(env));
  },
};
