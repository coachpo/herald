import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, Response as MiniflareResponse } from "miniflare";
import { chromium } from "playwright-core";
import { encryptConfig } from "../src/security.ts";

const workerOutput = new URL("../.cloudflare/output/v1/workers/default/", import.meta.url);
const migrations = new URL("../migrations/", import.meta.url);
const cron = "* * * * *";
const providerHost = "provider.example";
const tokenStorage = "herald_admin_token";
const historyId = (index) => `00000000-0000-4000-8000-0000000000${String(index).padStart(2, "0")}`;
const macEdge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const browserPath = process.env.HERALD_BROWSER_EXECUTABLE ||
  (process.platform === "darwin" && existsSync(macEdge) ? macEdge : undefined);

async function fixture(t) {
  const [config, entry] = await Promise.all([
    readFile(new URL("worker.config.json", workerOutput), "utf8").then(JSON.parse),
    readFile(new URL("assets/index.html", workerOutput), "utf8"),
  ]);
  assert.match(entry, /<script[^>]+src="\/assets\/[^"]+\.js"/);
  assert.deepEqual(new Set(config.assets.runWorkerFirst), new Set(["/api", "/api/*", "/health"]));
  const mainModule = config.manifest.mainModule;
  const source = await readFile(new URL(`bundle/${mainModule}`, workerOutput), "utf8");
  const wrapper = `
    import { createWorker } from ${JSON.stringify(`./${mainModule}`)};
    function app(env) {
      return createWorker({
        async now() {
          const response = await env.TEST_CONTROL.fetch("http://test-control/now");
          return Number(await response.text());
        },
      });
    }
    export default {
      fetch: (request, env) => app(env).fetch(request, env),
      scheduled: (controller, env) => app(env).scheduled(controller, env),
    };
  `;
  const generated = () => randomBytes(32).toString("base64url");
  const admin = generated(), ingest = generated(), key = generated();
  const scratch = await mkdtemp(join(tmpdir(), "herald-browser-e2e-"));
  const providerCalls = [];
  let mf;
  let now = Math.ceil(Date.now() / 1000) + 60;
  let providerStatus = 500;
  let dnsStatus = 0;
  t.after(async () => {
    try {
      await mf?.dispose();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
  async function outbound(request) {
    const url = new URL(request.url);
    if (url.origin === "https://cloudflare-dns.com") {
      assert.equal(url.pathname, "/dns-query");
      assert.equal(url.searchParams.get("name"), providerHost);
      const family = url.searchParams.get("type");
      assert.ok(family === "1" || family === "28");
      if (dnsStatus !== 0) return MiniflareResponse.json({ Status: dnsStatus });
      return MiniflareResponse.json({
        Status: 0,
        Answer: [{ type: Number(family), data: family === "1" ? "8.8.8.8" : "2606:4700:4700::1111" }],
      });
    }
    // The global outbound service is exclusively this handler; no request is forwarded.
    assert.equal(url.href, `https://${providerHost}/notify`);
    assert.equal(request.method, "POST");
    const { message, topic, title, priority } = await request.json();
    providerCalls.push({ message, topic, title, priority });
    return new MiniflareResponse(null, { status: providerStatus });
  }
  mf = new Miniflare({
    host: "127.0.0.1",
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    resourceTmpPath: scratch,
    workers: [{
      dev: { outboundService: { type: "fetcher", handler: outbound } },
      config: {
        ...config,
        assets: {
          ...config.assets,
          directory: fileURLToPath(new URL("assets/", workerOutput)),
          hasUserWorker: true,
        },
        manifest: {
          mainModule: "browser-fixture.mjs",
          modules: {
            "browser-fixture.mjs": { type: "esm", contents: wrapper },
            [mainModule]: { type: "esm", contents: source },
          },
        },
        env: {
          ...config.env,
          DB: { type: "d1", id: randomUUID(), dev: { remote: false } },
          HERALD_ADMIN_TOKEN: { type: "text", value: admin },
          HERALD_INGEST_TOKEN: { type: "text", value: ingest },
          HERALD_ENCRYPTION_KEY: { type: "text", value: key },
          TEST_CONTROL: {
            type: "fetcher",
            handler(request) {
              assert.equal(request.url, "http://test-control/now");
              return new MiniflareResponse(String(now));
            },
          },
        },
      },
    }],
  });
  const base = await mf.ready;
  assert.equal(base.hostname, "127.0.0.1");
  const db = await mf.getD1Database("DB", config.name);
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
    await db.batch([db.prepare(await readFile(new URL(file, migrations), "utf8"))]);
  }
  const worker = await mf.getWorker(config.name);
  return {
    base, db, admin, ingest, providerCalls,
    encrypted: (value) => encryptConfig(value, key),
    advance: (seconds) => { now += seconds; },
    get now() { return now; },
    set providerStatus(status) { providerStatus = status; },
    set dnsStatus(status) { dnsStatus = status; },
    scheduled: async () => {
      const result = await worker.scheduled({ cron, scheduledTime: new Date(0) });
      assert.equal(result.outcome, "ok");
    },
  };
}

async function seedOlderHistory(f, targetId) {
  const old = f.now - 31 * 86400;
  const recent = f.now - 7200;
  const data = [
    { id: historyId(0), title: "Earlier failed receipt", timestamp: recent, status: "failed" },
    { id: historyId(1), title: "Earlier pending receipt", timestamp: recent, status: "pending" },
    { id: historyId(2), title: "Expired delivered receipt", timestamp: old, status: "sent" },
    ...Array.from({ length: 48 }, (_, index) => {
      const suffix = String(index + 3).padStart(2, "0");
      return { id: historyId(index + 3), title: `Earlier receipt ${suffix}`, timestamp: recent, status: "sent" };
    }),
  ];
  const input = JSON.stringify(data);
  await f.db.batch([
    f.db.prepare(`
      INSERT INTO messages (id, title, body, priority, received_at, content_hash)
      SELECT value->>'id', value->>'title', value->>'title', 3, value->>'timestamp', 'fixture'
      FROM json_each(?1)
    `).bind(input),
    f.db.prepare(`
      INSERT INTO routing_decisions (message_id, routing_decision_json)
      SELECT value->>'id', '{"mode":"explicit","rules_revision":null,"matched_rule_ids":[]}'
      FROM json_each(?1)
    `).bind(input),
    f.db.prepare(`
      INSERT INTO deliveries (
        id, message_id, target_id, target_name, kind, status, available_at,
        created_at, updated_at, completed_at, attempts, cycle_attempts
      )
      SELECT value->>'id', value->>'id', ?2, 'Fixture inbox', 'ntfy', value->>'status', ?3,
        value->>'timestamp', value->>'timestamp',
        CASE WHEN value->>'status' != 'pending' THEN value->>'timestamp' END,
        CASE WHEN value->>'status' = 'pending' THEN 0 ELSE 1 END,
        CASE WHEN value->>'status' = 'pending' THEN 0 ELSE 1 END
      FROM json_each(?1)
    `).bind(input, targetId, f.now + 86400),
  ]);
}

const requestOf = (page, method, path, match = () => true) =>
  page.waitForResponse((response) =>
    response.request().method() === method &&
    new URL(response.url()).pathname === path &&
    match(new URL(response.url())),
  );
const login = (page) => page.getByRole("heading", { name: "Open your inbox" });

test("the built dashboard manages real D1 and scheduled delivery at one origin", { timeout: 55_000 }, async (t) => {
  const f = await fixture(t);
  const browser = await chromium.launch({
    executablePath: browserPath,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === f.base.origin ? route.continue() : route.abort("blockedbyclient"));
  await context.addCookies([{ name: "fixture-cookie", value: "not-an-api-credential", url: f.base.origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(7_500);
  const pageErrors = [];
  const assets = new Set();
  const requestedPaths = new Set();
  page.on("request", (request) => requestedPaths.add(new URL(request.url()).pathname));
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.origin === f.base.origin && url.pathname.startsWith("/assets/") && response.ok()) {
      assets.add(response.request().resourceType());
    }
  });

  const homepage = await page.goto(f.base.href);
  assert.equal(homepage.status(), 200);
  await login(page).waitFor();
  assert.ok(assets.has("script") && assets.has("stylesheet"));
  const unknown = await context.newPage();
  for (const path of ["/api", "/api/does-not-exist"]) {
    const response = await unknown.goto(new URL(path, f.base).href);
    assert.equal(response.status(), 404);
    assert.match(response.headers()["content-type"], /^application\/json\b/);
    assert.deepEqual(await response.json(), { detail: "Not Found" });
  }
  await unknown.close();

  const readHealth = async () => {
    const response = await fetch(new URL("/health", f.base));
    return { httpStatus: response.status, ...(await response.json()) };
  };
  const initialHealth = await readHealth();
  assert.equal(initialHealth.httpStatus, 503);
  assert.equal(initialHealth.scheduler.status, "not_scanned");
  await f.scheduled();
  const healthy = await readHealth();
  assert.equal(healthy.httpStatus, 200);
  assert.equal(healthy.status, "ok");
  assert.equal(healthy.scheduler.status, "active");
  assert.equal(healthy.scheduler.due_count, 0);

  await page.getByLabel("Management token", { exact: true }).fill(f.admin);
  const connected = requestOf(page, "GET", "/api/session");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const session = await connected;
  assert.equal(session.status(), 200);
  assert.equal(await session.request().headerValue("cookie"), null);
  await page.getByRole("heading", { name: "Your inbox is ready" }).waitFor();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("heading", { name: "No failed deliveries", exact: true }).waitFor();
  await page.getByRole("button", { name: "View all messages", exact: true }).click();
  await page.getByRole("heading", { name: "Your inbox is ready" }).waitFor();
  assert.ok(await page.evaluate((name) => sessionStorage.getItem(name), tokenStorage) === f.admin);
  assert.equal(await page.evaluate((name) => localStorage.getItem(name), tokenStorage), null);
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  await page.getByRole("button", { name: "Add target", exact: true }).click();
  const form = page.getByRole("dialog");
  await form.getByLabel("Target name").fill("Fixture inbox");
  assert.equal(await form.getByLabel("Provider").locator('option[value="mqtt"]').count(), 0);
  await form.getByLabel("Provider").selectOption("ntfy");
  await form.getByLabel("Server URL").fill(`https://${providerHost}/notify`);
  await form.getByLabel("Topic").fill("browser-tests");
  await form.getByRole("checkbox", { name: "Fallback default target" }).check();
  const savedTarget = requestOf(page, "POST", "/api/targets");
  await form.getByRole("button", { name: "Create target", exact: true }).click();
  const targetResponse = await savedTarget;
  assert.equal(targetResponse.status(), 201);
  const target = await targetResponse.json();
  const inboxTarget = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: "Fixture inbox", exact: true }),
  });
  await inboxTarget.getByText("browser-tests", { exact: true }).waitFor();

  // Change the destination in another client while this page still shows the old topic.
  const targetPath = `/api/targets/${target.id}`;
  const revised = await fetch(new URL(targetPath, f.base), {
    method: "PUT",
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: target.name, kind: target.kind, is_default: true,
      config: { ...target.config, topic: "browser-tests-updated" },
    }),
  });
  assert.equal(revised.status, 200);
  assert.ok(await inboxTarget.getByText("browser-tests", { exact: true }).isVisible());
  f.dnsStatus = 2;
  const disabling = page.waitForResponse((response) => new URL(response.url()).pathname === targetPath &&
    ["PUT", "PATCH"].includes(response.request().method()));
  await inboxTarget.getByRole("button", { name: "Disable Fixture inbox" }).click();
  const disabled = await disabling;
  await inboxTarget.getByText("Disabled", { exact: true }).waitFor();
  assert.ok(await inboxTarget.getByText("browser-tests-updated", { exact: true }).isVisible(),
    "disabling from a stale list must preserve the newer topic");
  assert.equal(disabled.status(), 204);
  assert.equal(disabled.request().method(), "PATCH");
  assert.deepEqual(disabled.request().postDataJSON(), { enabled: false });
  const enableDenied = requestOf(page, "PATCH", targetPath);
  await inboxTarget.getByRole("button", { name: "Enable Fixture inbox" }).click();
  assert.equal((await enableDenied).status(), 422);
  await page.getByRole("alert").getByText(/Check its server URL and DNS/).waitFor();
  assert.ok(await inboxTarget.getByText("Disabled", { exact: true }).isVisible());
  f.dnsStatus = 0;
  const enabling = requestOf(page, "PATCH", targetPath);
  await inboxTarget.getByRole("button", { name: "Enable Fixture inbox" }).click();
  const enabled = await enabling;
  assert.equal(enabled.status(), 204);
  assert.deepEqual(enabled.request().postDataJSON(), { enabled: true });
  await inboxTarget.getByText("Enabled", { exact: true }).waitFor();

  const ciphertext = await f.encrypted({ broker_host: providerHost, broker_port: 1883, topic: "old" });
  await f.db.prepare(`
    INSERT INTO targets (id, name, kind, config_encrypted, is_default, enabled, egress_policy)
      VALUES ('fixture-legacy', 'Fixture legacy', 'mqtt', ?1, 0, 1, 0)
  `).bind(ciphertext).run();
  const targetsLoaded = requestOf(page, "GET", "/api/targets");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  assert.equal((await targetsLoaded).status(), 200);
  const legacyTarget = page.getByRole("article").filter({
    has: page.getByRole("heading", { name: "Fixture legacy", exact: true }),
  });
  await legacyTarget.getByText("Unsupported target", { exact: true }).waitFor();
  assert.equal(await legacyTarget.getByRole("button", { name: /Edit|Enable|Disable/ }).count(), 0);

  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  const rule = page.getByRole("region", { name: "Rule 1", exact: true });
  await rule.getByRole("checkbox", { name: "Fixture inbox" }).check();
  const legacyChoice = rule.getByRole("checkbox", { name: /Fixture legacy/ });
  if (await legacyChoice.count()) assert.ok(await legacyChoice.isDisabled());
  const routingSaved = requestOf(page, "PUT", "/api/routing");
  await page.getByRole("button", { name: "Save all rules" }).click();
  const routingResponse = await routingSaved;
  assert.equal(routingResponse.status(), 200);
  const routing = await routingResponse.json();
  assert.deepEqual(routing.rules[0].target_ids, [target.id]);
  const ruleId = routing.rules[0].id;

  await navigation.getByRole("button", { name: "Send message", exact: true }).click();
  await page.getByRole("radio", { name: "Choose specific targets" }).check();
  assert.equal(await page.getByRole("checkbox", { name: /Fixture legacy/ }).count(), 0);
  await page.getByRole("radio", { name: /Automatic/ }).check();
  const title = "Browser receipt";
  const body = `${"Plain text ".repeat(35)}<img src="/must-not-render" alt="injected marker"> detail-only marker`;
  await page.getByLabel(/^Title/).fill(title);
  await page.getByRole("textbox", { name: /^Message/ }).fill(body);
  await page.getByLabel("Priority", { exact: true }).selectOption("4");
  const receiving = requestOf(page, "POST", "/api/messages");
  await page.getByRole("button", { name: "Store and queue" }).click();
  const receiptResponse = await receiving;
  assert.equal(receiptResponse.status(), 201);
  const receipt = await receiptResponse.json();
  const detail = page.getByRole("region", { name: "Message detail", exact: true });
  await detail.getByRole("heading", { name: title, exact: true }).waitFor();
  assert.equal(await detail.locator(".message-body").textContent(), body);
  assert.equal(await detail.getByRole("img", { name: "injected marker" }).count(), 0);
  assert.ok(requestedPaths.has(`/api/messages/${receipt.message_id}`));
  assert.equal(requestedPaths.has("/must-not-render"), false);
  await detail.getByText(ruleId, { exact: true }).waitFor();
  const screenshotDirectory = process.env.HERALD_BROWSER_SCREENSHOTS;
  if (screenshotDirectory) {
    await page.screenshot({ path: join(screenshotDirectory, "herald-1440.png"), animations: "disabled" });
    const mobile = await context.newPage();
    try {
      await mobile.setViewportSize({ width: 390, height: 844 });
      await mobile.addInitScript(({ name, token }) => sessionStorage.setItem(name, token), { name: tokenStorage, token: f.admin });
      await mobile.goto(f.base.href);
      await mobile.getByRole("region", { name: "Message history" }).getByRole("button", { name: new RegExp(title) }).click();
      await mobile.getByRole("region", { name: "Message detail" }).getByRole("heading", { name: title, exact: true }).waitFor();
      await mobile.evaluate(() => document.fonts.ready);
      await mobile.screenshot({ path: join(screenshotDirectory, "herald-390.png"), animations: "disabled" });
    } finally {
      await mobile.close();
    }
  }
  let persisted = await f.db.prepare("SELECT id, status FROM deliveries WHERE message_id = ?1").bind(receipt.message_id).first();
  assert.equal(persisted.status, "pending");

  // The real scheduler changes attempt details even when the summary stays in retry.
  await f.scheduled();
  f.advance(60);
  await detail.getByText(/^1 attempt · Next attempt /).waitFor();
  const browserReceiptRow = page.getByRole("region", { name: "Message history" })
    .getByRole("button", { name: new RegExp(title) });
  await browserReceiptRow.getByText("Retry scheduled", { exact: true }).waitFor();

  // Do not let a history poll see the second attempt's transient sending state.
  const historyRequests = new URL("/api/messages?**", f.base).href;
  const secondScanFinished = Promise.withResolvers();
  const waitForSecondScan = async (route) => {
    await secondScanFinished.promise;
    await route.fallback();
  };
  await page.route(historyRequests, waitForSecondScan);
  try {
    await f.scheduled();
    f.advance(60);
  } finally {
    secondScanFinished.resolve();
    await page.unroute(historyRequests, waitForSecondScan);
  }
  await detail.getByText(/^2 attempts · Next attempt /).waitFor();
  assert.ok(await browserReceiptRow.getByText("Retry scheduled", { exact: true }).isVisible());

  // The scheduler drives the delivery to terminal failure under a fixed test clock.
  for (let attempt = 2; attempt < 5; attempt++) {
    await f.scheduled();
    f.advance(60);
  }
  persisted = await f.db.prepare("SELECT id, status, attempts FROM deliveries WHERE message_id = ?1").bind(receipt.message_id).first();
  assert.equal(persisted.status, "failed");
  assert.equal(persisted.attempts, 5);
  assert.equal(f.providerCalls.length, 5);
  assert.deepEqual(f.providerCalls[0], { title, message: body, topic: "browser-tests-updated", priority: 4 });

  await seedOlderHistory(f, target.id);
  const firstPage = (deliveryStatus) => requestOf(page, "GET", "/api/messages", (url) =>
    !url.searchParams.has("before") && url.searchParams.get("delivery_status") === deliveryStatus);
  const latest = firstPage(null);
  await page.getByRole("button", { name: "Refresh messages", exact: true }).click();
  assert.equal((await latest).status(), 200);
  const history = page.getByRole("region", { name: "Message history", exact: true });
  const currentReceipt = history.getByRole("button", { name: new RegExp(title) });
  const earlierFailed = history.getByRole("button", { name: /Earlier failed receipt/ });
  const latestEarlier = history.getByRole("button", { name: /Earlier receipt 50/ });
  const showFailed = page.getByRole("button", { name: "Failed deliveries", exact: true });
  const showAll = page.getByRole("button", { name: "All messages", exact: true });
  const olderButton = page.getByRole("button", { name: "Older messages", exact: true });
  const newerButton = page.getByRole("button", { name: "Newer messages", exact: true });
  await latestEarlier.waitFor();
  assert.equal(await history.getByRole("button").count(), 50);
  assert.equal(await earlierFailed.count(), 0);
  const preview = await currentReceipt.locator(".message-excerpt").textContent();
  assert.ok(preview.length < body.length && !preview.includes("detail-only marker"));

  const failed = firstPage("failed");
  await showFailed.focus();
  await showFailed.press("Space");
  assert.equal((await failed).status(), 200);
  await earlierFailed.waitFor();
  assert.ok(await currentReceipt.isVisible());
  assert.equal(await history.getByRole("button").count(), 2);
  assert.equal(await showFailed.getAttribute("aria-pressed"), "true");
  assert.ok(await olderButton.isDisabled());
  if (screenshotDirectory) {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(screenshotDirectory, "herald-failed-1440.png"), animations: "disabled" });
    for (const [width, height] of [[768, 1024], [390, 844]]) {
      const compact = await context.newPage();
      try {
        await compact.setViewportSize({ width, height });
        await compact.addInitScript(({ name, token }) => sessionStorage.setItem(name, token), { name: tokenStorage, token: f.admin });
        await compact.goto(f.base.href);
        await compact.getByRole("button", { name: "Failed deliveries", exact: true }).click();
        await compact.getByRole("region", { name: "Message history" }).getByRole("button", { name: /Earlier failed receipt/ }).waitFor();
        await compact.evaluate(() => document.fonts.ready);
        await compact.screenshot({ path: join(screenshotDirectory, `herald-failed-${width}.png`), animations: "disabled" });
      } finally {
        await compact.close();
      }
    }
  }

  const all = firstPage(null);
  await showAll.click();
  assert.equal((await all).status(), 200);
  await latestEarlier.waitFor();
  assert.equal(await earlierFailed.count(), 0);
  assert.equal(await history.getByRole("button").count(), 50);

  const olderAll = () => requestOf(page, "GET", "/api/messages", (url) =>
    url.searchParams.has("before") && !url.searchParams.has("delivery_status"));
  const older = olderAll();
  await olderButton.click();
  assert.equal((await older).status(), 200);
  await earlierFailed.waitFor();
  assert.equal(await history.getByRole("button").count(), 2);
  assert.equal(await currentReceipt.count(), 0);
  const newer = firstPage(null);
  await newerButton.click();
  assert.equal((await newer).status(), 200);
  await latestEarlier.waitFor();

  // Hold a real response for one detail while the user changes selection.
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  await page.route(new URL(`/api/messages/${historyId(50)}`, f.base).href, async (route) => {
    try {
      const response = await route.fetch();
      held.resolve(response.status());
      await release.promise;
      // Aborting a stale fetch can dispose its route before it is fulfilled.
      await route.fulfill({ response }).catch(() => undefined);
    } catch (error) {
      held.reject(error);
    } finally {
      delivered.resolve();
    }
  }, { times: 1 });
  try {
    await latestEarlier.click();
    assert.equal(await held.promise, 200);
    await history.getByRole("button", { name: /Earlier receipt 49/ }).click();
    await detail.getByRole("heading", { name: "Earlier receipt 49", exact: true }).waitFor();
  } finally {
    release.resolve();
  }
  await delivered.promise;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await detail.getByRole("heading", { name: "Earlier receipt 49", exact: true }).isVisible());
  assert.equal(await detail.getByRole("heading", { name: "Earlier receipt 50", exact: true }).count(), 0);

  const olderAgain = olderAll();
  await olderButton.click();
  assert.equal((await olderAgain).status(), 200);
  await earlierFailed.waitFor();
  const failedAfterPaging = firstPage("failed");
  await showFailed.click();
  assert.equal((await failedAfterPaging).status(), 200);
  await currentReceipt.click();
  await detail.getByRole("heading", { name: title, exact: true }).waitFor();
  const retry = requestOf(page, "POST", `/api/deliveries/${persisted.id}/retry`);
  await detail.getByRole("button", { name: "Retry failed delivery" }).click();
  assert.equal((await retry).status(), 200);
  await detail.getByRole("article").getByText("Queued", { exact: true }).waitFor();
  await currentReceipt.waitFor({ state: "hidden" });
  assert.ok(await earlierFailed.isVisible());
  assert.ok(await detail.getByRole("heading", { name: title, exact: true }).isVisible());
  assert.deepEqual(await f.db.prepare("SELECT status, attempts, cycle_attempts FROM deliveries WHERE id = ?1").bind(persisted.id).first(),
    { status: "pending", attempts: 5, cycle_attempts: 0 });

  f.providerStatus = 204;
  f.advance(60);
  await f.scheduled();
  assert.equal(f.providerCalls.length, 6);
  assert.equal(await f.db.prepare("SELECT status FROM deliveries WHERE id = ?1").bind(persisted.id).first("status"), "sent");
  await detail.locator(".detail-heading").getByText("Delivered", { exact: true }).waitFor();
  assert.equal(await showFailed.getAttribute("aria-pressed"), "true");
  assert.equal(await currentReceipt.count(), 0);
  const allAfterDelivery = firstPage(null);
  await showAll.click();
  assert.equal((await allAfterDelivery).status(), 200);
  await currentReceipt.getByText("Delivered", { exact: true }).waitFor();

  await navigation.getByRole("button", { name: "Connection" }).click();
  const snippet = page.locator("pre").filter({ hasText: /HERALD_INGEST_TOKEN/ });
  await snippet.waitFor();
  assert.ok(!(await snippet.textContent()).includes(f.ingest));
  await page.getByRole("button", { name: "Clean up delivered history", exact: true }).click();
  const cleanup = requestOf(page, "POST", "/api/cleanup");
  await page.getByRole("dialog").getByRole("button", { name: "Clean up history", exact: true }).click();
  const cleaned = await cleanup;
  assert.equal(cleaned.status(), 200);
  assert.deepEqual(await cleaned.json(), { deleted: 1 });
  assert.deepEqual((await f.db.prepare("SELECT id FROM messages WHERE id IN (?1, ?2, ?3) ORDER BY id")
    .bind(historyId(0), historyId(1), historyId(2)).all()).results, [{ id: historyId(0) }, { id: historyId(1) }]);

  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await history.getByRole("button", { name: new RegExp(title) }).click();
  await detail.getByRole("heading", { name: title, exact: true }).waitFor();
  // Forward a wrong credential to the real Worker on the next history refresh.
  // This simulates a revoked session without mocking a response or resetting D1.
  await page.route(/\/api\/messages\?/, async (route) => {
    const headers = await route.request().allHeaders();
    await route.continue({ headers: { ...headers, authorization: `Bearer ${f.ingest}` } });
  }, { times: 1 });
  const denied = requestOf(page, "GET", "/api/messages");
  await page.getByRole("button", { name: "Refresh messages", exact: true }).click();
  assert.equal((await denied).status(), 401);
  await login(page).waitFor();
  assert.equal(await page.evaluate((name) => sessionStorage.getItem(name), tokenStorage), null);
  assert.equal(await detail.count(), 0);
  assert.deepEqual(pageErrors, []);

  t.diagnostic("Built JS/CSS and JSON 404 at one origin; empty scheduled scan wrote a healthy heartbeat.");
  t.diagnostic("Browser verified login, target and rules, auto-opened literal receipt, 50-item paging, and stale detail cancellation.");
  t.diagnostic("Target disable worked during simulated DNS failure, preserved the newer topic, and enable waited for valid DNS.");
  t.diagnostic("Open detail advanced from 1 to 2 attempts while the history row stayed Retry scheduled.");
  t.diagnostic("Failed deliveries found an older receipt from page one; changing filters reset paging; after retry, open detail updated from Queued to Delivered while the receipt stayed out of filtered history.");
  t.diagnostic("Controlled provider returned 5 failures, followed by one successful retry; cleanup removed 1 and preserved unfinished records; Worker 401 cleared the session.");
});

async function composerFixture(t) {
  const f = await fixture(t);
  const created = await fetch(new URL("/api/targets", f.base), {
    method: "POST",
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Fixture inbox", kind: "ntfy", is_default: true,
      config: { server_base_url: `https://${providerHost}/notify`, topic: "browser-tests" },
    }),
  });
  assert.equal(created.status, 201);
  const target = await created.json();

  const browser = await chromium.launch({
    executablePath: browserPath,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: "block" });
  page.setDefaultTimeout(7_500);
  await page.context().route("**/*", (route) =>
    new URL(route.request().url()).origin === f.base.origin ? route.continue() : route.abort("blockedbyclient"));
  await page.addInitScript(({ name, token }) => sessionStorage.setItem(name, token), { name: tokenStorage, token: f.admin });
  await page.goto(f.base.href);

  const navigation = page.getByRole("navigation");
  const openComposer = navigation.getByRole("button", { name: "Send message" });
  const title = page.getByLabel(/^Title/);
  const body = page.getByRole("textbox", { name: /^Message/ });
  const store = page.getByRole("button", { name: "Store and queue" });
  const confirmationError = page.getByRole("alert").filter({ hasText: /Storage wasn’t confirmed.*draft unchanged/ });
  const detail = page.getByRole("region", { name: "Message detail", exact: true });
  const storedReceipts = () => f.db.prepare(`
    SELECT m.id, m.body, COUNT(d.id) AS deliveries FROM messages AS m
    LEFT JOIN deliveries AS d ON d.message_id = m.id GROUP BY m.id ORDER BY m.body
  `).all().then(({ results }) => results);
  const dropConfirmation = async () => {
    await page.route(new URL("/api/messages", f.base).href, async (route) => {
      // Commit against D1, then lose the confirmation before the browser sees it.
      await route.fetch();
      await route.abort("connectionreset");
    }, { times: 1 });
    await store.click();
    await confirmationError.waitFor();
  };
  async function recover(id, name) {
    const recovery = requestOf(page, "POST", "/api/messages");
    await store.click();
    const recovered = await recovery;
    assert.equal(recovered.status(), 200);
    assert.deepEqual(await recovered.json(), { message_id: id, duplicate: true });
    await detail.getByRole("heading", { name }).waitFor();
  }
  return { f, target, page, navigation, openComposer, title, body, store, confirmationError, detail, storedReceipts, dropConfirmation, recover };
}

test("composer retries an unconfirmed receipt without queuing a second delivery", { timeout: 25_000 }, async (t) => {
  const { page, openComposer, title, body, store, detail, storedReceipts, dropConfirmation, recover } = await composerFixture(t);
  await openComposer.click();
  await title.fill("Unconfirmed receipt");
  await body.fill("First draft");
  await dropConfirmation();
  const [original] = await storedReceipts();
  assert.ok(original);
  assert.deepEqual({ body: original.body, deliveries: original.deliveries }, { body: "First draft", deliveries: 1 });
  await recover(original.id, "Unconfirmed receipt");
  assert.deepEqual(await storedReceipts(), [original]);

  await openComposer.click();
  await title.fill("Unconfirmed receipt");
  await body.fill("First draft");
  await dropConfirmation();
  assert.equal((await storedReceipts()).length, 2, "a new send may intentionally repeat a confirmed message");
  await title.fill("Edited submission");
  await body.fill("Second draft");
  const newSend = requestOf(page, "POST", "/api/messages");
  await store.click();
  assert.equal((await newSend).status(), 201);
  await detail.getByRole("heading", { name: "Edited submission" }).waitFor();
  assert.deepEqual((await storedReceipts()).map(({ body, deliveries }) => ({ body, deliveries })), [
    { body: "First draft", deliveries: 1 }, { body: "First draft", deliveries: 1 }, { body: "Second draft", deliveries: 1 },
  ]);
});

test("composer recovers an unchanged explicit receipt after its target becomes unavailable", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation, openComposer, title, body, store, storedReceipts, dropConfirmation, recover } = await composerFixture(t);
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  await page.getByRole("heading", { name: "Fixture inbox" }).waitFor();
  // Keep the loaded target list but make the workspace resource retry available inside the composer.
  await page.route(new URL("/api/settings", f.base).href, (route) => route.fulfill({
    status: 503, json: { detail: "settings_unavailable" },
  }), { times: 1 });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const refresh = page.getByRole("alert").getByRole("button", { name: "Try again" });
  await refresh.waitFor();

  await openComposer.click();
  await title.fill("Explicit unconfirmed receipt");
  await body.fill("First draft");
  await page.getByRole("radio", { name: "Choose specific targets" }).check();
  await page.getByRole("checkbox", { name: /Fixture inbox/ }).check();
  await dropConfirmation();
  const [original] = await storedReceipts();
  assert.ok(original);
  assert.equal(original.deliveries, 1);

  const disabled = await fetch(new URL(`/api/targets/${target.id}`, f.base), {
    method: "PATCH",
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disabled.status, 204);
  await refresh.click();
  const unavailable = page.getByRole("checkbox", { name: /Fixture inbox Unavailable/ });
  await unavailable.waitFor();
  assert.ok(await unavailable.isChecked());
  await body.fill("Modified draft");
  assert.ok(await store.isDisabled(), "a changed draft must not bypass target availability");
  await body.fill("First draft");
  assert.ok(await store.isEnabled(), "the unchanged draft must be retryable with the original key");
  await recover(original.id, "Explicit unconfirmed receipt");
  assert.deepEqual(await storedReceipts(), [original]);
});

test("composer treats a successful HTTP response without receipt fields as unconfirmed", { timeout: 25_000 }, async (t) => {
  const { f, page, openComposer, title, body, store, confirmationError, storedReceipts, recover } = await composerFixture(t);
  await openComposer.click();
  await title.fill("Missing receipt fields");
  await body.fill("Keep this draft");
  async function sendWithInvalidReceipt(json, expectedStatus) {
    await page.route(new URL("/api/messages", f.base).href, async (route) => {
      // Let the real worker commit, but give the browser a JSON document that is not a receipt.
      const response = await route.fetch();
      await route.fulfill({ status: response.status(), json });
    }, { times: 1 });
    const posting = requestOf(page, "POST", "/api/messages");
    await store.click();
    const response = await posting;
    assert.equal(response.status(), expectedStatus);
    assert.deepEqual(await response.json(), json);
    await confirmationError.waitFor();
    assert.equal(await body.inputValue(), "Keep this draft");
  }
  await sendWithInvalidReceipt({}, 201);
  const [original] = await storedReceipts();
  assert.ok(original);
  assert.equal(original.deliveries, 1);
  await sendWithInvalidReceipt({ message_id: original.id }, 200);
  await sendWithInvalidReceipt({ message_id: " ", duplicate: true }, 200);
  await recover(original.id, "Missing receipt fields");
  assert.deepEqual(await storedReceipts(), [original]);
});
