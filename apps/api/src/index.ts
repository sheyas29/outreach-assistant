import { app } from "./app.ts";
import { closePool } from "./db/pool.ts";
import { env } from "./env.ts";

const server = app.listen(env.PORT, () => console.log("API listening on port", env.PORT));

function shutdown() {
  server.close(async () => {
    await closePool();
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
