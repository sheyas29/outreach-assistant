import { ChannelRegistry } from "../channels/registry.ts";
import { claimDue, dispatch } from "./executor.ts";

interface Options {
  registry?: ChannelRegistry;
  batchSize?: number;
  baseDelayMs?: number;
  pollMs?: number;
}

export async function tickOnce({ registry = new ChannelRegistry(), batchSize = 10, baseDelayMs }: Options = {}) {
  const jobs = await claimDue(batchSize);
  const results = await Promise.allSettled(jobs.map(job => dispatch(job, registry, baseDelayMs)));
  const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
  if (errors.length) throw new AggregateError(errors, "Workflow dispatch failed");
}

export function createScheduler(options: Options = {}) {
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;

  function poll() {
    active = tickOnce(options)
      .catch(error => console.error("Scheduler tick failed", error))
      .finally(() => {
        if (running) timer = setTimeout(poll, options.pollMs ?? 1000);
      });
  }

  return {
    get running() { return running; },
    start() {
      if (running) return;
      running = true;
      poll();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await active;
    },
  };
}
