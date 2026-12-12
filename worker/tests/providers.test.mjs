import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Use the runtime pinned by Miniflare, not a separately installed binary.
const { default: workerd, compatibilityDate } = createRequire(import.meta.resolve("miniflare"))("workerd");
const host = "notify.example.test";
const message = { title: "标题", body: "hello 世界", priority: 4 };
const timeout = 15_000;
let scratch;
let certificates;

async function makeCertificates() {
  const config = "openssl.cnf";
  await writeFile(join(scratch, config), `[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
[server]
basicConstraints = critical,CA:FALSE
extendedKeyUsage = serverAuth
subjectAltName = DNS:${host}
[wrong_name]
basicConstraints = critical,CA:FALSE
extendedKeyUsage = serverAuth
subjectAltName = DNS:wrong.example.test
`);
  const openssl = (...args) => execFileSync("openssl", args, {
    cwd: scratch, env: { PATH: process.env.PATH }, stdio: ["ignore", "ignore", "pipe"],
  });
  for (const ca of ["trusted", "untrusted"]) {
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", `${ca}.key`, "-out", `${ca}.pem`, "-subj", `/CN=Herald Fixture ${ca}`,
      "-extensions", "ca", "-config", config);
  }
  const leaves = {};
  for (const [name, ca, ext, serial] of [
    ["valid", "trusted", "server", "1"],
    ["wrongName", "trusted", "wrong_name", "2"],
    ["unknownCa", "untrusted", "server", "3"],
  ]) {
    const fqdn = name === "wrongName" ? "wrong.example.test" : host;
    openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`,
      "-out", `${name}.csr`, "-subj", `/CN=${fqdn}`, "-config", config);
    openssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${ca}.pem`, "-CAkey", `${ca}.key`,
      "-set_serial", serial, "-days", "1", "-out", `${name}.pem`, "-extfile", config, "-extensions", ext);
    leaves[name] = { key: await readFile(join(scratch, `${name}.key`)), cert: await readFile(join(scratch, `${name}.pem`)) };
  }
  return { leaves, trusted: await readFile(join(scratch, "trusted.pem")) };
}

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "herald-http-tests-"));
  await build({
    entryPoints: [fileURLToPath(new URL("./fixture-provider-worker.ts", import.meta.url))],
    outfile: join(scratch, "worker.mjs"),
    format: "esm",
    bundle: true,
    platform: "neutral",
    external: ["node:*"],
  });
  certificates = await makeCertificates();
});

after(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function fixture(t, cert = "valid") {
  const requests = [], dnsQueries = [], tlsErrors = [];
  const replies = new Map();
  const socketConnections = new Set();
  const tlsFailure = Promise.withResolvers();
  const dnsWait = Promise.withResolvers();
  const dnsFlushed = Promise.withResolvers();
  const providerEntered = Promise.withResolvers();
  const providerWait = Promise.withResolvers();
  let flushed = 0;
  let mode = "public";
  let providerConnections = 0;
  let child;
  let closed;

  const resolver = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const name = url.searchParams.get("name");
    const family = Number(url.searchParams.get("type"));
    dnsQueries.push({ name, family });
    if (url.pathname !== "/dns-query" || name !== host || ![1, 28].includes(family) ||
        request.headers.accept !== "application/dns-json") {
      response.writeHead(400).end();
      return;
    }
    const answer = () => {
      if (typeof mode === "object") {
        // A scripted reply: the exact records for each family, optionally truncated.
        const wire = { Status: 0, ...(mode.tc ? { TC: true } : {}), Answer: mode[family] ?? [] };
        response.writeHead(200, { "content-type": "application/dns-json" }).end(JSON.stringify(wire));
        return;
      }
      const address = family === 1 ? "8.8.8.8" : mode === "mixed" ? "::ffff:10.0.0.1" : "2606:4700:4700::1111";
      const records = mode === "empty" || (mode === "v4-only" && family === 28) ? [] : [{ type: family, data: address }];
      const wire = mode === "servfail" && family === 28 ? { Status: 2 } : { Status: 0, Answer: records };
      response.writeHead(200, { "content-type": "application/dns-json" }).end(JSON.stringify(wire));
    };
    if (mode === "slow") {
      void dnsWait.promise.then(() => {
        // A cancelled upstream request might already have closed this socket.
        if (!response.destroyed) answer();
        if (++flushed === 2) dnsFlushed.resolve();
      });
    } else {
      answer();
    }
  });

  async function handle(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    requests.push({
      method: request.method, path: request.url, host: request.headers.host,
      tls: Boolean(request.socket.encrypted), sni: request.socket.servername ?? null,
      contentType: request.headers["content-type"],
      authorization: request.headers.authorization ?? null, gotifyKey: request.headers["x-gotify-key"] ?? null,
      body: body ? JSON.parse(body) : null,
    });
    const reply = replies.get(request.url);
    if (reply) {
      reply(response);
      return;
    }
    if (request.url === "/slow/push") {
      providerEntered.resolve();
      await providerWait.promise;
      if (response.destroyed) return;
    }
    const redirect = request.url === "/redirect302/push" ? 302 : request.url === "/redirect307/push" ? 307 : null;
    if (redirect) {
      response.writeHead(redirect, { location: `https://${host}/second-hop/push` });
    } else {
      response.writeHead(202, { "content-type": "text/plain" });
    }
    response.end("synthetic response not to be returned");
  }

  const http = createServer(handle);
  const tls = createTlsServer(certificates.leaves[cert], handle);
  for (const server of [resolver, http, tls]) {
    server.on("connection", (socket) => {
      socketConnections.add(socket);
      socket.once("close", () => socketConnections.delete(socket));
      if (server !== resolver) providerConnections++;
    });
  }
  tls.on("tlsClientError", (error) => {
    tlsErrors.push(error.code ?? error.name);
    tlsFailure.resolve();
  });
  t.after(async () => {
    dnsWait.resolve();
    providerWait.resolve();
    if (child?.exitCode === null && child.signalCode === null) child.kill();
    for (const socket of socketConnections) socket.destroy();
    await Promise.all([closed, ...[resolver, http, tls].map((server) => new Promise((resolve) => server.close(resolve)))]);
  });

  const [dnsPort, httpPort, tlsPort] = await Promise.all([listen(resolver), listen(http), listen(tls)]);
  const config = join(scratch, `workerd-${tlsPort}.capnp`);
  await writeFile(config, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "adapter", worker = (
      compatibilityDate = "${compatibilityDate}",
      modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
      globalOutbound = "fixtures"
    )),
    (name = "fixtures", worker = (
      compatibilityDate = "${compatibilityDate}",
      modules = [(name = "worker.mjs", esModule = embed "worker.mjs")],
      globalOutbound = "deny-outbound",
      bindings = [
        (name = "DNS", service = "resolver"),
        (name = "HTTP_PROVIDER", service = "http-provider"),
        (name = "TLS_PROVIDER", service = "https-provider")
      ]
    )),
    (name = "deny-outbound", network = (allow = [])),
    (name = "resolver", external = (address = "127.0.0.1:${dnsPort}", http = ())),
    (name = "http-provider", external = (address = "127.0.0.1:${httpPort}", http = ())),
    (name = "https-provider", external = (address = "127.0.0.1:${tlsPort}", https = (
      certificateHost = "${host}",
      tlsOptions = (trustBrowserCas = false, trustedCertificates = [embed "trusted.pem"])
    )))
  ],
  sockets = [(name = "adapter-http", address = "127.0.0.1:0", service = "adapter", http = ())]
);
`);
  child = spawn(workerd, ["serve", "--control-fd=3", config], {
    env: { PATH: process.env.PATH }, stdio: ["ignore", "ignore", "pipe", "pipe"],
  });
  closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const control = createInterface({ input: child.stdio[3] });
  const ready = await Promise.race([
    once(control, "line").then(([line]) => JSON.parse(line)),
    closed.then(() => { throw new Error(`workerd did not start: ${stderr}`); }),
  ]);
  control.close();
  assert.ok(Number.isInteger(ready.port) && ready.port > 0);

  return {
    requests, dnsQueries, tlsErrors, tlsFailure: tlsFailure.promise,
    get providerConnections() { return providerConnections; },
    useDns(value) { mode = value; },
    replyTo(path, reply) { replies.set(path, reply); },
    providerEntered: providerEntered.promise,
    releaseProvider: providerWait.resolve,
    async releaseDns() {
      dnsWait.resolve();
      await dnsFlushed.promise;
    },
    async send(kind, config, { timeout: attemptTimeout, data = message } = {}) {
      const response = await fetch(`http://127.0.0.1:${ready.port}/`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer synthetic-ingress" },
        body: JSON.stringify({ kind, config, timeout: attemptTimeout, message: data }),
        signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout / 2)]),
      });
      return { status: response.status, payload: await response.json() };
    },
  };
}

const successful = { status: 200, payload: { delivered: true } };
const failure = (detail) => ({ status: 502, payload: { detail } });
const bark = (base) => ({ server_base_url: base, device_key: "fixture-device" });
const base = `https://${host}`;

test("Bark, ntfy and Gotify use their HTTP contracts over trusted TLS or HTTP", { timeout }, async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.send("bark", bark(`${base}:443/prefix`)), successful);
  assert.deepEqual(f.dnsQueries.map(({ family }) => family).sort(), [1, 28]);
  f.useDns("v4-only");
  assert.deepEqual(await f.send("ntfy", {
    server_base_url: `http://${host}:80/ntfy`, topic: "inbox", access_token: "fixture-access",
  }), successful);
  assert.deepEqual(await f.send("gotify", {
    server_base_url: `${base}/gotify`, app_token: "fixture-app",
  }), successful);
  assert.deepEqual(f.requests, [
    {
      method: "POST", path: "/prefix/push", host, tls: true, sni: host, contentType: "application/json",
      authorization: null, gotifyKey: null,
      body: { device_key: "fixture-device", body: message.body, title: message.title, level: "active" },
    },
    {
      method: "POST", path: "/ntfy", host, tls: false, sni: null, contentType: "application/json",
      authorization: "Bearer fixture-access", gotifyKey: null,
      body: { topic: "inbox", message: message.body, title: message.title, priority: 4 },
    },
    {
      method: "POST", path: "/gotify/message", host, tls: true, sni: host, contentType: "application/json",
      authorization: null, gotifyKey: "fixture-app", body: { message: message.body, title: message.title, priority: 7 },
    },
  ]);
  t.diagnostic(JSON.stringify({ requests: f.requests.map(({ method, path, tls, sni }) => ({ method, path, tls, sni })),
    dnsQueries: f.dnsQueries.length }));
});

test("Bark maps the five priorities without sending a critical alert", { timeout }, async (t) => {
  const f = await fixture(t);
  const cases = [[1, "passive"], [2, "passive"], [3, "active"], [4, "active"], [5, "timeSensitive"]];
  for (const [priority] of cases) {
    assert.deepEqual(await f.send("bark", bark(base), { data: { ...message, priority } }), successful);
  }
  assert.deepEqual(f.requests.map(({ body }) => body.level), cases.map(([, level]) => level));
});

test("ntfy sends up to 4095 body bytes and 1024 title bytes without truncating", { timeout }, async (t) => {
  const f = await fixture(t);
  const config = { server_base_url: `${base}/ntfy`, topic: "inbox" };
  const exact = { ...message, title: "📨".repeat(256), body: "界".repeat(1365) };
  for (const data of [
    { ...exact, title: exact.title + "a" },
    { ...exact, body: exact.body + "a" },
    { ...exact, body: exact.body + "aa" },
  ]) {
    assert.deepEqual(await f.send("ntfy", config, { data }), failure("payload_too_large"));
  }
  assert.equal(f.dnsQueries.length, 0);
  assert.equal(f.requests.length, 0);

  assert.deepEqual(await f.send("ntfy", config, { data: exact }), successful);
  assert.deepEqual(f.requests.map(({ body }) => body), [{
    topic: "inbox", title: exact.title, message: exact.body, priority: exact.priority,
  }]);
});

test("Bark rejects impossible APNs sizes locally but lets the server account for its envelope", { timeout }, async (t) => {
  const f = await fixture(t);
  const oversize = { ...message, title: "界", body: "界".repeat(1364) + "a" };
  assert.deepEqual(await f.send("bark", bark(base), { data: oversize }), failure("payload_too_large"));
  assert.equal(f.dnsQueries.length, 0);
  assert.equal(f.requests.length, 0);

  const smaller = { ...message, body: "界".repeat(1300) };
  assert.deepEqual(await f.send("bark", bark(base), { data: smaller }), successful);
  assert.deepEqual(f.requests.map(({ body }) => body.body), [smaller.body]);
});

test("only explicit Bark size failures are classified as payload_too_large", { timeout }, async (t) => {
  const f = await fixture(t);
  const code = { code: 500, message: "push failed: PayloadTooLarge" };
  const headers = { "content-type": "application/json; charset=utf-8" };
  const cases = [
    ["/apns", 500, code, "payload_too_large"],
    ["/legacy-apns", 500, { ...code, message: "push failed: APNS push failed: PayloadTooLarge" }, "payload_too_large"],
    ["/proxy-limit", 413, null, "payload_too_large"],
    ["/generic", 500, { ...code, message: "push failed: fixture-device" }, "http_500"],
    ["/unrelated", 500, { ...code, message: "fixture echo: PayloadTooLarge" }, "http_500"],
    ["/huge-response", 500, { ...code, extra: "x".repeat(4096) }, "http_500"],
  ];
  for (const [path, status, body, expected] of cases) {
    f.replyTo(`${path}/push`, (response) => {
      response.writeHead(status, headers);
      if (path === "/huge-response") response.write(JSON.stringify(body));
      else response.end(JSON.stringify(body));
    });
    assert.deepEqual(await f.send("bark", bark(`${base}${path}`)), failure(expected), path);
  }
});

test("ntfy size-specific errors are distinct from a generic HTTP 400", { timeout }, async (t) => {
  const f = await fixture(t);
  const cases = [
    ["/attachments-disabled", 400, { code: 40014, error: "invalid request: attachments not allowed" }, "payload_too_large"],
    ["/title-limit", 400, { code: 40057, error: "invalid request: title is too large" }, "payload_too_large"],
    ["/json-limit", 413, { code: 41303, error: "JSON body too large" }, "payload_too_large"],
    ["/invalid-request", 400, { code: 40017, error: "invalid request: request body must be message JSON" }, "http_400"],
  ];
  for (const [path, status, reply, expected] of cases) {
    f.replyTo(path, (response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ http: status, ...reply }));
    });
    const data = { ...message, body: "x".repeat(3000) }; // More than a 2 KiB server limit, less than Herald's limit.
    assert.deepEqual(await f.send("ntfy", { server_base_url: `${base}${path}`, topic: "inbox" }, { data }), failure(expected));
  }
});

test("disallowed legacy destinations do not reach DNS or establish provider connections", { timeout }, async (t) => {
  const f = await fixture(t);
  for (const [kind, config] of [
    ["mqtt", { broker_host: host, topic: "inbox" }],
    ["bark", bark("https://8.8.8.8/")],
    ["bark", bark("https://[2606:4700:4700::1111]/")],
    ["bark", bark(`${base}:8443/`)],
    ["bark", bark(`http://${host}:8080/`)],
    ["bark", bark(`${base}/%66ixture-device/additional`)],
    ["bark", bark(`${base}/100%%2F%66ixture-device`)],
    ["ntfy", { server_base_url: `${base}/%69nbox`, topic: "inbox" }],
  ]) {
    assert.deepEqual(await f.send(kind, config), failure("unsupported_target"));
  }
  assert.equal(f.dnsQueries.length, 0);
  assert.equal(f.providerConnections, 0);
  assert.equal(f.requests.length, 0);
  t.diagnostic(JSON.stringify({ dnsQueries: f.dnsQueries.length, providerConnections: f.providerConnections, requests: f.requests.length }));
});

test("DNS rejections and a timed-out lookup fail before any provider connection", { timeout }, async (t) => {
  const f = await fixture(t);
  for (const mode of ["mixed", "servfail", "empty", "slow"]) {
    f.useDns(mode);
    const from = f.dnsQueries.length;
    const result = await f.send("bark", bark(base), { timeout: mode === "slow" ? 500 : 5_000 });
    assert.deepEqual(result, failure(mode === "slow" ? "timeout" : "destination_blocked"));
    assert.deepEqual(f.dnsQueries.slice(from).map(({ family }) => family).sort(), [1, 28]);
    if (mode === "slow") await f.releaseDns();
    assert.equal(f.providerConnections, 0);
    assert.equal(f.requests.length, 0);
    t.diagnostic(JSON.stringify({ mode, result, providerConnections: f.providerConnections, requests: f.requests.length }));
  }
});

test("every DNS answer must be a public address, including mapped and special-purpose forms", { timeout }, async (t) => {
  const f = await fixture(t);
  const a = (data) => ({ type: 1, data });
  const aaaa = (data) => ({ type: 28, data });
  const cname = { type: 5, data: "alias.example.test." };
  // Each blocked case keeps a public address in the other family: one bad answer is enough.
  const blocked = [
    { 1: [a("127.0.0.1")] }, { 1: [a("169.254.169.254")] }, { 1: [a("100.64.0.1")] },
    { 1: [a("192.168.1.1")] }, { 1: [a("10.0.0.1")] }, { 1: [a("224.0.0.1")] }, { 1: [a("0.0.0.0")] },
    { 28: [aaaa("::1")] }, { 28: [aaaa("fe80::1")] }, { 28: [aaaa("fd00::1")] },
    { 28: [aaaa("64:ff9b::a00:1")] }, { 28: [aaaa("::ffff:127.0.0.1")] }, { 28: [aaaa("ff02::1")] },
    { 1: [cname, a("10.0.0.1")] }, { 1: [a("8.8.8.8")], 28: [aaaa("2606:4700:4700::1111")], tc: true },
    // Malformed or mislabeled records, and any non-public record in either answer.
    { 1: [a("8.8.8.8.8")] }, { 1: [a("2606:4700:4700::1111")] }, { 1: [aaaa("::1")] },
  ];
  const allowed = [
    { 1: [a("192.0.0.9")], 28: [] }, { 1: [], 28: [aaaa("2001:1::1")] },
    { 1: [cname, a("8.8.8.8")], 28: [cname] },
  ];
  for (const answers of blocked) {
    f.useDns({ 1: [a("8.8.8.8")], 28: [aaaa("2606:4700:4700::1111")], ...answers });
    assert.deepEqual(await f.send("bark", bark(base)), failure("destination_blocked"), JSON.stringify(answers));
  }
  assert.equal(f.providerConnections, 0);
  assert.equal(f.requests.length, 0);
  for (const answers of allowed) {
    f.useDns(answers);
    assert.deepEqual(await f.send("bark", bark(base)), successful, JSON.stringify(answers));
  }
  assert.equal(f.requests.length, allowed.length);
  t.diagnostic(JSON.stringify({ blocked: blocked.length, allowed: allowed.length, providerRequests: f.requests.length }));
});

test("workerd rejects both the wrong certificate hostname and an untrusted CA before HTTP", { timeout }, async (t) => {
  const trusted = new X509Certificate(certificates.trusted);
  for (const cert of ["wrongName", "unknownCa"]) {
    const leaf = new X509Certificate(certificates.leaves[cert].cert);
    assert.equal(Boolean(leaf.checkHost(host)), cert === "unknownCa");
    assert.equal(leaf.verify(trusted.publicKey), cert === "wrongName");
    const f = await fixture(t, cert);
    const result = await f.send("bark", bark(base));
    assert.deepEqual(result, failure("transport_error"));
    assert.deepEqual(f.dnsQueries.map(({ family }) => family).sort(), [1, 28]);
    await f.tlsFailure;
    assert.equal(f.providerConnections, 1);
    assert.equal(f.requests.length, 0);
    t.diagnostic(JSON.stringify({ cert, result, tlsErrors: f.tlsErrors,
      providerConnections: f.providerConnections, requests: f.requests.length }));
  }
});

test("a provider response after the attempt deadline is not a success", { timeout }, async (t) => {
  const f = await fixture(t);
  const sending = f.send("bark", bark(`${base}/slow`), { timeout: 1_000 });
  await f.providerEntered;
  const result = await sending;
  f.releaseProvider();
  assert.deepEqual(result, failure("timeout"));
  assert.equal(f.requests.length, 1);
  t.diagnostic(JSON.stringify({ result, providerRequests: f.requests.length }));
});

test("upstream 302 and 307 cannot reach even a known-good second hop", { timeout }, async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.send("bark", bark(`${base}/second-hop`)), successful);
  for (const code of [302, 307]) {
    assert.deepEqual(await f.send("bark", bark(`${base}/redirect${code}`)), failure(`http_${code}`));
  }
  assert.deepEqual(f.requests.map(({ method, path }) => [method, path]), [
    ["POST", "/second-hop/push"], ["POST", "/redirect302/push"], ["POST", "/redirect307/push"],
  ]);
  t.diagnostic(JSON.stringify({ firstHopStatuses: [302, 307], extraSecondHopRequests: 0 }));
});
