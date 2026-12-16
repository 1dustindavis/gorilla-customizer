import { connect, storage, migrate, config } from "./cloudflare.mjs";

const get = connect();
const { subdomain } = await get("/workers/subdomain");
const id = await storage(get, true);
config.d1_databases[0].database_id = id;
migrate(config);
console.log("Account subdomain:", subdomain + ".workers.dev");
console.log("Add this to .env.deploy and your GitHub deployment environment:");
console.log("D1_DATABASE_ID=" + id);
