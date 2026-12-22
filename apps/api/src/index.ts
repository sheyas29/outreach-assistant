import { app } from "./app.ts";
import { closePool } from "./db/pool.ts";
import { env } from "./env.ts";
import { createScheduler } from "./engine/scheduler.ts";

const scheduler = createScheduler();
const server = app.listen(env.PORT, () => {
  console.log("API listening on port", env.PORT);
  scheduler.start();
});

function shutdown() {
  const drained = scheduler.stop();
  server.close(async () => {
    await drained;
    await closePool();
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
