const root = "https://api.github.com/repos/1dustindavis/gorilla/releases";

function packageFor(release) {
  if (
    release.draft !== false ||
    !release.published_at ||
    !Array.isArray(release.assets) ||
    typeof release.tag_name !== "string" ||
    !/^v[1-9]\d{0,4}(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(release.tag_name)
  )
    return;
  const version = release.tag_name.slice(1);
  if (version.split(".").some((n) => Number(n) > 65535)) return;
  const asset = release.assets.find(
    (a) => a?.name === "gorilla-" + version + ".msix",
  );
  if (
    asset?.state !== "uploaded" ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest)
  )
    return;
  return { version, sha256: asset.digest.slice(7) };
}

// A stable release supersedes prereleases at or below its Windows version.
export function selectReleases(latest, recent) {
  const stable = packageFor(latest);
  if (!stable || latest.prerelease !== false)
    throw Error("Stable MSIX unavailable");
  const releases = [stable];
  if (!Array.isArray(recent)) return releases;
  const next = recent
    .filter((r) => r?.prerelease === true && !r.draft)
    .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0];
  const preview = next && packageFor(next);
  if (
    preview &&
    preview.version.localeCompare(stable.version, "en", { numeric: true }) > 0
  )
    releases.push(preview);
  return releases;
}

export async function discover(token) {
  async function get(path) {
    const headers = { "User-Agent": "gorilla-customizer" };
    if (token) headers.Authorization = "Bearer " + token;
    const response = await fetch(root + path, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error("Gorilla release lookup failed");
    return response.json();
  }
  // Only the stable lookup is required. Never substitute a preview for stable.
  const [latest, recent] = await Promise.all([
    get("/latest"),
    get("?per_page=20").catch(() => []),
  ]);
  return selectReleases(latest, recent);
}
