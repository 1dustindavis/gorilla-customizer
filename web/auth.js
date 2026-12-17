const bytes = new TextEncoder();
const hex = (data) =>
  Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const flow = "__Host-oauth";
const session = "__Host-session";
const cookie = (name, value, age) =>
  name +
  "=" +
  value +
  "; Max-Age=" +
  age +
  "; Secure; HttpOnly; SameSite=Lax; Path=/";
const read = (req, key) =>
  req.headers
    .get("Cookie")
    ?.split(/; */)
    .find((s) => s.startsWith(key + "="))
    ?.slice(key.length + 1);
const redirect = (location, value) =>
  new Response(null, {
    status: 303,
    headers: { Location: location, "Set-Cookie": value },
  });
async function key(secret) {
  if (!secret || secret.length < 32)
    throw new Response("Missing configuration", { status: 503 });
  return crypto.subtle.importKey(
    "raw",
    bytes.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}
async function sign(secret, value) {
  return hex(
    await crypto.subtle.sign("HMAC", await key(secret), bytes.encode(value)),
  );
}
export async function identity(req, env) {
  const value = read(req, session);
  if (!value) return;
  const parts = value.match(
    /^([a-f0-9]{64})\.([a-zA-Z0-9-]{1,39})\.(\d{10})\.([a-f0-9]{64})$/,
  );
  if (!parts || +parts[3] <= Date.now() / 1000) return;
  if (
    await crypto.subtle.verify(
      "HMAC",
      await key(env.SESSION_KEY),
      Uint8Array.from(parts[4].match(/../g), (pair) => parseInt(pair, 16)),
      bytes.encode(value.slice(0, -65)),
    )
  ) {
    return { owner: parts[1], login: parts[2] };
  }
}
export async function oauth(req, env) {
  const url = new URL(req.url);
  const redirect_uri = env.PUBLIC_ORIGIN + "/callback";
  if (url.pathname === "/logout") return jsonLogout();
  if (!env.OAUTH_CLIENT_ID || !env.OAUTH_CLIENT_SECRET)
    throw new Response("Sign-in unavailable", { status: 503 });
  const client_id = env.OAUTH_CLIENT_ID;
  if (url.pathname === "/login") {
    const state = random(),
      verifier = random();
    const digest = await crypto.subtle.digest(
      "SHA-256",
      bytes.encode(verifier),
    );
    const query = new URLSearchParams({
      client_id,
      redirect_uri,
      state,
      scope: "",
      code_challenge_method: "S256",
      code_challenge: btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", ""),
    });
    return redirect(
      "https://github.com/login/oauth/authorize?" + query,
      cookie(flow, state + "." + verifier, 600),
    );
  }
  const [state, code_verifier] = (read(req, flow) || "").split(".");
  const code = url.searchParams.get("code");
  if (
    !state ||
    !code_verifier ||
    !code ||
    state !== url.searchParams.get("state")
  )
    return new Response("Invalid sign-in. Start again.", { status: 403 });
  const token = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "manual",
    headers: { Accept: "application/json" },
    body: new URLSearchParams({
      client_id,
      client_secret: env.OAUTH_CLIENT_SECRET,
      redirect_uri,
      code,
      code_verifier,
    }),
  });
  const access = token.ok && (await token.json()).access_token;
  if (!access) return redirect("/?error=login", cookie(flow, "", 0));
  // No repository or email scopes. Never store the token or return it to the browser.
  const profile = await fetch("https://api.github.com/user", {
    redirect: "manual",
    headers: {
      "User-Agent": "gorilla-customizer",
      Authorization: "Bearer " + access,
    },
  });
  const { id, login, created_at, type } = profile.ok
    ? await profile.json()
    : {};
  if (
    type !== "User" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof login !== "string" ||
    !/^[a-zA-Z0-9-]{1,39}$/.test(login) ||
    !Number.isFinite(Date.parse(created_at))
  )
    return redirect("/?error=login", cookie(flow, "", 0));
  if (Date.parse(created_at) > Date.now() - 30 * 86400000)
    return redirect("/?error=age", cookie(flow, "", 0));
  const owner = await sign(env.OWNER_KEY, "github:" + id);
  const ttl = 8 * 3600;
  const value = [owner, login, Math.floor(Date.now() / 1000) + ttl].join(".");
  const response = redirect("/", cookie(flow, "", 0));
  response.headers.append(
    "Set-Cookie",
    cookie(session, value + "." + (await sign(env.SESSION_KEY, value)), ttl),
  );
  return response;
}
function jsonLogout() {
  return Response.json(true, {
    headers: { "Set-Cookie": cookie(session, "", 0) },
  });
}
export async function checkChallenge(env, token) {
  if (!token) throw new Response("Verification required", { status: 428 });
  if (typeof token !== "string" || token.length > 2048 || !env.TURNSTILE_SECRET)
    throw new Response("Verification failed", { status: 403 });
  const res = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({
        secret: env.TURNSTILE_SECRET,
        response: token,
      }),
    },
  );
  const result = res.ok && (await res.json());
  if (
    !result.success ||
    result.action !== "branding" ||
    result.hostname !== new URL(env.PUBLIC_ORIGIN).hostname
  )
    throw new Response("Verification failed", { status: 403 });
}
