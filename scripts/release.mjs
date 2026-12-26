import { readFileSync, writeFileSync } from "node:fs";
import { discover } from "../web/releases.mjs";

// Resolve independently of the Worker. Never use a client-supplied URL or digest.
const releases = await discover(process.env.GH_TOKEN);
const target = process.argv[2] ?? "stable";
const pin =
  target === "claim"
    ? releases.find(
        (r) => r.version === readFileSync("requested-version.txt", "utf8"),
      )
    : { stable: releases[0], prerelease: releases[1] }[target];
if (!pin?.sha256)
  throw Error("Release unavailable or superseded. Refresh and rebuild.");
writeFileSync("release.json", JSON.stringify(pin));
