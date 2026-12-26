export function checkSettings(env) {
  const required = [
    "RUNNER_ORIGIN",
    "RUNNER_TOKEN",
    "CF_ACCESS_CLIENT_ID",
    "CF_ACCESS_CLIENT_SECRET",
    "APPROVAL_KEY",
    "AZURE_CLIENT_ID",
    "AZURE_TENANT_ID",
    "AZURE_SUBSCRIPTION_ID",
    "ARTIFACT_SIGNING_ENDPOINT",
    "ARTIFACT_SIGNING_ACCOUNT",
    "ARTIFACT_SIGNING_PROFILE",
  ];
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length)
    throw Error("Missing production secrets: " + missing.join(", "));
  for (const name of ["APPROVAL_KEY", "RUNNER_TOKEN"])
    if (!/^[a-f0-9]{64}$/i.test(env[name])) throw Error("Check " + name);
  if (!/^https:\/\/wus3\.codesigning\.azure\.net\/?$/.test(env.ARTIFACT_SIGNING_ENDPOINT))
    throw Error("Check ARTIFACT_SIGNING_ENDPOINT for West US 3");
}

// Only send both credentials to the deployed public Worker, never a redirect.
export async function checkRunner(env, request = fetch) {
  if (env.RUNNER_ORIGIN !== "https://gorilla-customizer.1dustindavis.workers.dev")
    throw Error("Check RUNNER_ORIGIN against the public Worker URL");
  const url = env.RUNNER_ORIGIN + "/runner/" + crypto.randomUUID() + "/check";
  const access = {
    "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID,
    "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET,
  };
  async function probe(headers) {
    try {
      const res = await request(url, {
        method: "POST",
        headers: { "User-Agent": "gorilla-customizer/1", ...headers },
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      return { status: res.status, refused: (await res.text()) === "Request refused" };
    } catch {
      throw Error("Runner probe failed. Check connectivity and header values.");
    }
  }

  const anonymous = await probe({});
  if (![302, 401, 403].includes(anonymous.status) || anonymous.refused)
    throw Error("Check the Cloudflare Access policy for /runner/*");

  const service = await probe(access);
  if (service.status !== 403 || !service.refused)
    throw Error("Check the Cloudflare service token and Service Auth policy");

  // The Worker authenticates before looking up the job and checking the pause switch.
  const runner = await probe({
    ...access,
    Authorization: "Bearer " + env.RUNNER_TOKEN,
  });
  if (runner.status !== 404 || !runner.refused)
    throw Error("Check RUNNER_TOKEN and the Worker job lookup");
}

if (import.meta.main) {
  checkSettings(process.env);
  console.log("All required production settings are present.");
  await checkRunner(process.env);
  console.log("Cloudflare Access and runner authentication passed.");
}
