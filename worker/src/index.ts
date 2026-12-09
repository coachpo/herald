import type { Env } from "../cloudflare.config.ts";
import metadata from "../package.json" with { type: "json" };
import { handleRequest } from "./api.ts";
import type { Clock } from "./delivery-policy.ts";
import { runScheduled } from "./delivery-runner.ts";
import { DeliveryStore } from "./delivery-store.ts";
import { MessageHistory } from "./message-history.ts";
import { Store } from "./store.ts";

type WorkerOptions = {
  beforeReceiptCommit?: () => Promise<void>;
  now?: Clock;
};

export function createWorker(options: WorkerOptions = {}) {
  return {
    fetch(request: Request, env: Env): Promise<Response> {
      const { HERALD_ADMIN_TOKEN: admin, HERALD_INGEST_TOKEN: ingest } = env;
      // Disallow shared credentials, even when both were set by mistake.
      const tokens = admin?.length >= 32 && ingest?.length >= 32 && admin !== ingest
        ? { admin, ingest }
        : {};
      const store = new Store(env.DB, env.HERALD_ENCRYPTION_KEY, options.beforeReceiptCommit);
      return handleRequest(request, {
        store,
        deliveries: new DeliveryStore(env.DB),
        history: new MessageHistory(env.DB),
        version: metadata.version,
        clock: options.now,
      }, tokens);
    },
    scheduled(_controller: ScheduledController, env: Env): Promise<void> {
      return runScheduled(new DeliveryStore(env.DB), env.HERALD_ENCRYPTION_KEY, options.now);
    },
  } satisfies ExportedHandler<Env>;
}

export default createWorker();
