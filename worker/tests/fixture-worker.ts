import { createWorker } from '../src/index.ts';

type TestEnv = Parameters<ReturnType<typeof createWorker>['fetch']>[1] & {
  TEST_CONTROL: Fetcher;
};

export default {
  fetch(request: Request, env: TestEnv) {
    // The test runner holds only this service-binding call, never a D1 operation.
    // Each request retains ownership of its own Workers I/O across the barrier.
    const worker = createWorker({
      async beforeReceiptCommit() {
        const response = await env.TEST_CONTROL.fetch('http://test-control/receipt');
        if (!response.ok) throw new Error('test barrier failed');
      },
    });
    return worker.fetch(request, env);
  },
};
