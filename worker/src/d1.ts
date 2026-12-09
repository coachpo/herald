import { ApiError } from "./errors.ts";

// D1 can report a transport failure even when commit happened. Do not retry
// writes on exceptions: callers recover using idempotency keys or lease expiry.
export async function d1<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch {
    throw new ApiError("storage_unavailable", 503);
  }
}
