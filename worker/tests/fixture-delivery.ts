import { createWorker } from '../src/index.ts';

type TestEnv = Parameters<ReturnType<typeof createWorker>['fetch']>[1] & {
  TEST_CONTROL: Fetcher;
};

function application(env: TestEnv) {
  return createWorker({
    async now() {
      const response = await env.TEST_CONTROL.fetch('http://test-control/now');
      if (!response.ok) throw new Error('test clock unavailable');
      return Number(await response.text());
    },
  });
}

export default {
  fetch(request: Request, env: TestEnv) {
    return application(env).fetch(request, env);
  },
  scheduled(controller: ScheduledController, env: TestEnv) {
    return application(env).scheduled(controller, env);
  },
};
