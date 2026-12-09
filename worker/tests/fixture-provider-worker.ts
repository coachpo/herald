import { DeliveryError, deliverTarget } from "../src/providers/http.ts";
import type { TargetConfig, TargetKind } from "../src/target-config.ts";

type Env = {
  DNS?: Fetcher;
  HTTP_PROVIDER?: Fetcher;
  TLS_PROVIDER?: Fetcher;
};

type Input = {
  kind: TargetKind;
  config: TargetConfig;
  message: { title: string; body: string; priority: number };
  timeout?: number;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (env.DNS && env.HTTP_PROVIDER && env.TLS_PROVIDER) {
      // The fixture only forwards these exact logical origins to fixed loopback
      // services. The synthetic answers never determine a socket address.
      switch (url.origin) {
        case "https://cloudflare-dns.com":
          return env.DNS.fetch(request, { redirect: "manual" });
        case "http://notify.example.test":
          return env.HTTP_PROVIDER.fetch(request, { redirect: "manual" });
        case "https://notify.example.test":
          return env.TLS_PROVIDER.fetch(request, { redirect: "manual" });
        default:
          return new Response(null, { status: 501 });
      }
    }

    const { kind, config, message, timeout = 5_000 } = await request.json<Input>();
    try {
      await deliverTarget(kind, config, message, AbortSignal.timeout(timeout));
      return Response.json({ delivered: true });
    } catch (error) {
      const detail = error instanceof DeliveryError ? error.code : "unexpected_fixture_error";
      return Response.json({ detail }, { status: 502 });
    }
  },
} satisfies ExportedHandler<Env>;
