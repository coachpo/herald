export type Clock = () => number | Promise<number>;

export const scanPeriodSeconds = 60;
export const scanStaleSeconds = 3 * scanPeriodSeconds;
export const deliveryPolicy = {
  concurrency: 4,
  leaseSeconds: 30,
  timeoutSeconds: 10,
  maxAttempts: 5,
  backoffBaseSeconds: 5,
  backoffMaxSeconds: 300,
  retentionDays: 30,
};
