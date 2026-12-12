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

async function fixture(t, { authMisconfigured = false } = {}) {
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
    providerCalls.push({ message, topic, title, priority, authorization: request.headers.get("authorization") });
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
          HERALD_INGEST_TOKEN: { type: "text", value: authMisconfigured ? admin : ingest },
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
const screenshotDirectory = process.env.HERALD_BROWSER_SCREENSHOTS;

async function checkLayout(page, name) {
  await page.evaluate(() => document.fonts.ready);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth &&
    [...document.querySelectorAll("dialog[open]")].every((dialog) => dialog.scrollWidth <= dialog.clientWidth)),
  `${name} must fit without horizontal scrolling`);
  if (screenshotDirectory) {
    await page.screenshot({ path: join(screenshotDirectory, `herald-${name}-${page.viewportSize().width}.png`), animations: "disabled" });
  }
}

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
  const appearance = page.getByLabel("Appearance");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator('html[data-theme="dark"]').waitFor();
  await appearance.selectOption("light");
  await page.reload();
  await login(page).waitFor();
  assert.equal(await appearance.inputValue(), "light");
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  await appearance.selectOption("system");
  await page.locator('html[data-theme="dark"]').waitFor();
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator('html[data-theme="light"]').waitFor();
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

  // The ingest token is valid elsewhere but not here; the login explains what to check.
  await page.getByLabel("Management token", { exact: true }).fill(f.ingest);
  const refused = requestOf(page, "GET", "/api/session");
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  assert.equal((await refused).status(), 401);
  const loginAlert = page.getByRole("alert").filter({ hasText: /management token wasn’t accepted/ });
  await loginAlert.waitFor();
  assert.doesNotMatch(await loginAlert.textContent(), /invalid_token/);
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
  // The topic pattern must compile under the v flag browsers use; otherwise it is ignored.
  const topicField = form.getByLabel("Topic");
  await topicField.fill("two words");
  assert.equal(await topicField.evaluate((input) => input.validity.patternMismatch), true);
  await topicField.fill("a".repeat(65));
  assert.equal(await topicField.evaluate((input) => input.validity.patternMismatch), true);
  // A copied topic URL would publish raw JSON to that topic, so the Worker rejects it with a field reason.
  await form.getByLabel("Server URL").fill(`https://${providerHost}/browser-tests`);
  await topicField.fill("browser-tests");
  await form.getByRole("checkbox", { name: "Fallback default target" }).check();
  const copiedTopicUrl = requestOf(page, "POST", "/api/targets");
  await form.getByRole("button", { name: "Create target", exact: true }).click();
  assert.equal((await copiedTopicUrl).status(), 422);
  await form.getByRole("alert").getByText(/server URL ends with the topic/).waitFor();
  await form.getByLabel("Server URL").fill(`https://${providerHost}/notify`);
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
      name: target.name, kind: target.kind, is_default: true, revision: target.revision,
      config: { ...target.config, topic: "browser-tests-updated" },
    }),
  });
  assert.equal(revised.status, 200);
  const { revision: newerRevision } = await revised.json();
  assert.ok(await inboxTarget.getByText("browser-tests", { exact: true }).isVisible());
  f.dnsStatus = 2;
  await inboxTarget.getByRole("button", { name: "Disable Fixture inbox" }).click();
  // It is the only enabled default, so unmatched automatic receipts would be rejected.
  const disableDialog = page.getByRole("dialog", { name: "Disable delivery target?" });
  await disableDialog.getByText(/only enabled default target/).waitFor();
  const staleDisable = requestOf(page, "PATCH", targetPath);
  await disableDialog.getByRole("button", { name: "Disable target", exact: true }).click();
  assert.equal((await staleDisable).status(), 409);
  await page.getByRole("alert").getByText(/This target changed before its availability was saved/).waitFor();
  assert.ok(await inboxTarget.getByText("Enabled", { exact: true }).isVisible());
  await inboxTarget.getByRole("button", { name: "Disable Fixture inbox" }).click();
  const disabling = requestOf(page, "PATCH", targetPath);
  await disableDialog.getByRole("button", { name: "Disable target", exact: true }).click();
  const disabled = await disabling;
  await inboxTarget.getByText("Disabled", { exact: true }).waitFor();
  await page.getByRole("status").filter({ hasText: /match no rule are rejected/ }).waitFor();
  assert.ok(await inboxTarget.getByText("browser-tests-updated", { exact: true }).isVisible(),
    "disabling from a stale list must preserve the newer topic");
  assert.equal(disabled.status(), 204);
  assert.equal(disabled.request().method(), "PATCH");
  assert.deepEqual(disabled.request().postDataJSON(), { enabled: false, revision: newerRevision });
  const enableDenied = requestOf(page, "PATCH", targetPath);
  await inboxTarget.getByRole("button", { name: "Enable Fixture inbox" }).click();
  assert.equal((await enableDenied).status(), 422);
  await page.getByRole("alert").getByText(/Couldn’t enable this target\. Herald couldn’t confirm that the server URL’s domain resolves only to public addresses/).waitFor();
  assert.ok(await inboxTarget.getByText("Disabled", { exact: true }).isVisible());
  f.dnsStatus = 0;
  const enabling = requestOf(page, "PATCH", targetPath);
  await inboxTarget.getByRole("button", { name: "Enable Fixture inbox" }).click();
  const enabled = await enabling;
  assert.equal(enabled.status(), 204);
  assert.deepEqual(enabled.request().postDataJSON(), { enabled: true, revision: newerRevision + 1 });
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

  // Another enabled default keeps unmatched fallback working, so only the saved rule
  // can make disabling the inbox reject messages.
  const spare = await fetch(new URL("/api/targets", f.base), {
    method: "POST",
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Spare default", kind: "ntfy", is_default: true,
      config: { server_base_url: `https://${providerHost}/notify`, topic: "spare" },
    }),
  });
  assert.equal(spare.status, 201);
  const withSpare = requestOf(page, "GET", "/api/targets");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  assert.equal((await withSpare).status(), 200);
  await page.getByRole("heading", { name: "Spare default", exact: true }).waitFor();

  // Disable names the rule, and Keep enabled or an abandoned edit changes nothing.
  const availabilityWrites = [];
  const recordWrite = (request) => {
    if (new URL(request.url()).pathname === targetPath && request.method() !== "GET") availabilityWrites.push(request.method());
  };
  page.on("request", recordWrite);
  await inboxTarget.getByRole("button", { name: "Disable Fixture inbox" }).click();
  await disableDialog.getByText(ruleId, { exact: true }).waitFor();
  assert.match(await disableDialog.textContent(), /matches one of these rules is rejected and not stored/);
  assert.doesNotMatch(await disableDialog.textContent(), /only enabled default target/);
  await disableDialog.getByRole("button", { name: "Keep enabled", exact: true }).click();
  await disableDialog.waitFor({ state: "detached" });
  await inboxTarget.getByRole("button", { name: "Edit Fixture inbox" }).click();
  const editor = page.getByRole("dialog", { name: "Edit target" });
  await editor.getByRole("checkbox", { name: "Enabled for new messages" }).uncheck();
  await editor.getByRole("status").getByText(ruleId, { exact: true }).waitFor();
  await editor.getByRole("button", { name: "Cancel", exact: true }).click();
  await editor.waitFor({ state: "detached" });
  page.off("request", recordWrite);
  assert.deepEqual(availabilityWrites, []);
  assert.ok(await inboxTarget.getByText("Enabled", { exact: true }).isVisible());

  // Confirming warns, and the rule editor flags the rule until the target is enabled again.
  await inboxTarget.getByRole("button", { name: "Disable Fixture inbox" }).click();
  const ruleDisable = requestOf(page, "PATCH", targetPath);
  await disableDialog.getByRole("button", { name: "Disable target", exact: true }).click();
  assert.equal((await ruleDisable).status(), 204);
  await page.getByRole("status").filter({ hasText: /match the enabled rule selecting it are rejected/ }).waitFor();
  const ruleWarning = rule.getByRole("status").filter({ hasText: /selects a disabled or unsupported target/ });
  await ruleWarning.waitFor();
  const ruleEnable = requestOf(page, "PATCH", targetPath);
  await inboxTarget.getByRole("button", { name: "Enable Fixture inbox" }).click();
  assert.equal((await ruleEnable).status(), 204);
  await inboxTarget.getByText("Enabled", { exact: true }).waitFor();
  await ruleWarning.waitFor({ state: "detached" });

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
  await detail.getByRole("article").locator(".delivery-error")
    .filter({ hasText: /^Last attempt: The provider reported a server error \(HTTP 500\)\. http_500$/ }).waitFor();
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
  assert.deepEqual(f.providerCalls[0], { title, message: body, topic: "browser-tests-updated", priority: 4, authorization: null });
  const failureReason = detail.getByRole("article").locator(".delivery-error");
  await failureReason.filter({ hasText: /^The provider reported a server error \(HTTP 500\)\. http_500$/ }).waitFor();
  assert.equal(await failureReason.locator("code").textContent(), "http_500");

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
  // Select the second row, so a reset to the auto-selected first row would show.
  await earlierFailed.click();
  await detail.getByRole("heading", { name: "Earlier failed receipt", exact: true }).waitFor();
  // Fixing a target and coming back keeps the failed filter and the open receipt.
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  await page.getByRole("heading", { name: "Delivery targets", exact: true }).waitFor();
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await detail.getByRole("heading", { name: "Earlier failed receipt", exact: true }).waitFor();
  assert.equal(await showFailed.getAttribute("aria-pressed"), "true");
  assert.equal(await earlierFailed.getAttribute("aria-pressed"), "true");
  await currentReceipt.click();
  await detail.getByRole("heading", { name: title, exact: true }).waitFor();
  const retry = requestOf(page, "POST", `/api/deliveries/${persisted.id}/retry`);
  await detail.getByRole("button", { name: "Retry failed delivery" }).focus();
  await page.keyboard.press("Enter");
  assert.equal((await retry).status(), 200);
  await detail.getByRole("article").getByText("Queued", { exact: true }).waitFor();
  // The button is gone, so keyboard focus moves to its delivery instead of the page.
  assert.equal(await page.evaluate(() => document.activeElement?.id), `delivery-${persisted.id}`);
  await failureReason.filter({ hasText: /^Previous attempt: The provider reported a server error/ }).waitFor();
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
  t.diagnostic("Disabling the only default, or a rule-selected target while another default existed, required confirmation naming the consequence; Keep enabled and the editor warning sent no write; the rule editor flagged the disabled selection.");
  t.diagnostic("Open detail advanced from 1 to 2 attempts while the history row stayed Retry scheduled.");
  t.diagnostic("Failed deliveries found an older receipt from page one; changing filters reset paging; after retry, open detail updated from Queued to Delivered while the receipt stayed out of filtered history.");
  t.diagnostic("Controlled provider returned 5 failures, followed by one successful retry; cleanup removed 1 and preserved unfinished records; Worker 401 cleared the session.");
});

async function composerFixture(t, { fakeClock = false } = {}) {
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
  if (fakeClock) await page.clock.install();
  const resourcesLoaded = Promise.all([requestOf(page, "GET", "/api/targets"), requestOf(page, "GET", "/api/settings")]);
  await page.goto(f.base.href);
  await resourcesLoaded;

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

test("selected failed deliveries can be requeued across receipts without sending immediately", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  await page.setViewportSize({ width: 390, height: 480 });
  const sameNamedTarget = await fetch(new URL("/api/targets", f.base), {
    method: "POST",
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: target.name, kind: target.kind, config: { ...target.config, topic: "same-name-target" },
    }),
  });
  assert.equal(sameNamedTarget.status, 201);
  const { id: twinTargetId } = await sameNamedTarget.json();
  const targetIds = [[target.id], [target.id, twinTargetId], [target.id]];
  const sharedTitle = "Shared batch receipt";
  const bodies = ["First batch receipt", "Second batch receipt", "Retired target receipt"];
  const ids = await Promise.all(bodies.map(async (body, index) => {
    const response = await fetch(new URL("/api/ingest", f.base), {
      method: "POST",
      headers: { authorization: `Bearer ${f.ingest}`, "content-type": "application/json" },
      body: JSON.stringify({ body, title: sharedTitle, target_ids: targetIds[index] }),
    });
    assert.equal(response.status, 201);
    const { message_id } = await response.json();
    return message_id;
  }));
  await f.db.batch([
    f.db.prepare(`UPDATE deliveries SET status = 'failed', attempts = 3, cycle_attempts = 3,
      last_error = 'http_500', completed_at = ?1`).bind(f.now),
    f.db.prepare("UPDATE deliveries SET target_id = NULL, last_error = 'payload_too_large' WHERE message_id = ?1").bind(ids[2]),
  ]);
  const selectedByReceipt = await Promise.all(ids.slice(0, 2).map((id, index) =>
    Promise.all(targetIds[index].map((targetId) =>
      f.db.prepare("SELECT id FROM deliveries WHERE message_id = ?1 AND target_id = ?2").bind(id, targetId).first("id"),
    )),
  ));
  const [requeuedId, ...skippedIds] = selectedByReceipt.flat();

  const failed = requestOf(page, "GET", "/api/messages", (url) => url.searchParams.get("delivery_status") === "failed");
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  assert.equal((await failed).status(), 200);
  const history = page.getByRole("region", { name: "Message history", exact: true });
  const select = detail.getByRole("checkbox", { name: "Select for batch retry" });
  for (const [index, body] of bodies.slice(0, 2).entries()) {
    await history.getByRole("button", { name: new RegExp(body) }).click();
    await detail.locator(".message-body").filter({ hasText: body }).waitFor();
    if (targetIds[index].length > 1) {
      for (const targetId of targetIds[index]) {
        assert.ok(await detail.getByText(targetId, { exact: true }).isVisible(),
          "the stored target IDs distinguish same-named deliveries even when the target list is stale");
      }
    }
    for (const id of selectedByReceipt[index]) {
      await select.and(page.locator(`[aria-describedby="delivery-${id}"]`)).check();
    }
    await detail.getByRole("button", { name: "Back to messages", exact: true }).click();
  }
  await page.getByText("3 failed deliveries selected", { exact: true }).waitFor();
  await history.getByRole("button", { name: new RegExp(bodies[2]) }).click();
  await detail.getByText("This target no longer exists. This delivery can’t be retried.").waitFor();
  await detail.getByText(/The message is too large for this provider/).waitFor();
  assert.equal(await select.count(), 0);
  assert.equal(await detail.getByRole("button", { name: "Retry failed delivery" }).count(), 0);
  assert.equal(await detail.getByRole("button", { name: "Edit target" }).count(), 0);

  // Another session requeues the same receipt's two same-named targets first.
  for (const id of skippedIds) {
    const alreadyRequeued = await fetch(new URL(`/api/deliveries/${id}/retry`, f.base), {
      method: "POST",
      headers: { authorization: `Bearer ${f.admin}` },
    });
    assert.equal(alreadyRequeued.status, 200);
    assert.equal((await alreadyRequeued.json()).status, "pending");
  }
  const retried = requestOf(page, "POST", "/api/deliveries/retry");
  await page.getByRole("button", { name: "Retry selected deliveries", exact: true }).click();
  const response = await retried;
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { delivery_ids: [requeuedId, ...skippedIds] });
  assert.deepEqual(await response.json(), {
    results: [
      { delivery_id: requeuedId, status: "requeued" },
      ...skippedIds.map((id) => ({ delivery_id: id, status: "skipped", reason: "only_failed_deliveries_can_retry" })),
    ],
  });
  const outcome = page.locator(".retry-outcome");
  await outcome.getByText("1 failed delivery queued for another attempt. This is not yet a successful delivery.").waitFor();
  assert.equal(await outcome.getByRole("listitem").getByText(/This delivery is no longer failed/).count(), 2);
  for (const id of [...skippedIds, skippedIds[1]]) {
    await outcome.getByRole("button", { name: `Open delivery ${id}`, exact: true }).click();
    await detail.locator(".message-body").filter({ hasText: bodies[1] }).waitFor();
    const focused = detail.locator(`[id="delivery-${id}"]:focus`);
    await focused.waitFor();
    assert.ok(await focused.evaluate((element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return top >= 0 && bottom <= window.innerHeight;
    }), "the selected delivery heading is in the viewport");
  }
  await detail.getByRole("button", { name: "Back to messages", exact: true }).click();
  await history.getByRole("button", { name: /First batch receipt/ }).waitFor({ state: "hidden" });
  await history.getByRole("button", { name: /Second batch receipt/ }).waitFor({ state: "hidden" });
  assert.ok(await history.getByRole("button", { name: /Retired target receipt/ }).isVisible());
  assert.deepEqual(f.providerCalls, []);
});

test("names that render alike remain distinguishable in choices and recorded deliveries", { timeout: 25_000 }, async (t) => {
  const { f, target, page, openComposer, body, store, detail } = await composerFixture(t);
  const created = await fetch(new URL("/api/targets", f.base), {
    method: "POST", headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "Fixture  inbox ", kind: target.kind, is_default: true,
      config: { ...target.config, topic: "other-topic" } }),
  });
  assert.equal(created.status, 201);
  const twin = await created.json();
  const loaded = requestOf(page, "GET", "/api/targets");
  await openComposer.click();
  await loaded;
  await body.fill("Choose both");
  await page.getByRole("radio", { name: "Choose specific targets" }).check();
  const choices = page.getByRole("checkbox", { name: /Fixture inbox/ });
  await choices.nth(1).waitFor();
  assert.equal(await page.getByRole("checkbox", { name: /other-topic/ }).count(), 1);
  await page.getByRole("checkbox", { name: /other-topic/ }).check();
  await page.getByRole("checkbox", { name: /browser-tests/ }).check();
  const accepted = requestOf(page, "POST", "/api/messages");
  await store.click();
  assert.deepEqual((await accepted).request().postDataJSON().target_ids, [target.id, twin.id].sort());
  for (const id of [target.id, twin.id]) await detail.getByText(id, { exact: true }).waitFor();
});

test("identical public destinations with spaced paths keep their distinguishing IDs", { timeout: 25_000 }, async (t) => {
  const { f, target, page, openComposer } = await composerFixture(t);
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const response = await fetch(new URL("/api/targets", f.base), {
      method: "POST", headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Team", kind: "ntfy", config: {
        ...target.config, server_base_url: `https://${providerHost}/team  alerts`, access_token: randomBytes(16).toString("hex"),
      } }),
    });
    assert.equal(response.status, 201);
    ids.push((await response.json()).id);
  }
  await openComposer.click();
  await page.getByRole("radio", { name: "Choose specific targets" }).check();
  const choices = page.getByRole("checkbox", { name: /Team/ });
  await choices.nth(1).waitFor();
  for (const id of ids) assert.equal(await page.getByRole("checkbox", { name: new RegExp(id) }).count(), 1);
});

test("same-named destinations stay distinct through selection, repair and scheduled retry", { timeout: 30_000 }, async (t) => {
  const { f, target, page, navigation, detail, openComposer, body, store, storedReceipts } = await composerFixture(t);
  const headers = { authorization: `Bearer ${f.admin}`, "content-type": "application/json" };
  const twinInput = {
    name: target.name, kind: target.kind, is_default: true, config: { ...target.config, topic: "other-team" },
  };
  const created = await fetch(new URL("/api/targets", f.base), { method: "POST", headers, body: JSON.stringify(twinInput) });
  assert.equal(created.status, 201);
  const twin = await created.json();
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  await page.getByText("other-team", { exact: true }).waitFor();
  await page.getByRole("button", { name: /Delete Fixture inbox.*other-team/ }).click();
  const confirmation = page.getByRole("dialog", { name: "Delete delivery target?" });
  await confirmation.getByText(/other-team/).waitFor();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  const rule = page.getByRole("region", { name: "Rule 1", exact: true });
  const original = rule.getByRole("checkbox", { name: /Fixture inbox.*browser-tests/ });
  assert.equal(await original.count(), 1, "same-named rule choices must identify their destinations");
  await original.check();
  await checkLayout(page, "rule-choices");
  const saved = requestOf(page, "PUT", "/api/routing");
  await page.getByRole("button", { name: "Save all rules" }).click();
  assert.deepEqual((await (await saved).json()).rules[0].target_ids, [target.id]);

  await openComposer.click();
  await body.fill("Repair the chosen destination");
  await page.getByLabel("Priority", { exact: true }).selectOption("5");
  await page.getByRole("radio", { name: "Choose specific targets" }).check();
  await page.getByRole("checkbox", { name: /Fixture inbox.*other-team/ }).check();
  await checkLayout(page, "send-choices");
  const sent = requestOf(page, "POST", "/api/messages");
  await store.click();
  const receipt = await sent;
  assert.equal(receipt.status(), 201);
  assert.deepEqual(receipt.request().postDataJSON().target_ids, [twin.id]);
  const { message_id } = await receipt.json();
  await detail.getByText("Selection: Explicit targets").waitFor();
  for (let i = 0; i < 5; i++) {
    await f.scheduled();
    f.advance(60);
  }
  assert.deepEqual(f.providerCalls.map(({ topic }) => topic), Array(5).fill("other-team"));
  await detail.getByRole("button", { name: "Back to messages" }).click();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("button", { name: /Repair the chosen destination/ }).click();
  const selection = detail.getByRole("checkbox", { name: "Select for batch retry" });
  await selection.check();
  await checkLayout(page, "repair");
  const path = `/api/targets/${twin.id}`;
  const rename = await fetch(new URL(path, f.base), {
    method: "PUT", headers, body: JSON.stringify({ ...twinInput, name: "Renamed elsewhere", revision: twin.revision }),
  });
  assert.equal(rename.status, 200);
  const edit = detail.getByRole("button", { name: "Edit target", exact: true });
  await edit.click();
  const editor = page.getByRole("dialog", { name: "Edit target" });
  assert.equal(await editor.getByLabel("Target name").inputValue(), "Renamed elsewhere");
  assert.equal(await editor.getByLabel("Topic").inputValue(), "other-team");
  await editor.getByLabel("Topic").fill("corrected-team");
  await editor.getByText(/next attempt/i).waitFor();
  await editor.getByRole("checkbox", { name: "Enabled for new messages" }).uncheck();
  await checkLayout(page, "edit-connection");
  const update = requestOf(page, "PUT", path);
  await editor.getByRole("button", { name: "Save target" }).click();
  assert.equal((await update).status(), 200);
  await editor.waitFor({ state: "detached" });
  assert.ok(await selection.isChecked());
  assert.ok(await detail.getByRole("heading", { name: target.name }).isVisible(), "history retains the original target name");
  const job = () => f.db.prepare("SELECT id, target_id, status, attempts FROM deliveries WHERE message_id = ?").bind(message_id).first();
  const failed = await job();
  assert.equal(failed.target_id, twin.id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.attempts, 5);
  const retry = requestOf(page, "POST", `/api/deliveries/${failed.id}/retry`);
  await detail.getByRole("button", { name: "Retry failed delivery" }).click();
  assert.equal((await retry).status(), 200);
  assert.deepEqual(await job(), { ...failed, status: "pending" });
  assert.equal(f.providerCalls.length, 5);
  f.providerStatus = 204;
  await f.scheduled();
  assert.deepEqual(await job(), { ...failed, status: "sent", attempts: 6 });
  assert.equal(f.providerCalls.length, 6);
  assert.equal(f.providerCalls.at(-1).topic, "corrected-team");
  assert.deepEqual(await storedReceipts(), [{ id: message_id, body: "Repair the chosen destination", deliveries: 1 }]);
  await detail.getByText("Sent", { exact: true }).waitFor();
  assert.equal(await edit.count(), 0);
  await detail.getByRole("button", { name: "Back to messages" }).click();
  await page.getByRole("heading", { name: "No failed deliveries" }).waitFor();
});

test("a copied legacy address can be repaired in place without selecting or enabling it", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation, detail, openComposer, storedReceipts } = await composerFixture(t);
  const send = () => fetch(new URL("/api/ingest", f.base), {
    method: "POST",
    headers: { authorization: `Bearer ${f.ingest}`, "content-type": "application/json" },
    body: JSON.stringify({ body: "Legacy delivery", target_ids: [target.id] }),
  });
  const accepted = await send();
  assert.equal(accepted.status, 201);
  const { message_id } = await accepted.json();
  const old = await f.encrypted({ ...target.config, server_base_url: `https://${providerHost}/%62rowser-tests` });
  await f.db.prepare("UPDATE targets SET config_encrypted = ?, egress_policy = 0, enabled = 0 WHERE id = ?").bind(old, target.id).run();
  await f.scheduled();
  assert.equal(f.providerCalls.length, 0);
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  await page.getByText("Unsupported target", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Enable Fixture inbox" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Edit Fixture inbox" }).count(), 1);
  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  assert.equal(await page.getByRole("checkbox", { name: /Fixture inbox/ }).count(), 0);
  await page.getByRole("button", { name: "Remove rule 1" }).click();
  await openComposer.click();
  await page.getByRole("radio", { name: "Choose specific targets" }).check();
  assert.equal(await page.getByRole("checkbox", { name: /Fixture inbox/ }).count(), 0);
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("button", { name: /Legacy delivery/ }).click();
  await detail.getByText("unsupported_target", { exact: true }).waitFor();
  await detail.getByRole("button", { name: "Edit target" }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Server URL").fill(target.config.server_base_url);
  const token = editor.getByLabel("Access token (optional)");
  assert.equal(await token.evaluate((input) => input.validity.valueMissing), true);
  await editor.getByRole("checkbox", { name: /without a token/ }).check();
  const repair = requestOf(page, "PUT", `/api/targets/${target.id}`);
  await editor.getByRole("button", { name: "Save target" }).click();
  assert.equal((await repair).status(), 200);
  assert.equal((await send()).status, 400, "repair does not enable a disabled target");
  const deliveryId = await f.db.prepare("SELECT id FROM deliveries").first("id");
  const retried = requestOf(page, "POST", `/api/deliveries/${deliveryId}/retry`);
  await detail.getByRole("button", { name: "Retry failed delivery" }).click();
  assert.equal((await retried).status(), 200);
  assert.equal(f.providerCalls.length, 0);
  f.providerStatus = 204;
  await f.scheduled();
  assert.deepEqual(f.providerCalls.map(({ topic }) => topic), ["browser-tests"]);
  assert.deepEqual(await f.db.prepare("SELECT target_id, status, attempts FROM deliveries").first(),
    { target_id: target.id, status: "sent", attempts: 2 });
  assert.deepEqual(await storedReceipts(), [{ id: message_id, body: "Legacy delivery", deliveries: 1 }]);
});

test("repairing a hidden Bark address requires a new server and key", { timeout: 25_000 }, async (t) => {
  const { f, page, navigation } = await composerFixture(t);
  const key = randomBytes(16).toString("hex");
  const address = `https://${providerHost}/%${key.charCodeAt(0).toString(16)}${key.slice(1)}`;
  const old = await f.encrypted({ server_base_url: address, device_key: key });
  await f.db.prepare(`INSERT INTO targets (id, name, kind, config_encrypted, is_default, enabled)
    VALUES ('legacy-bark', 'Legacy phone', 'bark', ?, 0, 0)`).bind(old).run();
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  const row = page.getByRole("article").filter({ hasText: "Legacy phone" });
  await row.getByText("Server URL hidden").waitFor();
  assert.ok(!(await row.textContent()).includes(key.slice(1)));
  assert.equal(await row.getByRole("button", { name: /Enable/ }).count(), 0);
  await row.getByRole("button", { name: /Edit/ }).click();
  const editor = page.getByRole("dialog");
  const url = editor.getByLabel("Server URL");
  const device = editor.getByLabel("Device key");
  assert.ok(await url.evaluate((input) => input.validity.valueMissing));
  assert.ok(await device.evaluate((input) => input.validity.valueMissing));
  await url.fill(`https://${providerHost}`);
  await device.fill(randomBytes(16).toString("hex"));
  const saved = requestOf(page, "PUT", "/api/targets/legacy-bark");
  await editor.getByRole("button", { name: "Save target" }).click();
  const response = await saved;
  assert.equal(response.status(), 200);
  assert.deepEqual((await response.json()).config, { server_base_url: `https://${providerHost}` });
  await row.getByRole("button", { name: "Enable Legacy phone" }).waitFor();
  assert.equal(f.providerCalls.length, 0);
});

test("leaving a failed receipt cancels opening its editor; a deleted target cannot be repaired", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  const headers = { authorization: `Bearer ${f.admin}`, "content-type": "application/json" };
  const result = await fetch(new URL("/api/messages", f.base), {
    method: "POST", headers, body: JSON.stringify({ body: "Review target" }),
  });
  assert.equal(result.status, 201);
  await f.db.prepare("UPDATE deliveries SET status = 'failed', attempts = 5, cycle_attempts = 5, completed_at = ?").bind(f.now).run();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  const row = page.getByRole("button", { name: /Review target/ });
  await row.click();
  const held = Promise.withResolvers(), release = Promise.withResolvers(), done = Promise.withResolvers();
  await page.route(new URL("/api/targets", f.base).href, async (route) => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => undefined);
    done.resolve();
  }, { times: 1 });
  const edit = detail.getByRole("button", { name: "Edit target" });
  const retry = detail.getByRole("button", { name: "Retry failed delivery" });
  try {
    await edit.click();
    await held.promise;
    assert.ok(await retry.isDisabled());
    await detail.getByRole("button", { name: "Back to messages" }).click();
    await row.waitFor();
  } finally {
    release.resolve();
  }
  await done.promise;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.getByRole("dialog").count(), 0);
  await row.click();
  await edit.waitFor();
  await detail.getByRole("checkbox", { name: "Select for batch retry" }).check();
  const batch = page.getByRole("button", { name: "Retry selected deliveries" });
  await batch.waitFor();
  const removed = await fetch(new URL(`/api/targets/${target.id}?revision=0`, f.base), { method: "DELETE", headers });
  assert.equal(removed.status, 204);
  await edit.click();
  await detail.getByText(/This delivery can’t be retried/).waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await retry.count(), 0);
  assert.equal(await edit.count(), 0);
  await batch.waitFor({ state: "detached" });
  assert.deepEqual(await f.db.prepare("SELECT target_id, status FROM deliveries").first(), { target_id: null, status: "failed" });
  assert.equal(f.providerCalls.length, 0);
});

test("deletion during repair invalidates the open failed delivery and its batch selection", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  const headers = { authorization: `Bearer ${f.admin}`, "content-type": "application/json" };
  const result = await fetch(new URL("/api/messages", f.base), {
    method: "POST", headers, body: JSON.stringify({ body: "Repair conflict" }),
  });
  assert.equal(result.status, 201);
  await f.db.prepare("UPDATE deliveries SET status = 'failed', attempts = 5, cycle_attempts = 5, completed_at = ?").bind(f.now).run();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("button", { name: /Repair conflict/ }).click();
  await detail.getByRole("checkbox", { name: "Select for batch retry" }).check();
  await detail.getByRole("button", { name: "Edit target" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Topic").fill("corrected");
  const path = `/api/targets/${target.id}`;
  assert.equal((await fetch(new URL(path, f.base), { method: "DELETE", headers })).status, 204);
  // The write's 404 is authoritative even if the subsequent list read fails.
  await page.route(new URL("/api/targets", f.base).href, (route) =>
    route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }), { times: 1 });
  const saved = requestOf(page, "PUT", path);
  await dialog.getByRole("button", { name: "Save target" }).click();
  assert.equal((await saved).status(), 404);
  await dialog.getByText(/This target was deleted/).waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await detail.getByText(/This delivery can’t be retried/).waitFor();
  assert.equal(await detail.getByRole("button", { name: /Edit target|Retry failed/ }).count(), 0);
  await page.getByRole("group", { name: "Batch retry" }).waitFor({ state: "detached" });
  assert.deepEqual(await f.db.prepare("SELECT target_id, status FROM deliveries").first(), { target_id: null, status: "failed" });
});

async function selectBatchAcrossReceipts({ f, target, page, detail }) {
  const headers = { authorization: `Bearer ${f.admin}`, "content-type": "application/json" };
  const created = await fetch(new URL("/api/targets", f.base), {
    method: "POST", headers,
    body: JSON.stringify({ name: target.name, kind: target.kind, config: { ...target.config, topic: "retiring" } }),
  });
  assert.equal(created.status, 201);
  const retiring = await created.json();
  const receipts = [
    { title: "Retiring only", target_ids: [retiring.id] },
    { title: "Both destinations", target_ids: [retiring.id, target.id] },
  ];
  for (const receipt of receipts) {
    const response = await fetch(new URL("/api/messages", f.base), {
      method: "POST", headers, body: JSON.stringify({ ...receipt, body: "x".repeat(4096) }),
    });
    assert.equal(response.status, 201);
  }
  await f.scheduled();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  for (const { title, target_ids } of receipts) {
    await page.getByRole("button", { name: new RegExp(title) }).click();
    const choices = detail.getByRole("checkbox", { name: "Select for batch retry" });
    for (let i = 0; i < target_ids.length; i++) await choices.nth(i).check();
    await detail.getByRole("button", { name: "Back to messages" }).click();
  }
  await page.getByText("3 failed deliveries selected", { exact: true }).waitFor();
  return retiring;
}

test("deleting a target in Targets removes only its batch selections across receipts even if refresh fails", { timeout: 25_000 }, async (t) => {
  const workspace = await composerFixture(t);
  const { f, target, page, navigation } = workspace;
  const retiring = await selectBatchAcrossReceipts(workspace);
  const kept = await f.db.prepare("SELECT id FROM deliveries WHERE target_id = ?").bind(target.id).first("id");
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  await page.getByRole("button", { name: /Delete Fixture inbox.*retiring/ }).click();
  const dialog = page.getByRole("dialog", { name: "Delete delivery target?" });
  await dialog.waitFor();
  await page.route(new URL("/api/targets", f.base).href, (route) =>
    route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }), { times: 1 });
  const removed = requestOf(page, "DELETE", `/api/targets/${retiring.id}`);
  await dialog.getByRole("button", { name: "Delete target" }).click();
  assert.equal((await removed).status(), 204);
  await page.getByRole("alert").filter({ hasText: /Your change was saved/ }).waitFor();

  // Return to the narrow list without opening either receipt to reconcile it.
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await page.getByRole("button", { name: /Retiring only/ }).waitFor();
  const batch = page.getByRole("group", { name: "Batch retry" });
  assert.equal(await batch.getByRole("status").innerText(), "1 failed delivery selected");
  const retried = requestOf(page, "POST", "/api/deliveries/retry");
  await batch.getByRole("button", { name: "Retry selected deliveries" }).click();
  const response = await retried;
  assert.deepEqual(response.request().postDataJSON(), { delivery_ids: [kept] });
  assert.deepEqual(await response.json(), { results: [{ delivery_id: kept, status: "requeued" }] });
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE target_id IS NULL AND status = 'failed'").first("n"), 2);
  assert.equal(f.providerCalls.length, 0);
});

test("the last batch selection survives a blocked deletion but not a confirmed deletion in Targets", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation, detail } = await composerFixture(t);
  await seedOlderHistory(f, target.id);
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  const row = page.getByRole("button", { name: /Earlier failed receipt/ });
  await row.click();
  await detail.getByRole("checkbox", { name: "Select for batch retry" }).check();
  await detail.getByRole("button", { name: "Back to messages" }).click();
  const messages = navigation.getByRole("button", { name: "Messages", exact: true });
  const dialog = page.getByRole("dialog", { name: "Delete delivery target?" });
  const remove = async () => {
    await navigation.getByRole("button", { name: "Targets", exact: true }).click();
    await page.getByRole("button", { name: "Delete Fixture inbox" }).click();
    const response = requestOf(page, "DELETE", `/api/targets/${target.id}`);
    await dialog.getByRole("button", { name: "Delete target" }).click();
    return (await response).status();
  };
  assert.equal(await remove(), 409);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await messages.click();
  await page.getByText("1 failed delivery selected", { exact: true }).waitFor();

  f.providerStatus = 204;
  f.advance(86401);
  await f.scheduled();
  assert.equal(await remove(), 204);
  await page.getByText(/Target deleted\./).waitFor();
  await messages.click();
  await row.waitFor();
  assert.equal(await page.getByRole("group", { name: "Batch retry" }).count(), 0);
  await row.click();
  await detail.getByText(/This delivery can’t be retried/).waitFor();
});

async function deleteTargetElsewhere(f, target) {
  const deleted = await fetch(new URL(`/api/targets/${target.id}`, f.base), {
    method: "DELETE", headers: { authorization: `Bearer ${f.admin}` },
  });
  assert.equal(deleted.status, 204);
}

test("only a fresh target list can invalidate a batch selection after deletion elsewhere", { timeout: 25_000 }, async (t) => {
  const workspace = await composerFixture(t);
  const { f, page, navigation } = workspace;
  const targets = navigation.getByRole("button", { name: "Targets", exact: true });
  const messages = navigation.getByRole("button", { name: "Messages", exact: true });
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(new URL("/api/targets", f.base).href, async (route) => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const delayed = requestOf(page, "GET", "/api/targets");
  let retiring;
  try {
    await targets.click();
    await held.promise;
    await messages.click();
    retiring = await selectBatchAcrossReceipts(workspace);
    await navigation.getByRole("button", { name: "Connection" }).click();
  } finally {
    release.resolve();
  }
  await (await delayed).finished();
  await messages.click();
  const count = page.getByRole("group", { name: "Batch retry" }).getByRole("status");
  assert.equal(await count.innerText(), "3 failed deliveries selected", "the delayed list predates the new target");

  await deleteTargetElsewhere(f, retiring);
  const refreshed = requestOf(page, "GET", "/api/targets");
  await targets.click();
  await (await refreshed).finished();
  await messages.click();
  await page.getByRole("button", { name: /Retiring only/ }).waitFor();
  assert.equal(await count.innerText(), "1 failed delivery selected");
});

test("a target refresh completing back in Messages prevents reselecting a deleted target", { timeout: 25_000 }, async (t) => {
  const workspace = await composerFixture(t);
  const { f, page, navigation, detail } = workspace;
  const retiring = await selectBatchAcrossReceipts(workspace);
  await page.getByRole("button", { name: /Both destinations/ }).click();
  const choices = detail.getByRole("checkbox", { name: "Select for batch retry" });
  await choices.nth(1).waitFor();
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(new URL("/api/targets", f.base).href, async (route) => {
    held.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  try {
    await navigation.getByRole("button", { name: "Targets", exact: true }).click();
    await held.promise;
    await navigation.getByRole("button", { name: "Messages", exact: true }).click();
    await choices.nth(1).waitFor();
    await deleteTargetElsewhere(f, retiring);
  } finally {
    release.resolve();
  }
  await page.getByText("1 failed delivery selected", { exact: true }).waitFor();
  assert.equal(await choices.count(), 1, "the deleted target must not be selectable again");
  assert.ok(await choices.isChecked());
  await detail.getByText(/This delivery can’t be retried/).waitFor();
});

test("a deleted target on a reopened receipt invalidates its selections on other receipts", { timeout: 25_000 }, async (t) => {
  const workspace = await composerFixture(t);
  const { f, page, navigation, detail } = workspace;
  const retiring = await selectBatchAcrossReceipts(workspace);
  await page.getByRole("button", { name: /Retiring only/ }).click();
  await detail.getByRole("checkbox", { name: "Select for batch retry" }).waitFor();
  await navigation.getByRole("button", { name: "Connection" }).click();
  await deleteTargetElsewhere(f, retiring);
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await detail.getByText(/This delivery can’t be retried/).waitFor();
  await detail.getByRole("button", { name: "Back to messages" }).click();
  const batch = page.getByRole("group", { name: "Batch retry" });
  assert.equal(await batch.getByRole("status").innerText(), "1 failed delivery selected");
});

test("an older zero-failure summary cannot clear a later selection", { timeout: 25_000 }, async (t) => {
  const { f, page, detail } = await composerFixture(t);
  const result = await fetch(new URL("/api/messages", f.base), {
    method: "POST", headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({ title: "Later failure", body: "x".repeat(4096) }),
  });
  assert.equal(result.status, 201);
  const refresh = page.getByRole("button", { name: "Refresh messages", exact: true });
  await refresh.click();
  const row = page.getByRole("button", { name: /Later failure.*Queued/ });
  await row.waitFor();
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(/\/api\/messages\?/, async (route) => {
    const response = await route.fetch();
    held.resolve((await response.json()).messages[0].delivery_counts.failed);
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  const select = detail.getByRole("checkbox", { name: "Select for batch retry" });
  try {
    await refresh.click();
    assert.equal(await held.promise, 0);
    await f.scheduled();
    await row.click();
    await select.check();
  } finally {
    release.resolve();
  }
  await detail.getByRole("button", { name: "Back to messages" }).click();
  await page.waitForFunction(() => !document.querySelector(".refresh-button").disabled);
  assert.equal(await page.getByRole("group", { name: "Batch retry" }).count(), 1);
});

test("a lost batch response on the list removes selections confirmed queued by fresh summaries", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  await seedOlderHistory(f, target.id);
  await f.db.prepare("UPDATE deliveries SET status = 'failed', attempts = 5, cycle_attempts = 5, completed_at = ? WHERE status = 'pending'").bind(f.now).run();
  await page.getByRole("button", { name: "Refresh messages", exact: true }).click();
  for (const title of [/Earlier failed receipt/, /Earlier pending receipt/]) {
    await page.getByRole("button", { name: title }).click();
    await detail.getByRole("checkbox", { name: "Select for batch retry" }).check();
    await detail.getByRole("button", { name: "Back to messages" }).click();
  }
  await page.route(new URL("/api/deliveries/retry", f.base).href, async (route) => {
    assert.equal((await route.fetch()).status(), 200);
    await route.abort("connectionreset");
  }, { times: 1 });
  await page.getByRole("button", { name: "Retry selected deliveries" }).click();
  await page.getByRole("alert").filter({ hasText: /confirm.*retry/i }).waitFor();
  await page.getByRole("button", { name: /Earlier failed receipt.*Queued/ }).waitFor();
  await page.getByRole("button", { name: /Earlier pending receipt.*Queued/ }).waitFor();
  await page.getByRole("group", { name: "Batch retry" }).waitFor({ state: "detached" });
  assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE status = 'pending'").first("n"), 2);
});

test("a lost batch response reconciles the open delivery without repeating the write", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  await seedOlderHistory(f, target.id);
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("button", { name: /Earlier failed receipt/ }).click();
  await detail.getByRole("checkbox", { name: "Select for batch retry" }).check();
  const batch = page.getByRole("button", { name: "Retry selected deliveries" });
  let writes = 0;
  await page.route(new URL("/api/deliveries/retry", f.base).href, async (route) => {
    writes++;
    const response = await route.fetch();
    assert.equal(response.status(), 200);
    await route.abort("connectionreset");
  });
  await batch.click();
  await page.getByRole("alert").filter({ hasText: /confirm.*retry/i }).waitFor();
  await detail.getByRole("article").getByText("Queued", { exact: true }).waitFor();
  await batch.waitFor({ state: "detached" });
  assert.equal(await page.locator(".retry-outcome").count(), 0, "a lost response is not a confirmed outcome");
  assert.equal(writes, 1);
  assert.equal(f.providerCalls.length, 0);
  f.providerStatus = 204;
  await f.scheduled();
  assert.deepEqual(f.providerCalls.map(({ message }) => message), ["Earlier failed receipt"]);
  assert.equal(await f.db.prepare("SELECT status FROM deliveries WHERE id = ?").bind(historyId(0)).first("status"), "sent");
});

test("a confirmed repair allows retry even if refreshing the target list fails", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  await seedOlderHistory(f, target.id);
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("button", { name: /Earlier failed receipt/ }).click();
  const edit = detail.getByRole("button", { name: "Edit target" });
  await edit.click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Topic").fill("after-repair");
  await page.route(new URL("/api/targets", f.base).href, (route) =>
    route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }), { times: 1 });
  const saved = requestOf(page, "PUT", `/api/targets/${target.id}`);
  await dialog.getByRole("button", { name: "Save target" }).click();
  assert.equal((await saved).status(), 200);
  await page.getByRole("alert").filter({ hasText: /Your change was saved/ }).waitFor();
  assert.equal(await edit.getAttribute("aria-disabled"), "true");
  const retry = detail.getByRole("button", { name: "Retry failed delivery" });
  assert.ok(await retry.isEnabled());
  const retried = requestOf(page, "POST", `/api/deliveries/${historyId(0)}/retry`);
  await retry.click();
  assert.equal((await retried).status(), 200);
  assert.equal(f.providerCalls.length, 0);
  f.providerStatus = 204;
  await f.scheduled();
  assert.deepEqual(f.providerCalls.map(({ topic }) => topic), ["after-repair"]);
});

test("a batch started on the list updates a receipt opened before confirmation", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  await seedOlderHistory(f, target.id);
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  const row = page.getByRole("button", { name: /Earlier failed receipt/ });
  await row.click();
  await detail.getByRole("checkbox", { name: "Select for batch retry" }).check();
  await detail.getByRole("button", { name: "Back to messages" }).click();
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(new URL("/api/deliveries/retry", f.base).href, async (route) => {
    held.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await page.getByRole("button", { name: "Retry selected deliveries" }).click();
    await held.promise;
    await row.click();
    await detail.getByRole("article").getByText("Failed", { exact: true }).waitFor();
    await page.route(new URL(`/api/messages/${historyId(0)}`, f.base).href, (route) =>
      route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }));
  } finally {
    release.resolve();
  }
  await detail.getByRole("alert").waitFor();
  assert.equal(await f.db.prepare("SELECT status FROM deliveries WHERE id = ?").bind(historyId(0)).first("status"), "pending");
  assert.equal(await detail.getByRole("button", { name: "Retry failed delivery" }).count(), 0);
  await detail.getByRole("article").getByText("Queued", { exact: true }).waitFor();
});

async function retryDeletedTarget(t, batch) {
  const { f, target, page, detail } = await composerFixture(t);
  const headers = { authorization: `Bearer ${f.admin}`, "content-type": "application/json" };
  const response = await fetch(new URL("/api/messages", f.base), {
    method: "POST", headers, body: JSON.stringify({ title: "Removed destination", body: "x".repeat(4096) }),
  });
  const { message_id } = await response.json();
  await f.scheduled();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("button", { name: /Removed destination/ }).click();
  const retry = detail.getByRole("button", { name: "Retry failed delivery" });
  await retry.waitFor();
  await detail.getByRole("checkbox", { name: "Select for batch retry" }).check();
  assert.equal((await fetch(new URL(`/api/targets/${target.id}?revision=0`, f.base), { method: "DELETE", headers })).status, 204);
  await page.route(new URL(`/api/messages/${message_id}`, f.base).href, (route) =>
    route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }));
  if (batch) {
    await page.getByRole("button", { name: "Retry selected deliveries" }).click();
    await page.locator(".retry-outcome").getByText(/target no longer exists/).waitFor();
  } else {
    await retry.click();
    await page.getByRole("alert").filter({ hasText: /target no longer exists/ }).waitFor();
  }
  await detail.getByRole("alert").waitFor();
  assert.equal(await detail.getByRole("button", { name: /Edit target|Retry failed delivery/ }).count(), 0);
  assert.equal(await detail.getByRole("checkbox").count(), 0);
  await detail.getByText(/This delivery can’t be retried/).waitFor();
  assert.equal(await page.getByRole("group", { name: "Batch retry" }).count(), 0);
  assert.equal(f.providerCalls.length, 0);
}

test("a retry rejection for a deleted target overrides stale detail even when refresh fails", { timeout: 25_000 },
  (t) => retryDeletedTarget(t, false));
test("a batch skip for a deleted target overrides stale detail even when refresh fails", { timeout: 25_000 },
  (t) => retryDeletedTarget(t, true));

test("a delayed retry confirmation cannot overwrite a newer terminal attempt", { timeout: 25_000 }, async (t) => {
  const { f, page, detail } = await composerFixture(t);
  await page.setViewportSize({ width: 1440, height: 900 });
  const result = await fetch(new URL("/api/messages", f.base), {
    method: "POST", headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({ body: "x".repeat(4096) }),
  });
  const { message_id } = await result.json();
  await f.scheduled();
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await detail.getByText(/^1 attempt · Completed/).waitFor();
  const id = await f.db.prepare("SELECT id FROM deliveries").first("id");
  const held = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(new URL(`/api/deliveries/${id}/retry`, f.base).href, async (route) => {
    const response = await route.fetch();
    held.resolve(response.status());
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await detail.getByRole("button", { name: "Retry failed delivery" }).click();
    assert.equal(await held.promise, 200);
    await f.scheduled();
    await page.getByRole("button", { name: "Refresh messages", exact: true }).click();
    await detail.getByText(/^2 attempts · Completed/).waitFor();
    await page.route(new URL(`/api/messages/${message_id}`, f.base).href, (route) =>
      route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }));
  } finally {
    release.resolve();
  }
  await detail.getByRole("alert").waitFor();
  assert.equal(await detail.getByRole("article").getByText("Failed", { exact: true }).count(), 1);
  assert.deepEqual(await f.db.prepare("SELECT status, attempts FROM deliveries").first(), { status: "failed", attempts: 2 });
  assert.equal(f.providerCalls.length, 0);
});

test("retry feedback requires confirmation and survives a failed follow-up read", { timeout: 25_000 }, async (t) => {
  const { f, target, page, detail } = await composerFixture(t);
  await seedOlderHistory(f, target.id);
  await page.getByRole("button", { name: "Failed deliveries", exact: true }).click();
  await page.getByRole("button", { name: /Earlier failed receipt/ }).click();
  const id = historyId(0);
  const retry = detail.getByRole("button", { name: "Retry failed delivery" });
  const select = detail.getByRole("checkbox", { name: "Select for batch retry" });
  await select.check();
  const batch = page.getByRole("button", { name: "Retry selected deliveries" });
  const unknown = page.getByRole("alert").filter({ hasText: /confirm.*retry/i });
  const singlePath = `/api/deliveries/${id}/retry`;
  for (const [path, button, json] of [
    ["/api/deliveries/retry", batch, { results: [] }],
    ["/api/deliveries/retry", batch, { results: [{ delivery_id: "different", status: "requeued" }] }],
    ["/api/deliveries/retry", batch, { results: [{ delivery_id: id, status: "skipped", reason: "unknown" }] }],
    [singlePath, retry, { id, status: "sent" }],
    [singlePath, retry, { id: "different", status: "pending" }],
  ]) {
    await page.route(new URL(path, f.base).href, (route) => route.fulfill({ status: 200, json }), { times: 1 });
    const posting = requestOf(page, "POST", path);
    await button.click();
    assert.equal((await posting).status(), 200);
    await unknown.or(page.locator(".retry-outcome")).waitFor();
    assert.equal(await page.locator(".retry-outcome").count(), 0, "an invalid reply is not a retry outcome");
    assert.ok(await select.isChecked());
  }
  assert.equal(await f.db.prepare("SELECT status FROM deliveries WHERE id = ?").bind(id).first("status"), "failed");
  const detailUrl = new URL(`/api/messages/${id}`, f.base).href;
  const unavailable = (route) => route.fulfill({ status: 503, json: { detail: "storage_unavailable" } });
  await page.route(detailUrl, unavailable);
  const confirmed = requestOf(page, "POST", singlePath);
  await retry.click();
  assert.equal((await confirmed).status(), 200);
  await detail.getByRole("alert").waitFor();
  assert.equal(await retry.count(), 0, "the failed status predating a confirmed retry is obsolete");
  await detail.getByText("Queued", { exact: true }).first().waitFor();
  assert.equal(f.providerCalls.length, 0);
  f.providerStatus = 204;
  await f.scheduled();
  await page.unroute(detailUrl, unavailable);
  await detail.getByText("Sent", { exact: true }).waitFor();
  assert.deepEqual(f.providerCalls.map(({ message }) => message), ["Earlier failed receipt"]);
});

test("composer retries an unconfirmed receipt without queuing a second delivery", { timeout: 25_000 }, async (t) => {
  const {
    page, navigation, openComposer, title, body, store, detail, storedReceipts, dropConfirmation, recover, confirmationError,
  } = await composerFixture(t);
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

  // Checking Messages and coming back keeps the draft, the warning, and the original key.
  await openComposer.click();
  assert.equal(await body.inputValue(), "", "a confirmed receipt starts the next draft empty");
  await title.fill("Kept while away");
  await body.fill("Draft survives navigation");
  await dropConfirmation();
  const kept = (await storedReceipts()).find((receipt) => receipt.body === "Draft survives navigation");
  assert.ok(kept);
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await page.locator("main.messages-page").waitFor();
  await openComposer.click();
  assert.equal(await title.inputValue(), "Kept while away");
  assert.equal(await body.inputValue(), "Draft survives navigation");
  await confirmationError.waitFor();
  await recover(kept.id, "Kept while away");
  assert.equal((await storedReceipts()).filter((receipt) => receipt.body === "Draft survives navigation").length, 1);
});

test("a rejected edit does not replace the original unconfirmed receipt key", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation, openComposer, title, body, store, storedReceipts, dropConfirmation, recover } = await composerFixture(t);
  await openComposer.click();
  await title.fill("Original");
  await body.fill("Accepted without confirmation");
  await dropConfirmation();
  const [original] = await storedReceipts();
  const changeAvailability = async (enabled, revision) => {
    const response = await fetch(new URL(`/api/targets/${target.id}`, f.base), {
      method: "PATCH",
      headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
      body: JSON.stringify({ enabled, revision }),
    });
    assert.equal(response.status, 204);
  };
  await changeAvailability(false, 0);
  await body.fill("This edit is rejected");
  const rejected = requestOf(page, "POST", "/api/messages");
  await store.click();
  assert.equal((await rejected).status(), 400);
  await page.getByRole("alert").filter({ hasText: /no default target is enabled/ }).waitFor();
  await changeAvailability(true, 1);
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await openComposer.click();
  await body.fill(original.body);
  await recover(original.id, "Original");
  assert.deepEqual(await storedReceipts(), [original]);
});

test("the composer can restore an unconfirmed draft without submitting the changed message", { timeout: 25_000 }, async (t) => {
  const { page, navigation, openComposer, title, body, storedReceipts, dropConfirmation, confirmationError, recover } = await composerFixture(t);
  await openComposer.click();
  await title.fill("Restore me");
  await body.fill("Original text");
  const priority = page.getByLabel("Priority", { exact: true });
  const explicit = page.getByRole("radio", { name: "Choose specific targets" });
  const inbox = page.getByRole("checkbox", { name: /Fixture inbox/ });
  await priority.selectOption("5");
  await explicit.check();
  await inbox.check();
  await dropConfirmation();
  const [original] = await storedReceipts();
  await priority.selectOption("2");
  assert.equal(await confirmationError.count(), 0, "a changed draft must not promise a duplicate-free retry");
  await inbox.uncheck();
  await page.getByRole("radio", { name: /Automatic/ }).check();
  await title.fill("Other title");
  await body.fill("Other text");
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await openComposer.click();
  await page.getByText(/will send a new message/).waitFor();
  await checkLayout(page, "restore");
  await page.getByRole("button", { name: "Restore unconfirmed draft" }).click();
  await confirmationError.waitFor();
  assert.ok(await body.evaluate((input) => document.activeElement === input));
  assert.equal(await title.inputValue(), "Restore me");
  assert.equal(await body.inputValue(), original.body);
  assert.equal(await priority.inputValue(), "5");
  assert.ok(await explicit.isChecked());
  assert.ok(await inbox.isChecked());
  assert.deepEqual(await storedReceipts(), [original]);
  await recover(original.id, "Restore me");
  assert.deepEqual(await storedReceipts(), [original]);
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
    body: JSON.stringify({ enabled: false, revision: target.revision }),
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

  // With its only default disabled, an automatic send selects nothing and says why.
  await openComposer.click();
  await title.fill("Automatic without defaults");
  await body.fill("Nothing selects this");
  const rejected = requestOf(page, "POST", "/api/messages");
  await store.click();
  assert.equal((await rejected).status(), 400);
  await page.getByRole("alert").filter({ hasText: /no routing rule matched this message and no default target is enabled/ }).waitFor();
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

test("cleanup requires confirmation and never reports an unconfirmed deletion count", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation } = await composerFixture(t);
  await seedOlderHistory(f, target.id);
  await navigation.getByRole("button", { name: "Connection" }).click();
  const open = page.getByRole("button", { name: "Clean up delivered history" });
  const dialog = page.getByRole("dialog", { name: "Clean up delivered history?" });
  const clean = dialog.getByRole("button", { name: "Clean up history", exact: true });
  const writes = [];
  page.on("request", (request) => {
    if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
  });
  await open.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(writes, []);
  const committed = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route(new URL("/api/cleanup", f.base).href, async (route) => {
    const response = await route.fetch();
    committed.resolve(await response.json());
    await release.promise;
    await route.fulfill({ status: response.status(), json: {} });
  }, { times: 1 });
  try {
    await open.click();
    await clean.click();
    assert.deepEqual(await committed.promise, { deleted: 1 });
    await page.keyboard.press("Escape");
    assert.ok(await dialog.isVisible());
    assert.ok(await dialog.getByRole("button", { name: "Cancel" }).isDisabled());
  } finally {
    release.resolve();
  }
  await dialog.waitFor({ state: "detached" });
  assert.equal(await page.getByText(/Removed undefined/).count(), 0);
  await page.getByText(/couldn’t confirm.*cleanup/i).waitFor();
  assert.deepEqual(writes, ["/api/cleanup"]);
  assert.deepEqual((await f.db.prepare("SELECT id FROM messages WHERE id IN (?1, ?2, ?3) ORDER BY id")
    .bind(historyId(0), historyId(1), historyId(2)).all()).results, [{ id: historyId(0) }, { id: historyId(1) }]);
  await open.click();
  await clean.click();
  await page.getByText(/Removed 0 fully delivered messages/).waitFor();
  assert.deepEqual(writes, ["/api/cleanup", "/api/cleanup"]);
});

test("dashboard explains due deliveries while delivery scans are not running", { timeout: 30_000 }, async (t) => {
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
  const browser = await chromium.launch({
    executablePath: browserPath,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  page.setDefaultTimeout(7_500);
  await page.context().route("**/*", (route) =>
    new URL(route.request().url()).origin === f.base.origin ? route.continue() : route.abort("blockedbyclient"));
  await page.context().addCookies([{ name: "fixture-cookie", value: "not-an-api-credential", url: f.base.origin }]);
  const healthRequests = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/health") healthRequests.push(request);
  });
  await page.addInitScript(({ name, token }) => sessionStorage.setItem(name, token), { name: tokenStorage, token: f.admin });
  const firstHealth = requestOf(page, "GET", "/health");
  await page.goto(f.base.href);
  await page.getByRole("heading", { name: "Your inbox is ready" }).waitFor();
  assert.equal((await firstHealth).status(), 503, "no scan has completed yet");
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  const scheduler = page.locator(".settings-section").filter({
    has: page.getByRole("heading", { name: "Delivery scheduler", exact: true }),
  });
  const notice = page.getByRole("status").filter({ hasText: /No delivery scan has completed/ });
  const refresh = page.getByRole("button", { name: "Refresh messages", exact: true });
  const checkScheduler = async (label, due) => {
    await navigation.getByRole("button", { name: "Connection", exact: true }).click();
    await scheduler.getByRole("button", { name: "Check again", exact: true }).click();
    await scheduler.getByRole("status").getByText(label, { exact: true }).waitFor();
    await scheduler.getByText(`Deliveries due now: ${due}`).waitFor();
    await scheduler.getByText(/^Checked at /).waitFor();
    const text = await scheduler.textContent();
    const remounted = requestOf(page, "GET", "/health");
    await navigation.getByRole("button", { name: "Messages", exact: true }).click();
    await page.locator("main.messages-page").waitFor();
    await remounted;
    return text;
  };
  // The shared health state is known before Messages renders, so absence is meaningful.
  await checkScheduler("No scan yet", 0);
  assert.equal(await notice.count(), 0, "nothing is due, so the history needs no warning");

  const accepted = await fetch(new URL("/api/ingest", f.base), {
    method: "POST",
    headers: { authorization: `Bearer ${f.ingest}`, "content-type": "application/json" },
    body: JSON.stringify({ body: "Waiting for a scan" }),
  });
  assert.equal(accepted.status, 201);
  await refresh.click();
  await notice.filter({ hasText: /No delivery scan has completed yet, and 1 delivery is due\. A deployed Worker scans every minute/ }).waitFor();
  assert.match(await checkScheduler("No scan yet", 1), /Last successful scan: none yet/);

  // One provider failure schedules a retry in 5 s; the completed scan is the heartbeat that matters.
  await f.scheduled();
  await checkScheduler("Active", 0);
  await page.getByRole("region", { name: "Message history" }).getByText("Retry scheduled", { exact: true }).waitFor();
  assert.equal(await notice.count(), 0);
  // Due work under a recent scan is normal and needs no warning.
  f.advance(6);
  await checkScheduler("Active", 1);
  assert.equal(await notice.count(), 0);

  // Past the stale threshold the retry is still due and no scan has completed since.
  f.advance(175);
  const stale = page.waitForRequest((request) => new URL(request.url()).pathname === "/health");
  await refresh.click();
  assert.equal((await (await stale).response()).status(), 503);
  await notice.filter({ hasText: /No delivery scan has completed since .+, and 1 delivery is due\. .*local development server scans only when you trigger it/ }).waitFor();
  await checkScheduler("No recent scan", 1);

  assert.ok(healthRequests.length >= 4);
  for (const request of healthRequests) {
    const headers = await request.allHeaders();
    assert.equal(headers.authorization, undefined, "the public health check must not carry the management token");
    assert.equal(headers.cookie, undefined);
  }
  t.diagnostic(`Health requests without credentials: ${healthRequests.length}; the warning appeared for not_scanned and stale with due work, and not for zero due or an active scheduler.`);
});

test("target writes need the expected confirmation, not just a successful status", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation } = await composerFixture(t);
  const synced = requestOf(page, "GET", "/api/targets");
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  await synced;
  await page.getByRole("button", { name: "Add target", exact: true }).click();
  const editor = page.getByRole("dialog");
  await editor.getByLabel("Target name").fill("Second inbox");
  await editor.getByLabel("Provider").selectOption("ntfy");
  await editor.getByLabel("Server URL").fill(target.config.server_base_url);
  await editor.getByLabel("Topic").fill("second");
  const created = Promise.withResolvers();
  await page.route(new URL("/api/targets", f.base).href, async (route) => {
    const response = await route.fetch();
    created.resolve(await response.json());
    await route.fulfill({ status: response.status(), json: {} });
  }, { times: 1 });
  await editor.getByRole("button", { name: "Create target" }).click();
  const second = await created.promise;
  const unknown = editor.getByRole("alert").filter({ hasText: /couldn’t confirm/i });
  await unknown.or(page.getByText("Target created.", { exact: true })).waitFor();
  assert.equal(await page.getByText("Target created.", { exact: true }).count(), 0, "missing ID is not a creation confirmation");
  assert.equal(await editor.getByLabel("Topic").inputValue(), "second");
  await editor.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Edit Second inbox" }).click();
  const path = `/api/targets/${second.id}`;
  const url = new URL(path, f.base).href;
  await editor.getByLabel("Topic").fill("corrected");
  const save = editor.getByRole("button", { name: "Save target" });
  for (const [status, json] of [[200, second], [200, { ...target, revision: 1 }], [503, { detail: "storage_unavailable" }]]) {
    await page.route(url, (route) => route.fulfill({ status, json }), { times: 1 });
    const saving = requestOf(page, "PUT", path);
    await save.click();
    assert.equal((await saving).status(), status);
    await unknown.waitFor();
    assert.equal(await editor.getByLabel("Topic").inputValue(), "corrected");
  }
  await page.route(url, (route) => route.fulfill({ status: 503, json: { detail: "auth_not_configured" } }), { times: 1 });
  await save.click();
  await editor.getByRole("alert").filter({ hasText: /authentication isn’t configured/ }).waitFor();
  await save.click();
  await editor.waitFor({ state: "detached" });
  await page.getByText("corrected", { exact: true }).waitFor();
  for (const [action, method] of [["Disable", "PATCH"], ["Delete", "DELETE"]]) {
    await page.route(url + (method === "DELETE" ? "?revision=1" : ""), (route) =>
      route.fulfill({ status: 200, json: {} }), { times: 1 });
    await page.getByRole("button", { name: `${action} Second inbox` }).click();
    if (method === "DELETE") await editor.getByRole("button", { name: "Delete target" }).click();
    await page.getByRole("alert").filter({ hasText: /couldn’t confirm/i }).waitFor();
  }
  assert.deepEqual((await f.db.prepare("SELECT name, enabled, revision FROM targets ORDER BY name").all()).results, [
    { name: "Fixture inbox", enabled: 1, revision: 0 },
    { name: "Second inbox", enabled: 1, revision: 1 },
  ]);
});

test("target editor starts from the saved target after another session changed it", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation } = await composerFixture(t);
  const synced = requestOf(page, "GET", "/api/targets");
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  assert.equal((await synced).status(), 200, "opening Targets refreshes the list");
  const row = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Fixture inbox", exact: true }) });
  await row.getByText("browser-tests", { exact: true }).waitFor();

  const accessToken = randomBytes(16).toString("base64url");
  const changed = await fetch(new URL(`/api/targets/${target.id}`, f.base), {
    method: "PUT",
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: target.name, kind: target.kind, is_default: true, revision: target.revision,
      config: { ...target.config, topic: "changed-elsewhere", access_token: accessToken },
    }),
  });
  assert.equal(changed.status, 200);
  const changedTarget = await changed.json();
  assert.ok(await row.getByText("browser-tests", { exact: true }).isVisible(), "this tab still shows its earlier list");

  const opened = requestOf(page, "GET", "/api/targets");
  await row.getByRole("button", { name: "Edit Fixture inbox" }).click();
  assert.equal((await opened).status(), 200);
  const editor = page.getByRole("dialog", { name: "Edit target" });
  await editor.waitFor();
  assert.equal(await editor.getByLabel("Topic").inputValue(), "changed-elsewhere");
  // Loading the saved target must not cost the Edit button its focus.
  await page.keyboard.press("Escape");
  await editor.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Edit Fixture inbox");
  await row.getByRole("button", { name: "Edit Fixture inbox" }).click();
  assert.equal(await editor.getByLabel("Topic").inputValue(), "changed-elsewhere");
  await editor.getByLabel("Target name").fill("Renamed inbox");
  const concurrent = await fetch(new URL(`/api/targets/${target.id}`, f.base), {
    method: "PUT",
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Name from another session", kind: target.kind, is_default: true,
      config: changedTarget.config, revision: changedTarget.revision,
    }),
  });
  assert.equal(concurrent.status, 200);
  const latestTarget = await concurrent.json();
  const stale = requestOf(page, "PUT", `/api/targets/${target.id}`);
  await editor.getByRole("button", { name: "Save target", exact: true }).click();
  assert.equal((await stale).status(), 409);
  await editor.getByRole("alert").getByText(/This target changed after you opened the editor/).waitFor();
  assert.equal(await editor.getByLabel("Target name").inputValue(), "Renamed inbox");
  assert.ok(await editor.getByRole("button", { name: "Save target", exact: true }).isDisabled());
  await editor.getByRole("button", { name: "Use latest revision", exact: true }).click();
  const saved = requestOf(page, "PUT", `/api/targets/${target.id}`);
  await editor.getByRole("button", { name: "Save target", exact: true }).click();
  const response = await saved;
  assert.equal(response.status(), 200);
  assert.equal(response.request().postDataJSON().revision, latestTarget.revision);
  assert.equal(response.request().postDataJSON().config.topic, "changed-elsewhere");
  assert.equal("access_token" in response.request().postDataJSON().config, false, "a blank secret is omitted, not cleared");
  const stored = await fetch(new URL("/api/targets", f.base), { headers: { authorization: `Bearer ${f.admin}` } });
  assert.deepEqual((await stored.json()).targets.map(({ name, config }) => [name, config.topic]),
    [["Renamed inbox", "changed-elsewhere"]]);

  // Deliveries still authenticate with the saved token until the operator removes it.
  const deliverOnce = async (text) => {
    const sent = await fetch(new URL("/api/ingest", f.base), {
      method: "POST",
      headers: { authorization: `Bearer ${f.ingest}`, "content-type": "application/json" },
      body: JSON.stringify({ body: text }),
    });
    assert.equal(sent.status, 201);
    await f.scheduled();
    f.advance(60);
    return f.providerCalls.find((call) => call.message === text);
  };
  assert.equal((await deliverOnce("after rename")).authorization, `Bearer ${accessToken}`);
  const renamed = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Renamed inbox", exact: true }) });
  await renamed.getByRole("button", { name: "Edit Renamed inbox" }).click();
  await editor.getByRole("checkbox", { name: "Remove the saved access token" }).check();
  assert.ok(await editor.getByLabel("Access token (optional)").isDisabled());
  const cleared = requestOf(page, "PUT", `/api/targets/${target.id}`);
  await editor.getByRole("button", { name: "Save target", exact: true }).click();
  const clearing = await cleared;
  assert.equal(clearing.status(), 200);
  assert.equal(clearing.request().postDataJSON().config.access_token, "");
  assert.equal((await deliverOnce("after removal")).authorization, null);
  assert.equal(JSON.stringify(await (await fetch(new URL("/api/targets", f.base), {
    headers: { authorization: `Bearer ${f.admin}` },
  })).json()).includes(accessToken), false);

  await renamed.getByRole("button", { name: "Edit Renamed inbox" }).click();
  await editor.getByLabel("Access token (optional)").fill(randomBytes(16).toString("base64url"));
  await editor.getByLabel("Server URL").fill(`https://${providerHost}/another-path`);
  const noToken = editor.getByRole("checkbox", { name: "Use the new address without a token" });
  await noToken.waitFor();
  assert.equal(await noToken.isChecked(), false);
  assert.equal(await editor.getByLabel("Access token (optional)").inputValue(), "");
  await noToken.check();
  const moved = requestOf(page, "PUT", `/api/targets/${target.id}`);
  await editor.getByRole("button", { name: "Save target", exact: true }).click();
  const movedResponse = await moved;
  assert.equal(movedResponse.status(), 200);
  assert.equal(movedResponse.request().postDataJSON().config.access_token, "");
});

test("leaving the composer during a send keeps the draft retryable with the same key", { timeout: 25_000 }, async (t) => {
  const { f, page, navigation, openComposer, title, body, store, storedReceipts, recover, confirmationError } = await composerFixture(t);
  await openComposer.click();
  await title.fill("Left mid-send");
  await body.fill("Committed while leaving");
  const committed = Promise.withResolvers();
  const release = Promise.withResolvers();
  const handled = Promise.withResolvers();
  await page.route(new URL("/api/messages", f.base).href, async (route) => {
    try {
      // The Worker commits, but the confirmation is held until the operator has left.
      const response = await route.fetch();
      committed.resolve(response.status());
      await release.promise;
      await route.fulfill({ response }).catch(() => undefined);
    } finally {
      handled.resolve();
    }
  }, { times: 1 });
  await store.click();
  assert.equal(await committed.promise, 201);
  await navigation.getByRole("button", { name: "Messages", exact: true }).click();
  await page.locator("main.messages-page").waitFor();
  release.resolve();
  await handled.promise;
  const [stored] = await storedReceipts();
  assert.ok(stored);

  await openComposer.click();
  assert.equal(await body.inputValue(), "Committed while leaving");
  await confirmationError.waitFor();
  await recover(stored.id, "Left mid-send");
  assert.deepEqual(await storedReceipts(), [stored]);
});

test("the dashboard keeps its saved token when the Worker is misconfigured", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t, { authMisconfigured: true });
  const browser = await chromium.launch({
    executablePath: browserPath,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(7_500);
  await page.context().route("**/*", (route) =>
    new URL(route.request().url()).origin === f.base.origin ? route.continue() : route.abort("blockedbyclient"));
  await page.addInitScript(({ name, token }) => sessionStorage.setItem(name, token), { name: tokenStorage, token: f.admin });
  const unavailable = requestOf(page, "GET", "/api/session");
  await page.goto(f.base.href);
  const response = await unavailable;
  assert.equal(response.status(), 503);
  assert.equal(await response.headerValue("www-authenticate"), null);
  assert.deepEqual(await response.json(), { detail: "auth_not_configured" });
  await page.getByRole("alert").getByText(/Herald’s authentication isn’t configured/).waitFor();
  assert.equal(await page.evaluate((name) => sessionStorage.getItem(name), tokenStorage), f.admin);
});

test("the dashboard still connects when the browser blocks site storage", { timeout: 25_000 }, async (t) => {
  const f = await fixture(t);
  const browser = await chromium.launch({
    executablePath: browserPath,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  page.setDefaultTimeout(7_500);
  await page.context().route("**/*", (route) =>
    new URL(route.request().url()).origin === f.base.origin ? route.continue() : route.abort("blockedbyclient"));
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  // Blocking site data makes both storage getters throw.
  await page.addInitScript(() => {
    for (const name of ["sessionStorage", "localStorage"]) {
      Object.defineProperty(window, name, {
        configurable: true,
        get() { throw new DOMException("Site data is blocked", "SecurityError"); },
      });
    }
  });
  await page.goto(f.base.href);
  await login(page).waitFor();
  await page.getByLabel("Appearance").selectOption("dark");
  await page.locator('html[data-theme="dark"]').waitFor();
  await page.getByLabel("Management token", { exact: true }).fill(f.admin);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("heading", { name: "Your inbox is ready" }).waitFor();
  await page.getByRole("button", { name: "Disconnect", exact: true }).first().click();
  await login(page).waitFor();
  assert.deepEqual(pageErrors, []);
});

test("history polling pauses while the tab is hidden and refreshes when it returns", { timeout: 25_000 }, async (t) => {
  const { page } = await composerFixture(t, { fakeClock: true });
  await page.locator("main.messages-page").waitFor();
  await page.getByRole("heading", { name: "Your inbox is ready" }).waitFor();
  // From here on, timers fire only when the test advances the page clock.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
  const isHistoryRead = (request) => new URL(request.url()).pathname === "/api/messages";
  // Real time for a finished read to reach the page; paused timers can't fire meanwhile.
  const settle = () => page.waitForTimeout(300);
  const setVisibility = (state) => page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => value === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);

  const visibleTick = page.waitForEvent("requestfinished", isHistoryRead);
  await page.clock.runFor(4_500);
  await visibleTick;
  await settle();
  const hiddenReads = [];
  page.on("request", (request) => {
    if (isHistoryRead(request)) hiddenReads.push(request.url());
  });
  await setVisibility("hidden");
  await page.clock.runFor(9_000);
  await settle();
  assert.equal(hiddenReads.length, 0, "a hidden tab does not poll history");
  // The clock is paused, so no interval tick can account for this read.
  const resumed = page.waitForRequest(isHistoryRead, { timeout: 3_000 });
  await setVisibility("visible");
  assert.equal((await (await resumed).response()).status(), 200, "returning to the tab refreshes at once");
});

test("an earlier target list still applies when a newer refresh fails", { timeout: 25_000 }, async (t) => {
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
  const browser = await chromium.launch({
    executablePath: browserPath,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  page.setDefaultTimeout(7_500);
  await page.context().route("**/*", (route) =>
    new URL(route.request().url()).origin === f.base.origin ? route.continue() : route.abort("blockedbyclient"));
  await page.addInitScript(({ name, token }) => sessionStorage.setItem(name, token), { name: tokenStorage, token: f.admin });
  // Hold the initial list; fail the composer's own refresh; then release the initial list.
  const initialHeld = Promise.withResolvers();
  const releaseInitial = Promise.withResolvers();
  let reads = 0;
  await page.route(new URL("/api/targets", f.base).href, async (route) => {
    const read = ++reads;
    if (read === 1) {
      const response = await route.fetch();
      initialHeld.resolve();
      await releaseInitial.promise;
      await route.fulfill({ response });
    } else if (read === 2) {
      await route.fulfill({ status: 503, json: { detail: "storage_unavailable" } });
    } else {
      await route.fallback();
    }
  });
  await page.goto(f.base.href);
  await initialHeld.promise;
  const failedRefresh = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/targets" && response.status() === 503);
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Send message" }).click();
  await failedRefresh;
  const initial = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/targets" && response.status() === 200);
  releaseInitial.resolve();
  await initial;
  await page.getByRole("radio", { name: "Choose specific targets" }).check();
  await page.getByRole("checkbox", { name: /Fixture inbox/ }).waitFor();
  assert.equal(await page.getByText("No available targets.").count(), 0);
});

test("disabling a target checks the routing rules saved by another session", { timeout: 25_000 }, async (t) => {
  const { f, target, page, navigation } = await composerFixture(t);
  const post = (path, method, body) => fetch(new URL(path, f.base), {
    method,
    headers: { authorization: `Bearer ${f.admin}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  // Another enabled default keeps the fallback working, so only a rule can make this disable reject messages.
  const spare = await post("/api/targets", "POST", {
    name: "Spare default", kind: "ntfy", is_default: true,
    config: { server_base_url: `https://${providerHost}/notify`, topic: "spare" },
  });
  assert.equal(spare.status, 201);
  const opened = requestOf(page, "GET", "/api/routing");
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  assert.equal((await opened).status(), 200);
  await page.getByRole("heading", { name: "Spare default", exact: true }).waitFor();

  await page.getByRole("button", { name: "Add rule", exact: true }).click();
  const draft = page.getByRole("region", { name: "Rule 1", exact: true });
  await draft.getByRole("checkbox", { name: "Spare default" }).check();
  const draftId = await draft.locator("code").textContent();
  // After this tab loaded its rules, another session saves one that selects the inbox.
  const saved = await post("/api/routing", "PUT", {
    revision: 0,
    rules: [{ id: "saved-elsewhere", all: [{ field: "priority", op: "gte", value: 1 }], target_ids: [target.id] }],
  });
  assert.equal(saved.status, 200);
  const writes = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") writes.push(request.url());
  });
  const inbox = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "Fixture inbox", exact: true }) });
  await inbox.getByRole("button", { name: "Disable Fixture inbox" }).click();
  const dialog = page.getByRole("dialog", { name: "Disable delivery target?" });
  await dialog.getByText("saved-elsewhere", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Keep enabled", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(writes, []);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Disable Fixture inbox");
  assert.equal(await draft.locator("code").textContent(), draftId, "reviewing live rules must not replace the draft");
  const save = page.getByRole("button", { name: "Save all rules" });
  const conflict = requestOf(page, "PUT", "/api/routing");
  await save.click();
  assert.equal((await conflict).status(), 409);
  await page.getByRole("alert").filter({ hasText: /Routing rules changed/ }).waitFor();
  assert.ok(await save.isDisabled());
  const reload = page.getByRole("button", { name: "Reload rules" });
  const discard = page.getByRole("button", { name: "Discard draft and reload", exact: true });
  await reload.click();
  await page.getByRole("button", { name: "Keep editing" }).click();
  assert.equal(await draft.locator("code").textContent(), draftId);
  await page.route(new URL("/api/routing", f.base).href, (route) =>
    route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }), { times: 1 });
  await reload.click();
  await discard.click();
  await page.getByRole("alert").filter({ hasText: /Couldn’t load routing rules/ }).waitFor();
  assert.equal(await draft.locator("code").textContent(), draftId, "a failed reload must not discard the draft");
  await reload.click();
  await discard.click();
  await draft.getByText("saved-elsewhere", { exact: true }).waitFor();
  assert.ok(await draft.getByRole("checkbox", { name: "Fixture inbox" }).isChecked());
  await draft.getByRole("button", { name: "Remove rule 1" }).click();
  const cleared = requestOf(page, "PUT", "/api/routing");
  await save.click();
  assert.deepEqual(await (await cleared).json(), { revision: 2, rules: [] });
});

async function twoDefaults(t) {
  const fixture = await composerFixture(t);
  const { f, target, page, navigation } = fixture;
  const headers = { authorization: `Bearer ${f.admin}`, "content-type": "application/json" };
  const spare = await fetch(new URL("/api/targets", f.base), {
    method: "POST", headers,
    body: JSON.stringify({ name: "Spare", kind: target.kind, is_default: true, config: { ...target.config, topic: "spare" } }),
  });
  assert.equal(spare.status, 201);
  const { id, revision } = await spare.json();
  const loaded = requestOf(page, "GET", "/api/routing");
  await navigation.getByRole("button", { name: "Targets", exact: true }).click();
  assert.equal((await loaded).status(), 200);
  await page.getByRole("button", { name: "Disable Spare", exact: true }).waitFor();
  const disableSpare = async () => {
    const changed = await fetch(new URL(`/api/targets/${id}`, f.base), {
      method: "PATCH", headers, body: JSON.stringify({ enabled: false, revision }),
    });
    assert.equal(changed.status, 204);
  };
  const writes = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") writes.push(new URL(request.url()).pathname);
  });
  return { ...fixture, headers, disableSpare, writes };
}

test("losing the other default requires review before disabling the last one", { timeout: 25_000 }, async (t) => {
  const { f, target, page, storedReceipts, headers, disableSpare, writes } = await twoDefaults(t);
  await disableSpare();
  const disable = page.getByRole("button", { name: "Disable Fixture inbox" });
  const dialog = page.getByRole("dialog", { name: "Disable delivery target?" });
  await disable.click();
  await dialog.or(page.getByRole("button", { name: "Enable Fixture inbox" })).waitFor();
  assert.deepEqual(writes, [], "the other default was disabled after this page loaded");
  await dialog.getByText(/only enabled default target/).waitFor();
  await dialog.getByRole("button", { name: "Keep enabled" }).click();
  const send = () => fetch(new URL("/api/ingest", f.base), {
    method: "POST", headers: { ...headers, authorization: `Bearer ${f.ingest}` }, body: JSON.stringify({ body: "Use defaults" }),
  });
  const accepted = await send();
  assert.equal(accepted.status, 201);
  const { message_id } = await accepted.json();
  assert.equal(await f.db.prepare("SELECT target_id FROM deliveries WHERE message_id = ?").bind(message_id).first("target_id"), target.id);
  await disable.click();
  await dialog.getByRole("button", { name: "Disable target", exact: true }).click();
  await page.getByRole("button", { name: "Enable Fixture inbox" }).waitFor();
  const rejected = await send();
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { detail: "no_targets" });
  assert.deepEqual(writes, [`/api/targets/${target.id}`]);
  assert.deepEqual(await storedReceipts(), [{ id: message_id, body: "Use defaults", deliveries: 1 }]);
});

test("a failed target refresh or a disconnect during review cannot disable a target", { timeout: 25_000 }, async (t) => {
  const { f, page, target, writes } = await twoDefaults(t);
  const disable = page.getByRole("button", { name: "Disable Fixture inbox" });
  await page.route(new URL("/api/targets", f.base).href, (route) =>
    route.fulfill({ status: 503, json: { detail: "storage_unavailable" } }), { times: 1 });
  await disable.click();
  await page.getByRole("alert").waitFor();
  assert.deepEqual(writes, []);

  const checking = Promise.withResolvers();
  const release = Promise.withResolvers();
  const done = Promise.withResolvers();
  await page.route(new URL("/api/routing", f.base).href, async (route) => {
    const response = await route.fetch();
    checking.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => undefined);
    done.resolve();
  }, { times: 1 });
  try {
    await disable.click();
    await checking.promise;
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await login(page).waitFor();
  } finally {
    release.resolve();
  }
  await done.promise;
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(writes, []);
  assert.equal(await f.db.prepare("SELECT enabled FROM targets WHERE id = ?").bind(target.id).first("enabled"), 1);
});

test("an edit that would remove a newly last default pauses with the draft intact", { timeout: 25_000 }, async (t) => {
  const { f, target, page, writes, disableSpare } = await twoDefaults(t);
  await page.getByRole("button", { name: "Edit Fixture inbox" }).click();
  const editor = page.getByRole("dialog", { name: "Edit target" });
  await editor.getByLabel("Target name").fill("Revised name");
  await editor.getByRole("checkbox", { name: "Fallback default target" }).uncheck();
  assert.equal(await editor.getByText(/only enabled default target/).count(), 0);
  await disableSpare();
  await editor.getByRole("button", { name: "Save target" }).click();
  await editor.getByText(/only enabled default target/).or(page.getByRole("heading", { name: "Revised name" })).waitFor();
  assert.deepEqual(writes, []);
  assert.equal(await editor.getByLabel("Target name").inputValue(), "Revised name");
  await editor.getByRole("button", { name: "Save target" }).click();
  await page.getByRole("heading", { name: "Revised name" }).waitFor();
  assert.deepEqual(writes, [`/api/targets/${target.id}`]);
  assert.equal(await f.db.prepare("SELECT is_default FROM targets WHERE id = ?").bind(target.id).first("is_default"), 0);
});

test("a 401 during the final routing check cancels deletion even when targets loaded first", { timeout: 25_000 }, async (t) => {
  const { f, target, page, writes } = await twoDefaults(t);
  await page.getByRole("button", { name: "Delete Fixture inbox" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const ready = page.waitForEvent("requestfinished", (req) => new URL(req.url()).pathname === "/api/targets");
  await page.route(new URL("/api/routing", f.base).href, async (route) => {
    await ready;
    await route.fulfill({ status: 401, contentType: "text/plain", body: "Not authorized" });
  }, { times: 1 });
  await dialog.getByRole("button", { name: "Delete target" }).click();
  await login(page).waitFor();
  assert.equal(await page.evaluate((name) => sessionStorage.getItem(name), tokenStorage), null);
  assert.deepEqual(writes, [], "no DELETE after the session check failed");
  assert.equal(await f.db.prepare("SELECT enabled FROM targets WHERE id = ?").bind(target.id).first("enabled"), 1);
});

test("target deletion reviews the last default and does not delete a newer revision", { timeout: 25_000 }, async (t) => {
  const { f, target, page, headers, disableSpare, writes } = await twoDefaults(t);
  const path = `/api/targets/${target.id}`;
  await page.getByRole("button", { name: "Delete Fixture inbox" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete delivery target?" });
  await dialog.waitFor();
  assert.doesNotMatch(await dialog.textContent(), /only enabled default target/);
  await disableSpare();
  await dialog.getByRole("button", { name: "Delete target" }).click();
  await dialog.getByText(/only enabled default target/).or(page.getByText(/Target deleted\./)).waitFor();
  assert.deepEqual(writes, [], "the new fallback impact must be reviewed before deletion");
  assert.match(await dialog.textContent(), /only enabled default target/);
  const update = await fetch(new URL(path, f.base), {
    method: "PUT", headers,
    body: JSON.stringify({ name: "Renamed", kind: target.kind, config: target.config, is_default: true, revision: target.revision }),
  });
  assert.equal(update.status, 200);
  const stale = requestOf(page, "DELETE", path);
  await dialog.getByRole("button", { name: "Delete target" }).click();
  assert.equal((await stale).status(), 409);
  await page.getByRole("alert").filter({ hasText: /target changed/i }).waitFor();
  const renamed = page.getByRole("button", { name: "Delete Renamed" });
  await renamed.waitFor();
  assert.equal(await f.db.prepare("SELECT name FROM targets WHERE id = ?").bind(target.id).first("name"), "Renamed");
  await renamed.click();
  await dialog.getByText(/only enabled default target/).waitFor();
  const confirmed = requestOf(page, "DELETE", path);
  await dialog.getByRole("button", { name: "Delete target" }).click();
  const deleted = await confirmed;
  assert.equal(deleted.status(), 204);
  assert.equal(new URL(deleted.url()).searchParams.get("revision"), String((await update.json()).revision));
  await renamed.waitFor({ state: "detached" });
  assert.deepEqual(writes, [path, path]);
});
