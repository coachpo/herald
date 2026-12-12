import { deliveryPolicy, scanPeriodSeconds, type Clock } from "./delivery-policy.ts";
import { DeliveryStore, type ClaimedDelivery } from "./delivery-store.ts";
import { DeliveryError, deliverTarget } from "./providers/http.ts";
import { configKeyFingerprint, decryptConfig } from "./security.ts";

async function attempt(
  claim: ClaimedDelivery,
  encryptionKey: string,
  localDeadline: number,
  clock?: Clock,
): Promise<{ error: string | null; permanent?: boolean } | null> {
  const testNow = await clock?.();
  const remaining = Math.min(localDeadline - performance.now(),
    testNow === undefined ? Infinity : (claim.lease_expires_at - testNow) * 1000);
  if (remaining < 1) return null;
  const signal = AbortSignal.timeout(Math.floor(Math.min(deliveryPolicy.timeoutSeconds * 1000, remaining)));
  if (!claim.kind || !claim.config_encrypted) return { error: "target_unavailable", permanent: true };

  // Disabling a target affects new receipts, not an already accepted delivery.
  // Decryption errors abort the scan rather than spending the retry budget as if
  // a provider had been contacted. The outstanding lease remains recoverable.
  const config = await decryptConfig(claim.config_encrypted, encryptionKey);
  try {
    await deliverTarget(claim.kind, config, claim.message, signal);
    return { error: null };
  } catch (error) {
    if (error instanceof DeliveryError) {
      return { error: error.code, permanent: error.code === "unsupported_target" || error.code === "payload_too_large" };
    }
    return { error: signal.aborted ? "timeout" : "transport_error" };
  }
}

export async function runScheduled(store: DeliveryStore, encryptionKey: string, clock?: Clock): Promise<void> {
  try {
    const fingerprint = await configKeyFingerprint(encryptionKey);
    const started = performance.now();
    do {
      const now = await clock?.();
      // Start a conservative local deadline before the claim RPC so a queued
      // response cannot extend network work and no Worker/D1 clock sync is needed.
      const localDeadline = performance.now() + deliveryPolicy.leaseSeconds * 1000;
      const claims = await store.claim({ ...deliveryPolicy, fingerprint, now });
      if (!claims.length) break;
      const results = await Promise.allSettled(claims.map(async (claim) => {
        const outcome = await attempt(claim, encryptionKey, localDeadline, clock);
        return outcome !== null && await store.finish(claim, outcome, { ...deliveryPolicy, now: await clock?.() });
      }));
      // Wait for this batch's in-flight work, but do not claim more if a
      // result could not be committed or the lease expired during the attempt.
      if (results.some((result) => result.status === "rejected" || !result.value)) {
        throw new Error("delivery_scan_failed");
      }
    } while (performance.now() - started < (scanPeriodSeconds - deliveryPolicy.timeoutSeconds) * 1000);

    await store.completeScan(await clock?.());
  } catch {
    // Neither provider failures nor D1 exceptions should leak endpoint or input.
    throw new Error("delivery_scan_failed");
  }
}
