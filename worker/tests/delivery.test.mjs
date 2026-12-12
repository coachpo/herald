import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response as MiniflareResponse } from 'miniflare';
import { deliveryPolicy } from '../src/delivery-policy.ts';
import { encryptConfig } from '../src/security.ts';

const migrations = new URL('../migrations/', import.meta.url);
const cron = '* * * * *';
const retentionSeconds = 30 * 86_400;
const timeout = 20_000;
let workerSource;

before(async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./fixture-delivery.ts', import.meta.url))],
    format: 'esm',
    bundle: true,
    platform: 'neutral',
    external: ['node:*'],
    write: false,
  });
  workerSource = outputFiles[0].text;
});

async function fixture(t, { alternateKey = false } = {}) {
  const token = () => randomBytes(32).toString('base64url');
  const adminToken = token();
  const ingestToken = token();
  const encryptionKey = token();
  const databaseId = randomUUID();
  const scratch = await mkdtemp(join(tmpdir(), 'herald-delivery-tests-'));
  let mf;
  const armed = [];
  const gates = new Set();
  const providerCalls = [];
  let dnsCalls = 0;
  let providerStatus = 204;
  let now = Math.ceil(Date.now() / 1000) + 60;
  t.after(async () => {
    for (const gate of gates) gate.released.resolve(204);
    try {
      await mf?.dispose();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  function holdNext(count = 1) {
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const gate = { remaining: count, entered, released };
    armed.push(gate);
    gates.add(gate);
    return { entered: entered.promise, release: (status = 204) => released.resolve(status) };
  }

  async function outbound(request) {
    const url = new URL(request.url);
    if (url.origin === 'https://cloudflare-dns.com') {
      assert.equal(url.pathname, '/dns-query');
      assert.equal(url.searchParams.get('name'), 'provider.example');
      const type = url.searchParams.get('type');
      assert.ok(type === '1' || type === '28');
      dnsCalls++;
      return MiniflareResponse.json({
        Status: 0,
        Answer: [{ type: Number(type), data: type === '1' ? '8.8.8.8' : '2606:4700:4700::1111' }],
      });
    }
    // This is the entire outbound transport for both Workers. Nothing forwards
    // requests beyond workerd's controlled service binding.
    assert.equal(url.origin, 'https://provider.example');
    assert.ok(['/ntfy', '/other', '/other/message'].includes(url.pathname));
    assert.equal(request.method, 'POST');
    const { message, topic } = await request.json();
    providerCalls.push(message);
    let status = providerStatus;
    const gate = armed[0];
    if (gate) {
      if (--gate.remaining === 0) {
        armed.shift();
        gate.entered.resolve({ path: url.pathname, topic, hasToken: request.headers.has('authorization') });
      }
      status = await gate.released.promise;
      gates.delete(gate);
    }
    return new MiniflareResponse(null, { status });
  }

  const worker = (name, key) => ({
    dev: { outboundService: { type: 'fetcher', handler: outbound } },
    config: {
      name,
      compatibilityDate: '2026-12-07',
      triggers: [{ type: 'scheduled', schedule: cron }],
      manifest: {
        mainModule: 'delivery-fixture.mjs',
        modules: { 'delivery-fixture.mjs': { type: 'esm', contents: workerSource } },
      },
      env: {
        DB: { type: 'd1', id: databaseId, dev: { remote: false } },
        HERALD_ADMIN_TOKEN: { type: 'text', value: adminToken },
        HERALD_INGEST_TOKEN: { type: 'text', value: ingestToken },
        HERALD_ENCRYPTION_KEY: { type: 'text', value: key },
        TEST_CONTROL: {
          type: 'fetcher',
          handler(request) {
            assert.equal(request.url, 'http://test-control/now');
            return new MiniflareResponse(String(now));
          },
        },
      },
    },
  });
  mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    resourceTmpPath: scratch,
    workers: [
      worker('herald-delivery-test', encryptionKey),
      ...(alternateKey ? [worker('herald-wrong-key', token())] : []),
    ],
  });
  const base = await mf.ready;
  assert.equal(base.hostname, '127.0.0.1');
  const db = await mf.getD1Database('DB');
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
    await db.batch([db.prepare(await readFile(new URL(file, migrations), 'utf8'))]);
  }
  const mainWorker = await mf.getWorker('herald-delivery-test');
  const otherWorker = alternateKey ? await mf.getWorker('herald-wrong-key') : null;

  async function request(method, path, body, credential = path === '/api/ingest' ? ingestToken : adminToken) {
    const response = await fetch(new URL(path, base), {
      method,
      headers: {
        authorization: `Bearer ${credential}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout / 2)]),
    });
    return { status: response.status, payload: response.status === 204 ? null : await response.json() };
  }

  // Use workerd's scheduled RPC, not a test HTTP route or an injected handler.
  // The event deliberately carries a stale schedule timestamp. Delivery uses
  // the current clock, not the timestamp of a delayed Cron event.
  const scheduled = (instance = mainWorker) => instance.scheduled({ cron, scheduledTime: new Date(0) });
  const rows = async () => (await db.prepare(`
    SELECT m.body, d.id, d.message_id, d.target_id, d.status, d.attempts, d.cycle_attempts,
           d.lease_token, d.lease_expires_at, d.available_at, d.completed_at, d.last_error
    FROM deliveries d JOIN messages m ON m.id = d.message_id
    ORDER BY d.available_at, d.id
  `).all()).results;
  return {
    base, db, rows, request, scheduled, holdNext, providerCalls,
    get now() { return now; },
    set now(value) { now = value; },
    get dnsCalls() { return dnsCalls; },
    set providerStatus(status) { providerStatus = status; },
    wrongKeyScan: otherWorker && (() => scheduled(otherWorker)),
    scanMarker: () => db.prepare('SELECT last_success_at FROM delivery_scan_state WHERE id = 1').first('last_success_at'),
    unauthorized: (method, path) => request(method, path, undefined, ingestToken),
    encrypt: (config) => encryptConfig(config, encryptionKey),
  };
}

async function target(f, name = 'ntfy', isDefault = true) {
  const result = await f.request('POST', '/api/targets', {
    name,
    is_default: isDefault,
    kind: 'ntfy',
    config: { server_base_url: `https://provider.example/${name}`, topic: 'alerts' },
  });
  assert.equal(result.status, 201, JSON.stringify(result.payload));
  return result.payload.id;
}

async function submit(f, body, targetIds) {
  const result = await f.request('POST', '/api/ingest', {
    body,
    idempotency_key: body,
    ...(targetIds ? { target_ids: targetIds } : {}),
  });
  assert.equal(result.status, 201, JSON.stringify(result.payload));
  return result.payload.message_id;
}

test('scheduled scans share one global lease limit and recover a failed result write', { timeout }, async (t) => {
  const f = await fixture(t);
  await target(f);
  for (let i = 0; i < 5; i++) await submit(f, `queued-${i}`);
  const [failedWrite] = await f.rows();
  await f.db.prepare(`
    CREATE TRIGGER reject_delivery_result BEFORE UPDATE OF status ON deliveries
    WHEN OLD.id = '${failedWrite.id}' AND OLD.status = 'sending' AND NEW.status = 'sent'
    BEGIN SELECT RAISE(ABORT, 'staged D1 result-write failure'); END
  `).run();

  const gate = f.holdNext(4);
  const firstScan = f.scheduled();
  await gate.entered;
  const during = await f.rows();
  const held = during.filter((row) => row.status === 'sending');
  assert.equal(held.length, 4);
  assert.ok(held.every(({ attempts, cycle_attempts, lease_token, lease_expires_at }) =>
    attempts === 1 && cycle_attempts === 1 && lease_token && lease_expires_at === f.now + 30));
  const [waiting] = during.filter((row) => row.status === 'pending');
  assert.ok(waiting && held.every((row) => row.body !== waiting.body));
  const overlapped = await f.scheduled();
  assert.equal(overlapped.outcome, 'ok');
  assert.equal(f.providerCalls.length, 4);
  assert.equal(new Set(f.providerCalls).size, 4);
  assert.deepEqual(await f.rows(), during);
  const overlapMarker = await f.scanMarker();
  assert.equal(overlapMarker, f.now);

  f.now += 1;
  gate.release();
  const failed = await firstScan;
  assert.equal(failed.outcome, 'exception');
  assert.equal(await f.scanMarker(), overlapMarker);
  const afterFailure = await f.rows();
  const suspect = afterFailure.find((row) => row.id === failedWrite.id);
  assert.equal(suspect.status, 'sending');
  assert.equal(suspect.lease_token, held.find((row) => row.id === suspect.id).lease_token);
  assert.equal(afterFailure.find((row) => row.id === waiting.id).status, 'pending');
  assert.equal(afterFailure.filter((row) => row.status === 'sent').length, 3);
  assert.equal(f.providerCalls.length, 4); // no fifth claim after the write failed

  await f.db.prepare('DROP TRIGGER reject_delivery_result').run();
  f.now = suspect.lease_expires_at;
  const recovery = await f.scheduled();
  assert.equal(recovery.outcome, 'ok');
  const final = await f.rows();
  assert.ok(final.every((row) => row.status === 'sent' && row.lease_token === null && row.completed_at !== null));
  assert.equal(final.find((row) => row.id === suspect.id).attempts, 2);
  assert.equal(final.find((row) => row.id === waiting.id).attempts, 1);
  assert.equal(f.providerCalls.filter((body) => body === suspect.body).length, 2);
  assert.equal(f.providerCalls.length, 6);
  t.diagnostic(JSON.stringify({ overlap: overlapped.outcome, active: held.length, failedScan: failed.outcome,
    afterFailure: { sending: 1, pending: 1, sent: 3 }, recovered: recovery.outcome,
    final: { sent: final.length, recoveredAttempts: 2, providerRequests: f.providerCalls.length } }));
});

test('a late successful provider result cannot complete an expired or replaced lease', { timeout }, async (t) => {
  const f = await fixture(t);
  await target(f);
  await submit(f, 'expired-without-replacement');
  const gate = f.holdNext();
  const lateScan = f.scheduled();
  await gate.entered;
  const [expired] = await f.rows();
  f.now = expired.lease_expires_at;
  gate.release();
  await lateScan;
  assert.deepEqual(await f.rows(), [expired]);
  assert.equal(f.providerCalls.length, 1);

  const expiredRecovery = await f.scheduled();
  assert.equal(expiredRecovery.outcome, 'ok');
  assert.equal((await f.rows())[0].attempts, 2);
  await submit(f, 'replaced-before-result');
  const oldGate = f.holdNext();
  const oldScan = f.scheduled();
  await oldGate.entered;
  const old = (await f.rows()).find((row) => row.body === 'replaced-before-result');
  f.now = old.lease_expires_at;

  const newGate = f.holdNext();
  const newScan = f.scheduled();
  await newGate.entered;
  const replacement = (await f.rows()).find((row) => row.id === old.id);
  assert.equal(replacement.status, 'sending');
  assert.notEqual(replacement.lease_token, old.lease_token);
  assert.equal(replacement.attempts, 2);
  oldGate.release();
  await oldScan;
  assert.deepEqual((await f.rows()).find((row) => row.id === old.id), replacement);
  newGate.release(500);
  const takeover = await newScan;
  assert.equal(takeover.outcome, 'ok');
  const final = (await f.rows()).find((row) => row.id === old.id);
  assert.equal(final.status, 'retry');
  assert.equal(final.last_error, 'http_500');
  assert.equal(final.available_at, f.now + 10);
  t.diagnostic(JSON.stringify({ atExpiryKeptLease: true, replacementAttempts: replacement.attempts,
    afterOldSuccess: 'sending', newCompletion: final.status, error: final.last_error }));
});

test('a later claim uses the edited connection but never reroutes an accepted job', { timeout }, async (t) => {
  const f = await fixture(t);
  const original = await target(f);
  const id = await submit(f, 'accepted before edit');
  const first = f.holdNext();
  const scan = f.scheduled();
  assert.deepEqual(await first.entered, { path: '/ntfy', topic: 'alerts', hasToken: false });
  const fallback = await target(f, 'other');
  try {
    const edit = await f.request('PUT', `/api/targets/${original}`, {
      revision: 0, name: 'renamed', kind: 'ntfy', enabled: false,
      config: { server_base_url: 'https://provider.example/other', topic: 'corrected', access_token: randomBytes(16).toString('hex') },
    });
    assert.equal(edit.status, 200);
    assert.equal(edit.payload.enabled, false);
    assert.equal((await f.request('PUT', '/api/routing', {
      revision: 0,
      rules: [{ id: 'later', all: [{ field: 'priority', op: 'eq', value: 3 }], target_ids: [fallback] }],
    })).status, 200);
    assert.deepEqual(await f.request('POST', '/api/messages', { body: 'new explicit', target_ids: [original] }), {
      status: 400, payload: { detail: 'target_unavailable' },
    });
  } finally {
    first.release(503);
  }
  assert.equal((await scan).outcome, 'ok');
  const [delayed] = await f.rows();
  assert.equal(delayed.status, 'retry');
  f.now = delayed.available_at;
  const next = f.holdNext();
  const recovery = f.scheduled();
  assert.deepEqual(await next.entered, { path: '/other', topic: 'corrected', hasToken: true });
  next.release();
  assert.equal((await recovery).outcome, 'ok');
  const detail = await f.request('GET', `/api/messages/${id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.payload.routing_decision, { mode: 'defaults', rules_revision: 0, matched_rule_ids: [] });
  assert.deepEqual(detail.payload.deliveries.map(({ id, target_id, target_name, status, attempts, last_error }) =>
    ({ id, target_id, target_name, status, attempts, last_error })), [
    { id: delayed.id, target_id: original, target_name: 'ntfy', status: 'sent', attempts: 2, last_error: null },
  ]);
  const fresh = await submit(f, 'accepted after edit');
  const routed = await f.request('GET', `/api/messages/${fresh}`);
  assert.deepEqual(routed.payload.routing_decision, { mode: 'rules', rules_revision: 1, matched_rule_ids: ['later'] });
  assert.deepEqual(routed.payload.deliveries.map(({ target_id }) => target_id), [fallback]);
  assert.deepEqual(f.providerCalls, ['accepted before edit', 'accepted before edit']);
});

test('attempt budgets, backoff and failed-only manual retry retain cumulative attempts', { timeout }, async (t) => {
  const f = await fixture(t);
  await target(f);
  await submit(f, 'provider-fails');
  const [{ id }] = await f.rows();
  const retryUrl = `/api/deliveries/${id}/retry`;
  assert.deepEqual(await f.request('POST', retryUrl), {
    status: 409, payload: { detail: 'only_failed_deliveries_can_retry' },
  });
  assert.equal((await f.unauthorized('POST', retryUrl)).status, 401);
  assert.deepEqual(await f.request('POST', '/api/deliveries/unknown/retry'), {
    status: 404, payload: { detail: 'delivery_not_found' },
  });

  f.providerStatus = 503;
  const backoffs = [5, 10, 20, 40];
  for (let attempt = 1; attempt <= 5; attempt++) {
    assert.equal((await f.scheduled()).outcome, 'ok');
    const [row] = await f.rows();
    assert.equal(row.attempts, attempt);
    assert.equal(row.cycle_attempts, attempt);
    assert.equal(row.last_error, 'http_503');
    assert.equal(f.providerCalls.length, attempt);
    if (attempt === 5) {
      assert.equal(row.status, 'failed');
      assert.equal(row.completed_at, f.now);
    } else {
      assert.equal(row.status, 'retry');
      assert.equal(row.available_at, f.now + backoffs[attempt - 1]);
      f.now = row.available_at - 1;
      assert.equal((await f.scheduled()).outcome, 'ok');
      assert.equal(f.providerCalls.length, attempt);
      f.now = row.available_at;
    }
  }

  const retries = await Promise.all([f.request('POST', retryUrl), f.request('POST', retryUrl)]);
  assert.deepEqual(retries.map(({ status }) => status).sort(), [200, 409]);
  const retried = retries.find(({ status }) => status === 200);
  assert.equal(retried.status, 200);
  assert.equal(retried.payload.status, 'pending');
  assert.equal(retried.payload.attempts, 5);
  assert.equal(retried.payload.cycle_attempts, 0);
  assert.equal('lease_token' in retried.payload, false);
  assert.equal('lease_expires_at' in retried.payload, false);
  const [pending] = await f.rows();
  assert.equal(pending.completed_at, null);
  assert.equal(pending.status, 'pending');
  f.providerStatus = 204;
  assert.equal((await f.scheduled()).outcome, 'ok');
  const [sent] = await f.rows();
  assert.equal(sent.status, 'sent');
  assert.equal(sent.attempts, 6);
  assert.equal(sent.cycle_attempts, 1);
  assert.equal((await f.request('POST', retryUrl)).status, 409);
  t.diagnostic(JSON.stringify({ backoffSeconds: backoffs, terminalAttempts: 5,
    concurrentRetries: retries.map(({ status }) => status).sort(),
    afterRetry: { status: sent.status, total: sent.attempts, cycle: sent.cycle_attempts } }));
});

test('ntfy content at the attachment threshold fails permanently without affecting another target', { timeout }, async (t) => {
  const f = await fixture(t);
  const ntfy = await target(f);
  const gotify = await f.request('POST', '/api/targets', {
    name: 'Gotify', kind: 'gotify', config: { server_base_url: 'https://provider.example/other', app_token: 'fixture-token' },
  });
  assert.equal(gotify.status, 201);
  const body = '界'.repeat(1365) + 'a';
  const received = await f.request('POST', '/api/ingest', { body, target_ids: [ntfy, gotify.payload.id] });
  assert.equal(received.status, 201);
  const dns = f.dnsCalls;
  assert.equal((await f.scheduled()).outcome, 'ok');
  assert.deepEqual(f.providerCalls, [body]);
  assert.equal(f.dnsCalls - dns, 2, 'only Gotify resolves its destination');
  const detail = await f.request('GET', `/api/messages/${received.payload.message_id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.payload.body, body);
  const outcomes = detail.payload.deliveries.map(({ target_id, status, last_error, attempts }) =>
    ({ target_id, status, last_error, attempts }));
  assert.deepEqual(outcomes.find((row) => row.target_id === ntfy), {
    target_id: ntfy, status: 'failed', last_error: 'payload_too_large', attempts: 1,
  });
  assert.deepEqual(outcomes.find((row) => row.target_id === gotify.payload.id), {
    target_id: gotify.payload.id, status: 'sent', last_error: null, attempts: 1,
  });
});

test('batch retry reopens only selected failures with an existing target', { timeout }, async (t) => {
  const f = await fixture(t);
  const retained = await target(f);
  const retired = await target(f, 'other', false);
  for (const body of ['first', 'second', 'unchosen', 'already-sent', 'pending']) {
    await submit(f, body, [retained]);
  }
  await submit(f, 'target-deleted', [retired]);
  const byBody = async () => Object.fromEntries((await f.rows()).map((row) => [row.body, row]));
  const ids = await byBody();
  const previous = f.now - retentionSeconds - 1;
  const fail = (id) => f.db.prepare(`
    UPDATE deliveries SET status = 'failed', attempts = 5, cycle_attempts = 5,
      last_error = 'http_503', available_at = ?2, completed_at = ?2 WHERE id = ?1
  `).bind(id, previous);
  await f.db.batch([
    ...['first', 'second', 'unchosen', 'target-deleted'].map((body) => fail(ids[body].id)),
    f.db.prepare("UPDATE deliveries SET status = 'sent', completed_at = ?2 WHERE id = ?1")
      .bind(ids['already-sent'].id, f.now),
    f.db.prepare('UPDATE deliveries SET available_at = ?2 WHERE id = ?1').bind(ids.pending.id, f.now + 60),
    f.db.prepare('UPDATE targets SET enabled = 0 WHERE id = ?').bind(retained),
    f.db.prepare('DELETE FROM targets WHERE id = ?').bind(retired),
  ]);
  const before = await byBody();
  assert.equal(before['target-deleted'].target_id, null);
  assert.deepEqual(await f.request('POST', `/api/deliveries/${ids['target-deleted'].id}/retry`), {
    status: 409, payload: { detail: 'target_unavailable' },
  });

  const path = '/api/deliveries/retry';
  const missing = randomUUID();
  const selection = { delivery_ids: [ids.second.id, ids.pending.id, missing, ids.first.id,
    ids['target-deleted'].id, ids.second.id, ids['already-sent'].id] };
  assert.equal((await f.unauthorized('POST', path)).status, 401);
  for (const delivery_ids of [[], Array(101).fill(missing)]) {
    const invalid = await f.request('POST', path, { delivery_ids });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.payload.detail, 'validation_error');
  }
  const maximum = Array.from({ length: 100 }, () => randomUUID());
  assert.deepEqual(await f.request('POST', path, { delivery_ids: maximum }), {
    status: 200,
    payload: { results: maximum.map((delivery_id) => ({ delivery_id, status: 'skipped', reason: 'delivery_not_found' })) },
  });
  const submitted = await Promise.all([f.request('POST', path, selection), f.request('POST', path, selection)]);
  assert.deepEqual(submitted.map(({ status }) => status), [200, 200]);
  const skipped = (delivery_id, reason) => ({ delivery_id, status: 'skipped', reason });
  const expected = (eligible) => [
    eligible(ids.second.id),
    skipped(ids.pending.id, 'only_failed_deliveries_can_retry'),
    skipped(missing, 'delivery_not_found'),
    eligible(ids.first.id),
    skipped(ids['target-deleted'].id, 'target_unavailable'),
    skipped(ids['already-sent'].id, 'only_failed_deliveries_can_retry'),
  ];
  submitted.sort((a, b) => a.payload.results[0].status.localeCompare(b.payload.results[0].status));
  assert.deepEqual(submitted, [
    { status: 200, payload: { results: expected((delivery_id) => ({ delivery_id, status: 'requeued' })) } },
    { status: 200, payload: { results: expected((id) => skipped(id, 'only_failed_deliveries_can_retry')) } },
  ]);
  assert.equal(f.providerCalls.length, 0);
  const queued = await byBody();
  for (const body of ['first', 'second']) {
    assert.deepEqual(queued[body], { ...before[body], status: 'pending', cycle_attempts: 0,
      available_at: f.now, completed_at: null });
  }
  for (const body of ['unchosen', 'already-sent', 'pending', 'target-deleted']) {
    assert.deepEqual(queued[body], before[body]);
  }

  assert.equal((await f.scheduled()).outcome, 'ok');
  assert.deepEqual(f.providerCalls.sort(), ['first', 'second']);
  assert.deepEqual(await f.request('POST', '/api/cleanup'), { status: 200, payload: { deleted: 0 } });
  const finished = await byBody();
  assert.equal(finished.first.attempts, 6);
  assert.equal(finished.first.status, 'sent');
  assert.deepEqual(finished['target-deleted'], before['target-deleted']);
});

test('target deletion and batch retry serialize without orphaning an active delivery', { timeout }, async (t) => {
  const f = await fixture(t);
  const targetId = await target(f);
  const targetPath = `/api/targets/${targetId}`;
  await submit(f, 'racing delivery', [targetId]);
  const [delivery] = await f.rows();
  const activeBlocked = { status: 409, payload: { detail: 'target_has_unfinished_deliveries' } };

  // Exercise the guard through the HTTP API even for an in-flight lease or a delayed retry.
  for (const status of ['pending', 'sending', 'retry']) {
    await f.db.prepare(`
      UPDATE deliveries SET status = ?2,
        lease_token = CASE WHEN ?2 = 'sending' THEN 'fixture-lease' END,
        lease_expires_at = CASE WHEN ?2 = 'sending' THEN ?3 + 30 END
      WHERE id = ?1
    `).bind(delivery.id, status, f.now).run();
    assert.deepEqual(await f.request('DELETE', targetPath), activeBlocked, status);
  }
  await f.db.prepare(`
    UPDATE deliveries SET status = 'failed', attempts = 5, cycle_attempts = 5,
      last_error = 'http_503', completed_at = ?2 WHERE id = ?1
  `).bind(delivery.id, f.now - 1).run();
  const [failed] = await f.rows();

  const [removed, retried] = await Promise.all([
    f.request('DELETE', targetPath),
    f.request('POST', '/api/deliveries/retry', { delivery_ids: [delivery.id] }),
  ]);
  const [current] = await f.rows();
  const targets = await f.request('GET', '/api/targets');
  assert.equal(targets.status, 200);
  if (removed.status === 204) {
    assert.deepEqual(retried, { status: 200, payload: { results: [
      { delivery_id: delivery.id, status: 'skipped', reason: 'target_unavailable' },
    ] } });
    assert.deepEqual(current, { ...failed, target_id: null });
    assert.deepEqual(targets.payload.targets, []);
  } else {
    assert.deepEqual(removed, activeBlocked);
    assert.deepEqual(retried, { status: 200, payload: { results: [
      { delivery_id: delivery.id, status: 'requeued' },
    ] } });
    assert.deepEqual(current, { ...failed, status: 'pending', cycle_attempts: 0, available_at: f.now, completed_at: null });
    assert.deepEqual(targets.payload.targets.map(({ id }) => id), [targetId]);
  }
  assert.deepEqual(f.providerCalls, []);
});

test('manual cleanup removes only fully successful messages older than retention', { timeout }, async (t) => {
  const f = await fixture(t);
  const first = await target(f);
  const other = await target(f, 'other');
  const old = await submit(f, 'all-old', [first, other]);
  const failed = await submit(f, 'mixed-failure', [first, other]);
  const pending = await submit(f, 'mixed-pending', [first, other]);
  const recent = await submit(f, 'recent', [first]);
  const atCutoff = await submit(f, 'at-cutoff', [first]);
  f.now += retentionSeconds;
  const cutoff = f.now - retentionSeconds;
  const setStatus = (status, completed, message, targetId) => f.db.prepare(`
    UPDATE deliveries SET status = ?1, completed_at = ?2
    WHERE message_id = ?3 AND (?4 IS NULL OR target_id = ?4)
  `).bind(status, completed, message, targetId);
  await f.db.batch([
    setStatus('sent', cutoff - 1, old, null),
    setStatus('sent', cutoff - 1, failed, first),
    setStatus('failed', cutoff - 1, failed, other),
    setStatus('sent', cutoff - 1, pending, first),
    setStatus('sent', f.now, recent, first),
    setStatus('sent', cutoff, atCutoff, first),
  ]);
  assert.equal((await f.unauthorized('POST', '/api/cleanup')).status, 401);
  const cleanup = await f.request('POST', '/api/cleanup');
  assert.deepEqual(cleanup, { status: 200, payload: { deleted: 1 } });
  const retained = (await f.rows()).map(({ body, status }) => `${body}:${status}`).sort();
  assert.deepEqual(retained, [
    'at-cutoff:sent', 'mixed-failure:failed', 'mixed-failure:sent',
    'mixed-pending:pending', 'mixed-pending:sent', 'recent:sent',
  ]);
  assert.equal(await f.db.prepare('SELECT COUNT(*) AS total FROM messages').first('total'), 4);
  assert.equal(await f.db.prepare('SELECT COUNT(*) AS total FROM routing_decisions').first('total'), 4);
  assert.equal((await f.request('POST', '/api/cleanup')).payload.deleted, 0);
  const replacement = await submit(f, 'all-old', [first, other]);
  assert.notEqual(replacement, old, 'cleanup ends idempotency protection only for removed receipts');
  assert.equal((await f.rows()).filter((row) => row.message_id === replacement && row.status === 'pending').length, 2);
  assert.deepEqual(await f.request('POST', '/api/ingest', {
    body: 'mixed-failure', idempotency_key: 'mixed-failure', target_ids: [first, other],
  }), { status: 200, payload: { message_id: failed, duplicate: true } });
  t.diagnostic(JSON.stringify({ cleanup, retained, retainedRoutingDecisions: 4 }));
});

test('empty scans are healthy; stale scheduling and D1 failures report different health', { timeout }, async (t) => {
  const f = await fixture(t);
  // HEAD-based monitors see the GET status without a body; other methods list both.
  const probe = async (method) => {
    const response = await fetch(new URL('/health', f.base), { method });
    return { status: response.status, body: await response.text(), allow: response.headers.get('allow') };
  };
  const notScanned = await f.request('GET', '/health');
  assert.equal(notScanned.status, 503);
  assert.equal(notScanned.payload.database, 'connected');
  assert.deepEqual(notScanned.payload.scheduler, { status: 'not_scanned', last_success_at: null, due_count: 0 });
  assert.deepEqual(await probe('HEAD'), { status: 503, body: '', allow: null });

  assert.equal((await f.scheduled()).outcome, 'ok');
  assert.deepEqual(await probe('HEAD'), { status: 200, body: '', allow: null });
  assert.deepEqual(await probe('OPTIONS'), { status: 405, body: '{"detail":"Method Not Allowed"}', allow: 'GET, HEAD' });
  const active = await f.request('GET', '/health');
  assert.equal(active.status, 200);
  assert.equal(active.payload.scheduler.status, 'active');
  assert.equal(Date.parse(active.payload.scheduler.last_success_at), f.now * 1000);
  assert.equal(active.payload.scheduler.due_count, 0);
  assert.equal(f.providerCalls.length, 0);

  await target(f);
  await submit(f, 'due-for-health');
  f.now += 181;
  const stale = await f.request('GET', '/health');
  assert.equal(stale.status, 503);
  assert.equal(stale.payload.database, 'connected');
  assert.equal(stale.payload.scheduler.status, 'stale');
  assert.equal(stale.payload.scheduler.due_count, 1);
  await f.db.prepare('DROP TABLE delivery_scan_state').run();
  const unavailable = await f.request('GET', '/health');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.payload.database, 'unavailable');
  t.diagnostic(JSON.stringify({ notScanned, active, stale, unavailable }));
});

test('claim and health read live work rather than terminal history', { timeout }, async (t) => {
  const f = await fixture(t);
  const { outputFiles: [storeModule] } = await build({
    entryPoints: [fileURLToPath(new URL('../src/delivery-store.ts', import.meta.url))],
    format: 'esm',
    bundle: true,
    write: false,
  });
  const { DeliveryStore } = await import(`data:text/javascript,${encodeURIComponent(storeModule.text)}`);
  const targetId = await target(f);
  const fingerprint = await f.db.prepare('SELECT fingerprint FROM target_config_key').first('fingerprint');
  const options = { ...deliveryPolicy, now: f.now, fingerprint };
  let rowsRead = 0;
  const countRows = ({ rows_read }) => {
    assert.ok(Number.isSafeInteger(rows_read), 'D1 did not report rows_read');
    rowsRead += rows_read;
  };
  const store = new DeliveryStore({
    prepare(sql) {
      return {
        bind(...args) {
          const statement = f.db.prepare(sql).bind(...args);
          return {
            statement,
            async first() {
              // D1 first() drops metadata; read the same query through all().
              const { results, meta } = await statement.all();
              countRows(meta);
              return results[0] ?? null;
            },
          };
        },
      };
    },
    async batch(statements) {
      const results = await f.db.batch(statements.map(({ statement }) => statement));
      for (const { meta } of results) countRows(meta);
      return results;
    },
  });
  const measureEmptyQueue = async () => {
    rowsRead = 0;
    assert.equal((await store.health(f.now)).due_count, 0);
    const health = rowsRead;
    rowsRead = 0;
    assert.deepEqual(await store.claim(options), []);
    return { health, claim: rowsRead };
  };

  const emptyHistory = await measureEmptyQueue();
  const historySize = 2_000;
  await f.db.batch([
    f.db.prepare(`
      WITH RECURSIVE history(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM history WHERE n < ?1)
      INSERT INTO messages (id, title, body, priority, received_at, content_hash)
      SELECT 'history-' || n, '', 'completed', 3, ?2, 'unused' FROM history
    `).bind(historySize, f.now - retentionSeconds - 1),
    f.db.prepare(`
      INSERT INTO deliveries (id, message_id, target_id, target_name, kind, status, attempts, cycle_attempts,
                              available_at, created_at, updated_at, completed_at)
      SELECT id, id, ?, 'ntfy', 'ntfy', 'sent', 1, 1, received_at, received_at, received_at, received_at
      FROM messages
    `).bind(targetId),
  ]);
  const retainedHistory = await measureEmptyQueue();
  t.diagnostic(JSON.stringify({ historySize, rowsRead: { emptyHistory, retainedHistory } }));
  assert.deepEqual(retainedHistory, emptyHistory);

  const max = deliveryPolicy.maxAttempts;
  const scenarios = [
    ['ready', 'pending', 0, f.now, null],
    ['backoff', 'retry', 1, f.now + 1, null],
    ['exhausted', 'retry', max, f.now + 1, null],
    ['expired', 'sending', 1, f.now, f.now],
    ['missing-expiry', 'sending', max, f.now, null],
    ['unexpired', 'sending', 1, f.now, f.now + 1],
  ];
  for (const [body, status, attempts, availableAt, expiresAt] of scenarios) {
    const message = await submit(f, body);
    await f.db.prepare(`
      UPDATE deliveries SET status = ?1, attempts = ?2, cycle_attempts = ?2, available_at = ?3,
          lease_expires_at = ?4, lease_token = CASE WHEN ?1 = 'sending' THEN 'old-lease' END
      WHERE message_id = ?5
    `).bind(status, attempts, availableAt, expiresAt, message).run();
  }
  assert.equal((await store.health(f.now)).due_count, 3);
  const claims = await store.claim(options);
  assert.deepEqual(claims.map(({ message, attempts }) => [message.body, attempts]).sort(), [
    ['expired', 2], ['ready', 1],
  ]);
  assert.equal((await store.health(f.now)).due_count, 0);
  const { results } = await f.db.prepare(`
    SELECT m.body, d.status, d.last_error FROM deliveries d JOIN messages m ON m.id = d.message_id
    WHERE m.body IN ('backoff', 'exhausted', 'missing-expiry', 'unexpired') ORDER BY m.body
  `).all();
  assert.deepEqual(results, [
    { body: 'backoff', status: 'retry', last_error: null },
    { body: 'exhausted', status: 'failed', last_error: 'attempts_exhausted' },
    { body: 'missing-expiry', status: 'failed', last_error: 'interrupted' },
    { body: 'unexpired', status: 'sending', last_error: null },
  ]);
});

test('wrong encryption key cannot claim tasks or advance scan health', { timeout }, async (t) => {
  const f = await fixture(t, { alternateKey: true });
  await target(f);
  await submit(f, 'waiting-for-correct-key');
  const unclaimed = await f.rows();
  const dns = f.dnsCalls;
  const wrongKey = await f.wrongKeyScan();
  assert.equal(wrongKey.outcome, 'exception');
  assert.deepEqual(await f.rows(), unclaimed);
  assert.equal(unclaimed[0].status, 'pending');
  assert.equal(unclaimed[0].attempts, 0);
  assert.equal(f.dnsCalls, dns);
  assert.equal(f.providerCalls.length, 0);
  assert.equal(await f.scanMarker(), null);

  assert.equal((await f.scheduled()).outcome, 'ok');
  assert.equal((await f.rows())[0].status, 'sent');
  t.diagnostic(JSON.stringify({ wrongKey: wrongKey.outcome, unchanged: { status: 'pending', attempts: 0 },
    dnsRequestsBeforeClaim: 0, providerRequestsBeforeClaim: 0, validScan: 'sent' }));
});

test('unsupported legacy destinations keep their original receipts and fail without sending', { timeout }, async (t) => {
  const f = await fixture(t);
  const original = await target(f);
  const message = await submit(f, 'legacy-pending', [original]);
  // Model an existing phase-two target from before the egress policy change.
  const ciphertext = await f.encrypt({ server_base_url: 'https://provider.example:8443/ntfy', topic: 'alerts' });
  await f.db.prepare('UPDATE targets SET config_encrypted = ?, egress_policy = 0 WHERE id = ?')
    .bind(ciphertext, original).run();
  await target(f, 'other');
  const dns = f.dnsCalls;
  const [delivery] = await f.rows();
  const scanned = await f.scheduled();
  assert.equal(scanned.outcome, 'ok');
  const [failed] = await f.rows();
  assert.equal(failed.id, delivery.id);
  assert.equal(failed.message_id, message);
  assert.equal(failed.target_id, original);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.last_error, 'unsupported_target');
  assert.equal(failed.attempts, 1);
  assert.equal(f.providerCalls.length, 0);
  assert.equal(f.dnsCalls, dns);
  assert.deepEqual(await f.db.prepare('SELECT config_encrypted FROM targets WHERE id = ?').bind(original).first(), {
    config_encrypted: ciphertext,
  });
  assert.equal(await f.db.prepare('SELECT COUNT(*) AS count FROM routing_decisions WHERE message_id = ?')
    .bind(message).first('count'), 1);
  t.diagnostic(JSON.stringify({ scheduled: scanned.outcome, retained: { message: 1, decision: 1,
    delivery: failed.status, originalTarget: true }, error: failed.last_error, providerRequests: 0 }));
});
