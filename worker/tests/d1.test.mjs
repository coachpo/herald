import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response as MiniflareResponse } from 'miniflare';
import { decryptConfig, encryptConfig } from '../src/security.ts';

const root = new URL('../', import.meta.url);
const migrations = new URL('migrations/', root);
const version = (await readFile(new URL('../VERSION', root), 'utf8')).trim();
const adminToken = randomBytes(32).toString('base64url');
const ingestToken = randomBytes(32).toString('base64url');
const encryptionKey = randomBytes(32).toString('base64url');
const ingest = '/api/ingest';
const messages = '/api/messages';
const routing = '/api/routing';
const targets = '/api/targets';
const timeout = 20_000;
let scratch;
let workerSource;

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'herald-worker-tests-'));
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./fixture-worker.ts', import.meta.url))],
    format: 'esm',
    bundle: true,
    platform: 'neutral',
    external: ['node:*'],
    write: false,
  });
  workerSource = outputFiles[0].text;
});

after(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function simulatedDns(request) {
  const url = new URL(request.url);
  const name = url.searchParams.get('name');
  const type = url.searchParams.get('type');
  assert.equal(url.origin + url.pathname, 'https://cloudflare-dns.com/dns-query');
  assert.equal(request.headers.get('accept'), 'application/dns-json');
  assert.ok(type === '1' || type === '28');
  const v4 = '8.8.8.8';
  const v6 = '2606:4700:4700::1111';
  let address;
  switch (name) {
    case 'public.example': address = type === '1' ? v4 : v6; break;
    case 'mixed.example': address = type === '1' ? v4 : '::ffff:10.0.0.1'; break;
    case 'ipv4-only.example': address = type === '1' ? v4 : undefined; break;
    case 'broken-family.example':
      if (type === '28') return MiniflareResponse.json({ Status: 2 });
      address = v4;
      break;
    default: throw new Error('unexpected network request from test Worker');
  }
  return MiniflareResponse.json({
    Status: 0,
    ...(address ? { Answer: [{ type: Number(type), data: address }] } : {}),
  });
}

async function fixture(t, { alternateKey, outbound = simulatedDns, tokens = [adminToken, ingestToken], beforeMigration } = {}) {
  let gate;
  const databaseId = randomUUID();
  const worker = (name, key) => ({
    dev: {
      outboundService: {
        type: 'fetcher',
        handler: outbound,
      },
    },
    config: {
      name,
      compatibilityDate: '2026-12-07',
      manifest: {
        mainModule: 'fixture.mjs',
        modules: { 'fixture.mjs': { type: 'esm', contents: workerSource } },
      },
      env: {
        DB: { type: 'd1', id: databaseId, dev: { remote: false } },
        ...(tokens[0] !== undefined ? { HERALD_ADMIN_TOKEN: { type: 'text', value: tokens[0] } } : {}),
        ...(tokens[1] !== undefined ? { HERALD_INGEST_TOKEN: { type: 'text', value: tokens[1] } } : {}),
        HERALD_ENCRYPTION_KEY: { type: 'text', value: key },
        TEST_CONTROL: {
          type: 'fetcher',
          async handler() {
            if (gate && gate.remaining > 0) {
              if (--gate.remaining === 0) gate.entered.resolve();
              await gate.released.promise;
            }
            return new Response(null, { status: 204 });
          },
        },
      },
    },
  });
  const secondWorkerName = 'herald-different-key';
  const mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    resourceTmpPath: join(scratch, randomUUID()),
    workers: [
      worker('herald-d1-tests', encryptionKey),
      ...(alternateKey ? [worker(secondWorkerName, alternateKey)] : []),
    ],
  });
  t.after(async () => {
    gate?.released.resolve();
    await mf.dispose();
  });
  const base = await mf.ready;
  assert.equal(base.hostname, '127.0.0.1');
  const db = await mf.getD1Database('DB');
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
    if (file === beforeMigration) break;
    const sql = await readFile(new URL(file, migrations), 'utf8');
    await db.batch([db.prepare(sql)]);
  }

  const makeRequest = (send) => async (method, path, body, token = path === ingest ? ingestToken : adminToken) => {
    const response = await send(new URL(path, base).href, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout / 2)]),
    });
    return {
      status: response.status,
      payload: response.status === 204 ? null : await response.json(),
    };
  };
  const otherWorker = alternateKey ? await mf.getWorker(secondWorkerName) : null;

  function pauseReceipts(count = 1) {
    assert.equal(gate, undefined);
    const barrier = { remaining: count, entered: Promise.withResolvers(), released: Promise.withResolvers() };
    gate = barrier;
    return {
      entered: barrier.entered.promise,
      release() {
        gate = undefined;
        barrier.released.resolve();
      },
    };
  }

  return {
    base, db, request: makeRequest(fetch), pauseReceipts,
    alternateRequest: otherWorker && makeRequest(otherWorker.fetch.bind(otherWorker)),
    totals: () => db.prepare(`
      SELECT (SELECT count(*) FROM messages) AS messages,
             (SELECT count(idempotency_key) FROM messages) AS idempotency_keys,
             (SELECT count(*) FROM routing_decisions) AS routing_decisions,
             (SELECT count(*) FROM deliveries) AS deliveries
    `).first(),
  };
}

const rejected = (status, detail) => ({ status, payload: { detail } });
const targetValidation = (field, code) => ({ status: 422, payload: { detail: 'validation_error', errors: [{ field, code }] } });
const expectedTotals = (messages, deliveries) => ({
  messages, idempotency_keys: messages, routing_decisions: messages, deliveries,
});
const zeroRows = expectedTotals(0, 0);
const rule = (id, target_ids, enabled = true) => ({
  id, target_ids, enabled, all: [{ field: 'priority', op: 'eq', value: 3 }],
});
const ntfy = (name, is_default = false) => ({
  name, is_default, kind: 'ntfy',
  config: { server_base_url: 'https://public.example/prefix', topic: 'alerts' },
});
const decision = (mode, rules_revision, matched_rule_ids = []) => ({ mode, rules_revision, matched_rule_ids });

async function createTarget(request, payload) {
  const result = await request('POST', targets, payload);
  assert.equal(result.status, 201, JSON.stringify(result.payload));
  assert.equal(typeof result.payload.id, 'string');
  assert.equal(result.payload.revision, 0);
  return result.payload;
}

async function receipt(db, key) {
  const { results: rows } = await db.prepare(`
    SELECT m.id, m.idempotency_key, m.body, m.content_hash, r.routing_decision_json
    FROM messages AS m JOIN routing_decisions AS r ON r.message_id = m.id
    WHERE m.idempotency_key = ?
  `).bind(key).all();
  const { results: deliveries } = await db.prepare(`
    SELECT d.target_id, d.target_name, d.kind, d.status FROM deliveries AS d
    JOIN messages AS m ON m.id = d.message_id
    WHERE m.idempotency_key = ? ORDER BY d.target_id
  `).bind(key).all();
  return { rows, deliveries };
}

function assertReceipt(state, accepted, expectedDecision, expectedTargets) {
  assert.equal(accepted.status, 201, JSON.stringify(accepted.payload));
  assert.equal(accepted.payload.duplicate, false);
  assert.equal(state.rows.length, 1);
  assert.equal(state.rows[0].id, accepted.payload.message_id);
  assert.match(state.rows[0].content_hash, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(state.rows[0].routing_decision_json), expectedDecision);
  assert.deepEqual(state.deliveries, expectedTargets.map(({ id, name, kind }) => ({
    target_id: id, target_name: name, kind, status: 'pending',
  })).sort((a, b) => a.target_id.localeCompare(b.target_id)));
}

test('empty migrations and a later delivery constraint roll back the entire receipt', { timeout }, async (t) => {
  const { request, db, totals } = await fixture(t);
  const initial = await request('GET', routing);
  assert.deepEqual(initial, { status: 200, payload: { revision: 0, rules: [] } });
  assert.deepEqual(await totals(), zeroRows);
  assert.deepEqual(await request('GET', '/health'), {
    status: 503,
    payload: {
      status: 'degraded', database: 'connected', version,
      scheduler: { status: 'not_scanned', last_success_at: null, due_count: 0 },
    },
  });
  const a = await createTarget(request, ntfy('first', true));
  const b = await createTarget(request, ntfy('second', true));
  const input = { body: 'Atomic receipt', idempotency_key: 'batch-failure' };

  // Only the second selected delivery can trigger this: the parent and one
  // delivery must be visible to the trigger. Inserting that same parent/target
  // pair with a different id violates the real UNIQUE(message_id, target_id).
  await db.prepare(`
    CREATE TRIGGER reject_later_delivery BEFORE INSERT ON deliveries
    WHEN NEW.id != 'constraint-probe'
      AND EXISTS (
        SELECT 1 FROM messages WHERE id = NEW.message_id AND idempotency_key = 'batch-failure'
      )
      AND EXISTS (SELECT 1 FROM deliveries WHERE message_id = NEW.message_id)
    BEGIN
      INSERT INTO deliveries (
        id, message_id, target_id, target_name, kind, status, available_at, created_at, updated_at
      )
      SELECT 'constraint-probe', message_id, target_id, target_name, kind, status,
             available_at, created_at, updated_at
      FROM deliveries WHERE message_id = NEW.message_id LIMIT 1;
    END
  `).run();

  const failed = await request('POST', ingest, input);
  assert.deepEqual(failed, rejected(503, 'storage_unavailable'));
  const afterFailure = await totals();
  assert.deepEqual(afterFailure, zeroRows);
  await db.prepare('DROP TRIGGER reject_later_delivery').run();
  const accepted = await request('POST', ingest, input);
  assertReceipt(await receipt(db, input.idempotency_key), accepted, decision('defaults', 0), [a, b]);
  const afterSuccess = await totals();
  assert.deepEqual(afterSuccess, expectedTotals(1, 2));
  t.diagnostic(JSON.stringify({ initial, failed, afterFailure, accepted, afterSuccess, delivery_status: 'pending' }));
});

test('invalid Worker authentication configuration is unavailable, not unauthorized', { timeout }, async (t) => {
  const protectedPaths = [
    ['GET', '/api/session', adminToken],
    ['POST', ingest, ingestToken],
  ];
  for (const [label, tokens] of [
    ['missing admin', [undefined, ingestToken]],
    ['undersized ingest', [adminToken, 'short-test-token']],
    ['shared', [adminToken, adminToken]],
    ['valid', [adminToken, ingestToken]],
  ]) {
    await t.test(label, async (t) => {
      const { base } = await fixture(t, { tokens });
      for (const [method, path, submitted] of protectedPaths) {
        const valid = label === 'valid';
        const response = await fetch(new URL(path, base), {
          method,
          headers: { authorization: `Bearer ${valid ? 'wrong-test-token' : submitted}` },
          signal: t.signal,
        });
        assert.deepEqual([response.status, response.headers.get('www-authenticate'), await response.json()], valid
          ? [401, 'Bearer', { detail: 'invalid_token' }]
          : [503, null, { detail: 'auth_not_configured' }]);
      }
      const health = await fetch(new URL('/health', base), { signal: t.signal });
      assert.deepEqual([health.status, await health.json()], [503, {
        status: 'degraded', database: 'connected', version,
        scheduler: { status: 'not_scanned', last_success_at: null, due_count: 0 },
      }]);
    });
  }
});

test('cross-API simultaneous contenders share a receipt and replay survives rule changes', { timeout }, async (t) => {
  const { request, db, totals, pauseReceipts } = await fixture(t);
  const a = await createTarget(request, ntfy('a', true));
  const b = await createTarget(request, ntfy('b', true));
  const c = await createTarget(request, ntfy('c'));

  const input = { body: 'Equivalent', idempotency_key: 'same-content' };
  const wrong = await Promise.all([
    request('POST', ingest, input, adminToken),
    request('POST', messages, input, ingestToken),
  ]);
  assert.deepEqual(wrong, [rejected(401, 'invalid_token'), rejected(401, 'invalid_token')]);
  assert.deepEqual(await request('POST', messages, { ...input, target_ids: [] }), rejected(400, 'no_targets'));
  assert.deepEqual(await totals(), zeroRows);

  const replayGate = pauseReceipts(8);
  const requests = Promise.all(Array.from({ length: 8 }, (_, i) =>
    request('POST', i % 2 === 0 ? ingest : messages, i % 2 === 0 ? input : {
      ...input, title: '', priority: 3, target_ids: null,
    })));
  await replayGate.entered;
  replayGate.release();
  const replies = await requests;
  const accepted = replies.find(({ status }) => status === 201);
  assert.deepEqual(replies.map(({ status }) => status).sort(), [200, 200, 200, 200, 200, 200, 200, 201]);
  for (const { status, payload } of replies) {
    assert.deepEqual(payload, { message_id: accepted.payload.message_id, duplicate: status === 200 });
  }
  const before = await receipt(db, input.idempotency_key);
  assertReceipt(before, accepted, decision('defaults', 0), [a, b]);
  assert.deepEqual(await totals(), expectedTotals(1, 2));

  const different = [
    { body: 'left', idempotency_key: 'different-content', target_ids: [a.id, b.id] },
    { body: 'right', idempotency_key: 'different-content', target_ids: [b.id, a.id, b.id] },
  ];
  const conflictGate = pauseReceipts(2);
  const contenders = Promise.all([
    request('POST', ingest, different[0]), request('POST', messages, different[1]),
  ]);
  await conflictGate.entered;
  conflictGate.release();
  const conflicted = await contenders;
  assert.deepEqual(conflicted.map(({ status }) => status).sort(), [201, 409]);
  const winner = conflicted.findIndex(({ status }) => status === 201);
  assert.deepEqual(conflicted[1 - winner], rejected(409, 'idempotency_conflict'));
  const written = await receipt(db, 'different-content');
  assertReceipt(written, conflicted[winner], decision('explicit', null), [a, b]);
  assert.equal(written.rows[0].body, different[winner].body);
  const equivalent = { ...different[winner], target_ids: different[1 - winner].target_ids };
  assert.deepEqual(await request('POST', winner === 0 ? messages : ingest, equivalent), {
    status: 200, payload: { message_id: conflicted[winner].payload.message_id, duplicate: true },
  });
  assert.deepEqual(await request('POST', ingest, { ...equivalent, target_ids: [a.id] }), rejected(409, 'idempotency_conflict'));
  const counts = await totals();
  assert.deepEqual(counts, expectedTotals(2, 4));

  const edit = await request('PUT', routing, { revision: 0, rules: [rule('new', [c.id])] });
  assert.equal(edit.status, 200);
  assert.equal(edit.payload.revision, 1);
  const replay = await request('POST', messages, input);
  assert.deepEqual(replay, { status: 200, payload: { message_id: accepted.payload.message_id, duplicate: true } });
  assert.deepEqual(await receipt(db, input.idempotency_key), before);
  assert.deepEqual(await totals(), counts);
  const fresh = await request('POST', ingest, { ...input, idempotency_key: 'after-rule-change' });
  assertReceipt(await receipt(db, 'after-rule-change'), fresh, decision('rules', 1, ['new']), [c]);
  t.diagnostic(JSON.stringify({
    wrongTokens: wrong.map(({ status }) => status),
    replayStatuses: replies.map(({ status }) => status), messageId: accepted.payload.message_id,
    conflicted, counts, editRevision: edit.payload.revision, replay,
    originalDecision: JSON.parse(before.rows[0].routing_decision_json),
  }));
});

test('revision CAS and receipt fences reject stale rule and target snapshots', { timeout }, async (t) => {
  const { request, db, totals, pauseReceipts } = await fixture(t);
  const a = await createTarget(request, ntfy('default', true));
  const b = await createTarget(request, ntfy('b'));
  const c = await createTarget(request, ntfy('c'));
  const d = await createTarget(request, ntfy('d'));
  const proposals = [[rule('left', [a.id, b.id])], [rule('right', [a.id, c.id])]];
  const saves = await Promise.all(proposals.map((rules) => request('PUT', routing, { revision: 0, rules })));
  assert.deepEqual(saves.map(({ status }) => status).sort(), [200, 409]);
  const winner = saves.findIndex(({ status }) => status === 200);
  assert.deepEqual(saves[1 - winner], rejected(409, 'routing_changed'));
  const saved = await db.prepare('SELECT revision, rules_json FROM routing_config WHERE id = 1').first();
  assert.equal(saved.revision, 1);
  assert.deepEqual(JSON.parse(saved.rules_json)[0].target_ids, proposals[winner][0].target_ids.toSorted());
  assert.deepEqual((await request('GET', routing)).payload, saves[winner].payload);

  const rulesGate = pauseReceipts();
  const racing = request('POST', ingest, { body: 'Recompute after a routing write', idempotency_key: 'rule-race' });
  await rulesGate.entered;
  const updated = await request('PUT', routing, {
    revision: 1, rules: [rule('second', [b.id, c.id, b.id]), rule('third', [c.id, d.id])],
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.payload.revision, 2);
  assert.deepEqual(await totals(), zeroRows);
  rulesGate.release();
  const received = await racing;
  const ruleRows = await receipt(db, 'rule-race');
  assertReceipt(ruleRows, received, decision('rules', 2, ['second', 'third']), [b, c, d]);

  const targetGate = pauseReceipts();
  const targetRace = request('POST', messages, { body: 'Recompute after a target write', idempotency_key: 'target-race' });
  await targetGate.entered;
  const renamed = await request('PUT', `${targets}/${b.id}`, { ...ntfy('renamed'), revision: b.revision });
  assert.equal(renamed.status, 200);
  assert.equal((await request('GET', routing)).payload.revision, 2);
  targetGate.release();
  const targetReceived = await targetRace;
  const targetRows = await receipt(db, 'target-race');
  assertReceipt(targetRows, targetReceived, decision('rules', 2, ['second', 'third']), [renamed.payload, c, d]);

  const cPath = `${targets}/${c.id}`;
  const disablingRaces = [];
  let revision = c.revision;
  for (const [method, targetUpdate, status] of [
    ['PUT', { ...ntfy('c'), enabled: false }, 200],
    ['PATCH', { enabled: false }, 204],
  ]) {
    const key = `unavailable-race-${method}`;
    const disablingGate = pauseReceipts();
    const pending = request('POST', ingest, { body: 'No partial delivery or fallback', idempotency_key: key });
    await disablingGate.entered;
    try {
      assert.equal((await request(method, cPath, { ...targetUpdate, revision })).status, status);
    } finally {
      disablingGate.release();
    }
    const unavailable = await pending;
    assert.deepEqual(unavailable, rejected(400, 'target_unavailable'));
    assert.deepEqual(await receipt(db, key), { rows: [], deliveries: [] });
    disablingRaces.push({ method, ...unavailable });
    assert.equal((await request('PATCH', cPath, { enabled: true, revision: ++revision })).status, 204);
    revision++;
  }
  const final = await totals();
  assert.deepEqual(final, expectedTotals(2, 6));
  t.diagnostic(JSON.stringify({
    saveStatuses: saves.map(({ status }) => status), losingSave: saves[1 - winner], savedRevision: saved.revision,
    ruleRace: { status: received.status, revision: updated.payload.revision, deliveries: ruleRows.deliveries },
    targetRace: { status: targetReceived.status, revision: 2, deliveries: targetRows.deliveries },
    disablingRaces, final,
  }));
});

test('target management encrypts credentials and enforces references and DNS policy', { timeout }, async (t) => {
  const { request, db, totals } = await fixture(t);
  const deviceKey = randomBytes(24).toString('base64url');
  const config = { server_base_url: 'https://public.example:443/path/', device_key: deviceKey };
  const bark = { name: 'bark', kind: 'bark', config, is_default: true };
  const created = await createTarget(request, bark);
  assert.deepEqual(created.config, { server_base_url: 'https://public.example:443/path' });
  const stored = await db.prepare('SELECT config_encrypted FROM targets WHERE id = ?').bind(created.id).first();
  assert.ok(stored.config_encrypted);
  assert.equal(stored.config_encrypted.includes(deviceKey), false);
  assert.equal(stored.config_encrypted.includes('public.example'), false);

  const url = `${targets}/${created.id}`;
  // The parsed publish address is unchanged despite the hostname casing,
  // default port and trailing slash; preserve the saved key when omitted.
  const preserved = await request('PUT', url, {
    ...bark, name: 'renamed', revision: created.revision, config: { server_base_url: 'https://PUBLIC.example/path//' },
  });
  assert.equal(preserved.status, 200, JSON.stringify(preserved.payload));
  assert.deepEqual(preserved.payload.config, { server_base_url: 'https://PUBLIC.example/path' });
  const updatedCiphertext = await db.prepare('SELECT config_encrypted FROM targets WHERE id = ?').bind(created.id).first();
  assert.ok(updatedCiphertext.config_encrypted !== stored.config_encrypted);
  const updatedConfig = await decryptConfig(updatedCiphertext.config_encrypted, encryptionKey);
  assert.ok(updatedConfig.device_key === deviceKey, 'editing without a device key must preserve its value');
  assert.equal((await request('PUT', url, {
    ...bark, revision: preserved.payload.revision, config: { ...config, device_key: null },
  })).status, 422);
  assert.deepEqual((await request('GET', targets)).payload, { targets: [preserved.payload] });
  const invalid = await Promise.all([
    request('POST', targets, { ...bark, config: { ...config, server_base_url: 'https://mixed.example/path' } }),
    request('POST', targets, { ...bark, config: { ...config, server_base_url: 'https://broken-family.example/path' } }),
    request('POST', targets, { ...bark, config: { ...config, server_base_url: `https://user:${deviceKey}@public.example/path` } }),
    request('POST', targets, { ...bark, config: { ...config, unexpected: deviceKey } }),
  ]);
  assert.deepEqual(invalid.map(({ status, payload }) => [status, payload.errors]), [
    [422, [{ field: 'config.server_base_url', code: 'destination_blocked' }]],
    [422, [{ field: 'config.server_base_url', code: 'destination_blocked' }]],
    [422, [{ field: 'config.server_base_url', code: 'value_error' }]],
    [422, [{ field: 'config', code: 'extra_forbidden' }]],
  ]);
  assert.equal(JSON.stringify(invalid).includes(deviceKey), false);
  // Copied device or topic URLs reach another publish endpoint that still answers 2xx.
  const copiedUrls = await Promise.all([
    request('POST', targets, { ...ntfy('topic URL'), config: { server_base_url: 'https://public.example/alerts/', topic: 'alerts' } }),
    request('POST', targets, { ...bark, config: { ...config, server_base_url: `https://public.example/${deviceKey}` } }),
    request('PUT', url, {
      ...bark, revision: preserved.payload.revision, config: { ...config, server_base_url: `https://public.example/path/${deviceKey}/` },
    }),
    request('POST', targets, { ...ntfy('long topic'), config: { server_base_url: 'https://public.example', topic: 'a'.repeat(65) } }),
    request('POST', targets, { ...ntfy('topic text'), config: { server_base_url: 'https://public.example', topic: 'two words' } }),
  ]);
  assert.deepEqual(copiedUrls.map(({ status, payload }) => [status, payload.errors]), [
    [422, [{ field: 'config.server_base_url', code: 'contains_topic' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
    [422, [{ field: 'config.topic', code: 'string_too_long' }]],
    [422, [{ field: 'config.topic', code: 'value_error' }]],
  ]);
  assert.equal(JSON.stringify(copiedUrls).includes(deviceKey), false);
  assert.deepEqual((await request('GET', targets)).payload, { targets: [preserved.payload] });
  const longestTopic = await createTarget(request, { ...ntfy('longest topic'), config: { server_base_url: 'https://public.example/alerts', topic: 'a'.repeat(64) } });
  assert.deepEqual(await request('DELETE', `${targets}/${longestTopic.id}`), { status: 204, payload: null });

  const temporary = await createTarget(request, {
    ...ntfy('temporary'), config: { server_base_url: 'http://ipv4-only.example:80', topic: 'alerts' },
  });
  const ref = `${targets}/${temporary.id}`;
  assert.equal((await request('PUT', routing, { revision: 0, rules: [rule('disabled', [temporary.id], false)] })).status, 200);
  assert.deepEqual(await request('DELETE', ref), rejected(409, 'target_referenced_by_routing'));
  assert.equal((await request('PUT', routing, { revision: 1, rules: [] })).status, 200);
  assert.deepEqual(await request('DELETE', ref), { status: 204, payload: null });
  assert.deepEqual(await request('PUT', routing, { revision: 2, rules: [rule('dangling', [temporary.id], false)] }), rejected(400, 'target_unavailable'));
  assert.equal((await request('GET', routing)).payload.revision, 2);

  const unavailable = await request('POST', ingest, { body: 'No partial receipt', target_ids: [created.id, temporary.id] });
  assert.deepEqual(unavailable, rejected(400, 'target_unavailable'));
  assert.deepEqual(await totals(), zeroRows);
  const accepted = await request('POST', ingest, { body: 'Use default' });
  assert.equal(accepted.status, 201);
  assert.deepEqual(await request('DELETE', url), rejected(409, 'target_has_unfinished_deliveries'));
  const replacement = ntfy('different kind');
  const changeKind = () => request('PUT', url, {
    ...replacement, revision: preserved.payload.revision, config: { ...replacement.config, access_token: '' },
  });
  assert.deepEqual(await changeKind(), rejected(409, 'target_has_unfinished_deliveries'));
  await db.prepare(`
    UPDATE deliveries SET status = 'failed', completed_at = unixepoch('subsec'), last_error = 'http_404'
    WHERE message_id = ?
  `).bind(accepted.payload.message_id).run();
  assert.deepEqual(await changeKind(), rejected(409, 'target_has_unfinished_deliveries'));
  assert.deepEqual(await request('DELETE', url), { status: 204, payload: null });
  const history = await request('GET', `${messages}/${accepted.payload.message_id}`);
  assert.equal(history.status, 200);
  assert.deepEqual(history.payload.deliveries.map(({ target_id, target_name, kind, status, last_error }) =>
    ({ target_id, target_name, kind, status, last_error })), [
    { target_id: null, target_name: 'renamed', kind: 'bark', status: 'failed', last_error: 'http_404' },
  ]);
});

test('copied publish paths reject encoded topics and device keys without storing or echoing them', { timeout }, async (t) => {
  const { request } = await fixture(t);
  const deviceKey = randomBytes(16).toString('hex');
  const encoded = '%' + deviceKey.charCodeAt(0).toString(16) + deviceKey.slice(1);
  const inbox = ntfy('inbox');
  const bark = { name: 'bark', kind: 'bark', config: { server_base_url: 'https://public.example', device_key: deviceKey } };
  const created = await createTarget(request, bark);
  const path = `${targets}/${created.id}`;
  const invalid = await Promise.all([
    request('POST', targets, { ...inbox, config: { ...inbox.config, server_base_url: 'https://public.example/prefix/%61lert%73/' } }),
    request('PUT', path, {
      ...bark, revision: created.revision, config: { ...bark.config, server_base_url: `https://public.example/${encoded}/extra` },
    }),
    request('POST', targets, { ...bark, config: { ...bark.config, server_base_url: `https://public.example/${deviceKey}/../safe` } }),
    request('POST', targets, { ...bark, config: { ...bark.config, server_base_url: `https://public.example/${deviceKey} /` } }),
    request('POST', targets, { ...inbox, config: { ...inbox.config, server_base_url: 'https://public.example/alerts /' } }),
    request('POST', targets, { ...bark, config: { ...bark.config, server_base_url: `https://public.example/prefix%2F${deviceKey}` } }),
    request('POST', targets, { ...inbox, config: { ...inbox.config, server_base_url: 'https://public.example/prefix%2Falerts%2F' } }),
    request('POST', targets, { ...bark, config: { ...bark.config, server_base_url: `https://public.example/100%%2F${encoded}` } }),
    request('POST', targets, { ...bark, config: {
      server_base_url: `https://public.example/device ${deviceKey}`, device_key: `device%20${deviceKey}`,
    } }),
  ]);
  assert.deepEqual(invalid.map(({ status, payload }) => [status, payload.errors]), [
    [422, [{ field: 'config.server_base_url', code: 'contains_topic' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_topic' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_topic' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
    [422, [{ field: 'config.server_base_url', code: 'contains_device_key' }]],
  ]);
  assert.ok(!JSON.stringify(invalid).includes(deviceKey) && !JSON.stringify(invalid).includes(encoded));
  assert.deepEqual((await request('GET', targets)).payload, { targets: [created] });
  const replacementKey = randomBytes(16).toString('hex');
  const replace = (server_base_url) => request('PUT', path, {
    ...bark, revision: created.revision, config: { server_base_url, device_key: replacementKey },
  });
  for (const segment of [deviceKey, encoded]) {
    const result = await replace(`https://public.example/${segment}`);
    assert.equal(result.status, 422, 'a new address must not expose the previously stored device key');
    assert.deepEqual(result, targetValidation('config.server_base_url', 'contains_device_key'));
  }
  assert.deepEqual((await request('GET', targets)).payload, { targets: [created] });
  const moved = await replace('https://ipv4-only.example/new');
  assert.equal(moved.status, 200);
  assert.deepEqual(moved.payload.config, { server_base_url: 'https://ipv4-only.example/new' });
  assert.equal(moved.payload.revision, 1);
  const server_base_url = 'https://public.example/%61lerts/other%20path';
  const valid = await createTarget(request, { ...inbox, config: { ...inbox.config, server_base_url } });
  assert.equal(valid.config.server_base_url, server_base_url);
});

test('existing copied addresses are rechecked without rewriting accepted receipts or credentials', { timeout }, async (t) => {
  const migration = '0006_revalidate_publish_paths.sql';
  const { db, request, totals } = await fixture(t, { beforeMigration: migration });
  const valid = await createTarget(request, ntfy('valid', true));
  const old = await createTarget(request, ntfy('old', true));
  const original = { body: 'before', idempotency_key: 'original' };
  const accepted = await request('POST', ingest, original);
  assert.equal(accepted.status, 201);
  const before = await receipt(db, original.idempotency_key);
  const deviceKey = randomBytes(16).toString('hex');
  const url = `https://public.example/%${deviceKey.charCodeAt(0).toString(16)}${deviceKey.slice(1)}`;
  const barkCipher = await encryptConfig({ server_base_url: url, device_key: deviceKey }, encryptionKey);
  const ntfyCipher = await encryptConfig({ server_base_url: 'https://public.example/%61lerts', topic: 'alerts' }, encryptionKey);
  await db.batch([
    db.prepare("UPDATE targets SET config_encrypted = ? WHERE id = ?").bind(ntfyCipher, old.id),
    db.prepare(`INSERT INTO targets (id, name, kind, config_encrypted, is_default, enabled, egress_policy)
      VALUES ('old-bark', 'Bark', 'bark', ?, 0, 0, 1)`).bind(barkCipher),
  ]);
  await db.batch([db.prepare(await readFile(new URL(migration, migrations), 'utf8'))]);
  const list = (await request('GET', targets)).payload.targets;
  assert.ok(!JSON.stringify(list).includes(url), 'a saved Bark key must not be returned inside its URL');
  assert.deepEqual(list.filter(({ delivery_error }) => delivery_error === 'unsupported_target').map(({ id }) => id),
    ['old-bark', old.id]);
  assert.deepEqual(await request('POST', messages, original), {
    status: 200, payload: { message_id: accepted.payload.message_id, duplicate: true },
  });
  assert.deepEqual(await request('POST', ingest, { body: 'reject whole fallback' }), rejected(400, 'target_unavailable'));
  assert.deepEqual(await request('POST', messages, { body: 'reject explicit', target_ids: [old.id] }), rejected(400, 'target_unavailable'));
  assert.deepEqual(await totals(), expectedTotals(1, 2));
  assert.deepEqual(await receipt(db, original.idempotency_key), before);
  assert.equal((await request('PATCH', `${targets}/old-bark`, { enabled: true, revision: 0 })).status, 422);
  assert.ok((await db.prepare("SELECT config_encrypted FROM targets WHERE id = 'old-bark'").first('config_encrypted')) === barkCipher);
  const replaceBark = (server_base_url) => request('PUT', `${targets}/old-bark`, {
    name: 'Bark', kind: 'bark', enabled: false, revision: 0,
    config: { server_base_url, device_key: randomBytes(16).toString('hex') },
  });
  const rotated = await replaceBark(url);
  assert.equal(rotated.status, 422, 'rotating a key must not expose the old credential in the saved address');
  assert.ok(!JSON.stringify(rotated).includes(url));
  assert.ok(!JSON.stringify(await request('GET', targets)).includes(url));
  const fixed = await replaceBark('https://public.example');
  assert.equal(fixed.status, 200);
  assert.equal(fixed.payload.id, 'old-bark');
  assert.deepEqual(fixed.payload.config, { server_base_url: 'https://public.example' });
  assert.equal((await request('POST', messages, { body: 'valid only', target_ids: [valid.id] })).status, 201);
  const replacement = ntfy('repaired', true);
  const path = `${targets}/${old.id}`;
  assert.deepEqual(await request('PUT', path, { ...replacement, revision: old.revision }), targetValidation('config.access_token', 'missing'));
  const repaired = await request('PUT', path, {
    ...replacement, revision: old.revision, config: { ...replacement.config, access_token: '' },
  });
  assert.equal(repaired.status, 200);
  assert.equal(repaired.payload.id, old.id);
  const fresh = await request('POST', ingest, { body: 'after', idempotency_key: 'after' });
  assertReceipt(await receipt(db, 'after'), fresh, decision('defaults', 0), [valid, repaired.payload]);
  assert.deepEqual(await receipt(db, original.idempotency_key), before);
});

test('availability edits disable without DNS and validate the saved destination before enabling', { timeout }, async (t) => {
  let dnsFailure = false;
  let dnsLookups = 0;
  const { request, db } = await fixture(t, {
    outbound(request) {
      const answer = simulatedDns(request);
      dnsLookups++;
      return dnsFailure ? MiniflareResponse.json({ Status: 2 }) : answer;
    },
  });
  const target = await createTarget(request, ntfy('default', true));
  const path = `${targets}/${target.id}`;
  const ciphertext = () => db.prepare('SELECT config_encrypted FROM targets WHERE id = ?')
    .bind(target.id).first('config_encrypted');
  const savedConfig = await ciphertext();
  const input = { body: 'Keep queued delivery', idempotency_key: 'before-disable' };
  const accepted = await request('POST', ingest, input);
  const queued = await receipt(db, input.idempotency_key);
  assertReceipt(queued, accepted, decision('defaults', 0), [target]);

  dnsFailure = true;
  const beforeDisable = dnsLookups;
  assert.deepEqual(await request('PATCH', path, { enabled: false, revision: 0 }, ingestToken), rejected(401, 'invalid_token'));
  for (const body of [
    { enabled: 'false', revision: 0 }, { enabled: false }, { enabled: false, revision: -1 },
    { enabled: false, revision: 0, name: 'not an edit' },
  ]) {
    const invalid = await request('PATCH', path, body);
    assert.equal(invalid.status, 422);
    assert.equal(invalid.payload.detail, 'validation_error');
  }
  assert.deepEqual((await request('GET', targets)).payload, { targets: [target] });
  assert.deepEqual(await request('PATCH', path, { enabled: false, revision: 0 }), { status: 204, payload: null });
  assert.deepEqual(await request('PATCH', path, { enabled: false, revision: 1 }), { status: 204, payload: null });
  assert.deepEqual(await request('PATCH', path, { enabled: false, revision: 0 }), rejected(409, 'target_changed'));
  assert.equal(dnsLookups, beforeDisable, 'disabling must not resolve the destination');
  assert.deepEqual((await request('GET', targets)).payload, { targets: [{ ...target, enabled: false, revision: 1 }] });
  assert.deepEqual(await request('POST', ingest, { body: 'New receipt' }), rejected(400, 'no_targets'));
  assert.deepEqual(await receipt(db, input.idempotency_key), queued);

  const unavailable = await request('PATCH', path, { enabled: true, revision: 1 });
  assert.equal(unavailable.status, 422);
  assert.equal(unavailable.payload.detail, 'validation_error');
  assert.ok(dnsLookups > beforeDisable, 'enabling must resolve the destination');
  assert.deepEqual((await request('GET', targets)).payload, { targets: [{ ...target, enabled: false, revision: 1 }] });

  dnsFailure = false;
  assert.deepEqual(await request('PATCH', path, { enabled: true, revision: 1 }), { status: 204, payload: null });
  assert.deepEqual((await request('GET', targets)).payload, { targets: [{ ...target, revision: 2 }] });
  assert.equal((await request('POST', ingest, { body: 'Accept again' })).status, 201);
  assert.ok(await ciphertext() === savedConfig, 'availability changes must not rewrite encrypted configuration');
  assert.deepEqual(await request('PATCH', `${targets}/missing`, { enabled: false, revision: 0 }), rejected(404, 'target_not_found'));
});

test('availability and full edits reject stale writes during DNS validation', { timeout }, async (t) => {
  let gate;
  const { request } = await fixture(t, {
    async outbound(request) {
      const answer = simulatedDns(request);
      const host = new URL(request.url).searchParams;
      if (gate?.host === host.get('name') && host.get('type') === '1') {
        gate.entered.resolve();
        await gate.release.promise;
      }
      return answer;
    },
  });
  async function whileResolving(host, start, concurrent) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    gate = { host, entered, release };
    const pending = start();
    try {
      await Promise.race([
        entered.promise,
        pending.then((result) => assert.fail(`request returned ${result.status} before entering DNS`)),
      ]);
      await concurrent();
    } finally {
      gate = undefined;
      release.resolve();
    }
    return pending;
  }

  const original = ntfy('original');
  const target = await createTarget(request, original);
  const path = `${targets}/${target.id}`;
  const replacement = {
    ...ntfy('replacement'),
    config: { server_base_url: 'https://ipv4-only.example', topic: 'new-topic', access_token: '' },
  };
  const stalePut = await whileResolving('ipv4-only.example',
    () => request('PUT', path, { ...replacement, revision: 0 }),
    async () => assert.equal((await request('PATCH', path, { enabled: false, revision: 0 })).status, 204),
  );
  assert.deepEqual(stalePut, rejected(409, 'target_changed'));
  assert.deepEqual((await request('GET', targets)).payload, { targets: [{ ...target, enabled: false, revision: 1 }] });

  const staleEnable = await whileResolving('public.example',
    () => request('PATCH', path, { enabled: true, revision: 1 }),
    async () => assert.equal((await request('PUT', path, { ...replacement, enabled: false, revision: 1 })).status, 200),
  );
  assert.deepEqual(staleEnable, rejected(409, 'target_changed'));
  assert.deepEqual((await request('GET', targets)).payload, {
    targets: [{ id: target.id, ...replacement, config: { server_base_url: 'https://ipv4-only.example', topic: 'new-topic' },
      enabled: false, revision: 2 }],
  });
  // A stale form that submits after the other request committed still loses.
  assert.deepEqual(await request('PUT', path, { ...original, revision: 0 }), rejected(409, 'target_changed'));

  const removedEnable = await whileResolving('ipv4-only.example',
    () => request('PATCH', path, { enabled: true, revision: 2 }),
    async () => assert.equal((await request('DELETE', path)).status, 204),
  );
  assert.deepEqual(removedEnable, rejected(404, 'target_not_found'));
  assert.deepEqual((await request('GET', targets)).payload, { targets: [] });
});

test('a conditional delete only removes the target revision that was reviewed', { timeout }, async (t) => {
  const { request } = await fixture(t);
  const initial = await createTarget(request, ntfy('original'));
  const path = `${targets}/${initial.id}`;
  const changed = await request('PUT', path, { ...ntfy('renamed'), revision: initial.revision });
  assert.equal(changed.status, 200);
  const remove = (revision) => request('DELETE', `${path}?revision=${revision}`);
  assert.deepEqual(await remove(initial.revision), rejected(409, 'target_changed'));
  for (const invalid of ['', '-1', '1.0', '1e0', '1&revision=1', '9007199254740992']) {
    assert.deepEqual(await remove(invalid), rejected(400, 'invalid_target_revision'));
  }
  assert.deepEqual((await request('GET', targets)).payload, { targets: [changed.payload] });
  assert.equal((await request('PUT', routing, { revision: 0, rules: [rule('disabled', [initial.id], false)] })).status, 200);
  assert.deepEqual(await remove(1), rejected(409, 'target_referenced_by_routing'));
  assert.equal((await request('PUT', routing, { revision: 1, rules: [] })).status, 200);
  assert.deepEqual(await remove(1), { status: 204, payload: null });
  assert.deepEqual(await remove(1), rejected(404, 'target_not_found'));
});

test('unsupported legacy targets remain visible but cannot receive new deliveries', { timeout }, async (t) => {
  const { request, db, totals } = await fixture(t);
  const accepted = await createTarget(request, ntfy('default', true));
  const oldConfig = { server_base_url: 'https://public.example:8443', topic: 'alerts' };
  const oldCipher = await encryptConfig(oldConfig, encryptionKey);
  const oldMqtt = await encryptConfig({ broker_host: 'public.example', topic: 'alerts' }, encryptionKey);
  const compatible = await encryptConfig({ server_base_url: 'https://public.example/prefix/', topic: 'alerts' }, encryptionKey);
  const needsAddressEdit = await encryptConfig({ server_base_url: ' https://public.example', topic: 'alerts' }, encryptionKey);
  const needsTopicEdit = await encryptConfig({ server_base_url: 'https://public.example', topic: ' alerts ' }, encryptionKey);
  const legacy = [
    { id: 'legacy-port', kind: 'ntfy', cipher: oldCipher, enabled: 1 },
    { id: 'legacy-mqtt', kind: 'mqtt', cipher: oldMqtt, enabled: 1 },
    { id: 'legacy-compatible', kind: 'ntfy', cipher: compatible, enabled: 1 },
    { id: 'legacy-address', kind: 'ntfy', cipher: needsAddressEdit, enabled: 0 },
    { id: 'legacy-topic', kind: 'ntfy', cipher: needsTopicEdit, enabled: 0 },
  ];
  await db.batch(legacy.map(({ id, kind, cipher, enabled }) => db.prepare(`
    INSERT INTO targets (id, name, kind, config_encrypted, is_default, enabled)
    VALUES (?1, ?1, ?2, ?3, 0, ?4)
  `).bind(id, kind, cipher, enabled)));

  const configured = (await request('GET', targets)).payload.targets;
  assert.deepEqual(configured.filter(({ delivery_error }) => delivery_error).map(({ id }) => id),
    ['legacy-address', 'legacy-mqtt', 'legacy-port']);
  const offPolicy = [
    { ...ntfy('nondefault'), config: oldConfig },
    { ...ntfy('IP literal'), config: { server_base_url: 'https://8.8.8.8', topic: 'alerts' } },
    { ...ntfy('MQTT'), kind: 'mqtt', config: { broker_host: 'public.example', topic: 'alerts' } },
  ];
  for (const payload of offPolicy) {
    assert.deepEqual(await request('POST', targets, payload), rejected(422, 'unsupported_target'));
    assert.deepEqual(await request('PUT', `${targets}/legacy-port`, { ...payload, revision: 0 }), rejected(422, 'unsupported_target'));
  }
  assert.deepEqual(await request('PATCH', `${targets}/legacy-port`, { enabled: true, revision: 0 }), rejected(422, 'unsupported_target'));
  // A full PUT may normalize an address; enabling alone must validate the address dispatch will actually use.
  assert.deepEqual(await request('PATCH', `${targets}/legacy-address`, { enabled: true, revision: 0 }), rejected(422, 'unsupported_target'));
  const unchanged = await db.prepare("SELECT enabled, config_encrypted FROM targets WHERE id = 'legacy-address'").first();
  assert.equal(unchanged.enabled, 0);
  assert.ok(unchanged.config_encrypted === needsAddressEdit, 'rejected enable must retain the saved configuration');
  const rejectedTopic = await request('PATCH', `${targets}/legacy-topic`, { enabled: true, revision: 0 });
  assert.equal(rejectedTopic.status, 422);
  assert.equal(rejectedTopic.payload.detail, 'validation_error');
  assert.deepEqual(rejectedTopic.payload.errors, [{ field: 'config.topic', code: 'value_error' }]);
  const unchangedTopic = await db.prepare("SELECT enabled, config_encrypted FROM targets WHERE id = 'legacy-topic'").first();
  assert.equal(unchangedTopic.enabled, 0);
  assert.ok(unchangedTopic.config_encrypted === needsTopicEdit, 'rejected enable must retain the saved topic');
  assert.deepEqual(await request('PATCH', `${targets}/legacy-compatible`, { enabled: true, revision: 0 }), { status: 204, payload: null });
  assert.ok(await db.prepare("SELECT config_encrypted FROM targets WHERE id = 'legacy-compatible'")
    .first('config_encrypted') === compatible, 'an accepted enable must not rewrite a supported URL');
  assert.equal((await db.prepare("SELECT config_encrypted FROM targets WHERE id = 'legacy-port'").first()).config_encrypted,
    oldCipher);
  assert.equal((await request('PUT', routing, { revision: 0, rules: [rule('old', [accepted.id, 'legacy-port'])] })).status, 200);
  for (const input of [{ body: 'matched legacy target' }, { body: 'explicit legacy target', target_ids: ['legacy-mqtt'] }]) {
    assert.deepEqual(await request('POST', ingest, input), rejected(400, 'target_unavailable'));
  }
  assert.deepEqual(await totals(), zeroRows);
  const fresh = await request('POST', ingest, { body: 'compatible legacy target', idempotency_key: 'old-valid', target_ids: ['legacy-compatible'] });
  assertReceipt(await receipt(db, 'old-valid'), fresh, decision('explicit', null), [{ id: 'legacy-compatible', name: 'legacy-compatible', kind: 'ntfy' }]);
  t.diagnostic('Off-policy targets: 422 on create and update; visible legacy records; 400 on legacy selection with no receipt; compatible legacy target 201.');
});

test('one MiB JSON fits alongside a large routing decision and chunked overflow is rejected', { timeout }, async (t) => {
  const { request, base, db, totals } = await fixture(t);
  const target = await createTarget(request, ntfy('default', true));
  const longRuleId = 'r'.repeat(1_000_000);
  const saved = await request('PUT', routing, { revision: 0, rules: [rule(longRuleId, [target.id])] });
  assert.equal(saved.status, 200);
  const input = { idempotency_key: 'at-limit', body: '消息' };
  input.body += 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(input)));
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 1024 * 1024);
  const accepted = await request('POST', ingest, input);
  assert.equal(accepted.status, 201);
  const stored = await db.prepare(`
    SELECT length(CAST(m.body AS BLOB)) AS bytes,
           length(CAST(r.routing_decision_json AS BLOB)) AS decision_bytes
    FROM messages AS m JOIN routing_decisions AS r ON r.message_id = m.id WHERE m.id = ?
  `)
    .bind(accepted.payload.message_id).first();
  assert.equal(stored.bytes, Buffer.byteLength(input.body));
  assert.ok(stored.decision_bytes > 1_000_000);
  assert.ok(stored.bytes + stored.decision_bytes > 2_000_000);

  const response = await fetch(new URL(ingest, base), {
    method: 'POST',
    headers: { authorization: `Bearer ${ingestToken}`, 'content-type': 'application/json' },
    body: (async function* () {
      yield '{"body":"';
      for (let i = 0; i < 16; i++) yield 'x'.repeat(64 * 1024);
      yield '"}';
    })(),
    duplex: 'half',
    signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout / 2)]),
  });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { detail: 'body_too_large' });
  assert.deepEqual(await totals(), expectedTotals(1, 1));
  t.diagnostic(JSON.stringify({ atLimitStatus: accepted.status, ...stored, chunkedOverflowStatus: response.status }));
});

test('one target database cannot be written with two different encryption keys', { timeout }, async (t) => {
  const { request, alternateRequest, db } = await fixture(t, { alternateKey: randomBytes(32).toString('base64url') });
  // Only the primary Worker's D1 binding ran the migrations.
  assert.deepEqual(await alternateRequest('GET', routing), { status: 200, payload: { revision: 0, rules: [] } });
  const created = await createTarget(request, ntfy('original'));
  const saved = await db.prepare('SELECT config_encrypted FROM targets WHERE id = ?').bind(created.id).first();
  const rejectedCreate = await alternateRequest('POST', targets, ntfy('other'));
  const rejectedKindChange = await alternateRequest('PUT', `${targets}/${created.id}`, {
    name: 'new kind',
    kind: 'bark',
    revision: created.revision,
    config: { server_base_url: 'https://public.example', device_key: randomBytes(24).toString('base64url') },
  });
  assert.deepEqual(rejectedCreate, rejected(503, 'storage_unavailable'));
  assert.deepEqual(rejectedKindChange, rejected(503, 'storage_unavailable'));
  assert.deepEqual(await alternateRequest('PATCH', `${targets}/${created.id}`, { enabled: false, revision: created.revision }),
    rejected(503, 'storage_unavailable'));
  const { results } = await db.prepare('SELECT id, kind, config_encrypted FROM targets').all();
  assert.equal(results.length, 1);
  assert.equal(results[0].id, created.id);
  assert.equal(results[0].kind, 'ntfy');
  assert.ok(results[0].config_encrypted === saved.config_encrypted, 'the original ciphertext must not change');
  assert.deepEqual((await request('GET', targets)).payload, { targets: [created] });
  t.diagnostic(JSON.stringify({ rejectedCreate, rejectedKindChange, targets: results.length }));
});

test('malformed receipt and routing requests are rejected before anything is written', { timeout }, async (t) => {
  const { base, request, totals } = await fixture(t);
  await createTarget(request, ntfy('default', true));
  const raw = async (method, path, body, contentType = 'application/json') => {
    const response = await fetch(new URL(path, base), {
      method,
      headers: {
        authorization: `Bearer ${path === ingest ? ingestToken : adminToken}`,
        ...(contentType ? { 'content-type': contentType } : {}),
      },
      // fetch labels a string body text/plain; bytes keep the header absent.
      body: contentType === null && typeof body === 'string' ? new TextEncoder().encode(body) : body,
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout / 2)]),
    });
    return { status: response.status, payload: await response.json(), allow: response.headers.get('allow') };
  };
  const invalid = (...errors) => ({ status: 422, payload: { detail: 'validation_error', errors }, allow: null });
  const cases = [
    [ingest, '{"body":"x"}', 'text/plain', { status: 415, payload: { detail: 'application_json_required' }, allow: null }],
    [ingest, '{"body":"x"}', null, { status: 415, payload: { detail: 'application_json_required' }, allow: null }],
    [ingest, '{"body":', 'application/json', invalid({ field: 'body', code: 'json_invalid' })],
    [ingest, '{"body":"x","priority":3.0}', 'application/json', invalid({ field: 'body.priority', code: 'invalid_type' })],
    [messages, '{"body":"x","priority":1e0}', 'application/json; charset=utf-8', invalid({ field: 'body.priority', code: 'invalid_type' })],
    [ingest, '{"body":"x","__proto__":{}}', 'application/json', invalid({ field: 'body', code: 'unrecognized_keys' })],
    [ingest, '{"body":"\\ud800"}', 'application/json', invalid({ field: 'body', code: 'string_unicode' })],
    [ingest, '{"body":"x","sender":"cron"}', 'application/json', invalid({ field: 'body', code: 'unrecognized_keys' })],
    [ingest, '{"body":""}', 'application/json', invalid({ field: 'body.body', code: 'too_small' })],
    [ingest, '{"body":"x","priority":6}', 'application/json', invalid({ field: 'body.priority', code: 'too_big' })],
  ];
  for (const [path, body, contentType, expected] of cases) {
    assert.deepEqual(await raw('POST', path, body, contentType), expected, `${path} ${body}`);
  }
  assert.deepEqual(await totals(), zeroRows);

  const routingCases = [
    '{"revision":0.0,"rules":[]}',
    '{"revision":0,"rules":[{"id":"r","all":[{"field":"priority","op":"gte","value":4.0}],"target_ids":["t"]}]}',
    '{"revision":0,"rules":[{"id":"r","all":[],"target_ids":["t"]}]}',
    '{"revision":0,"rules":[{"id":"r","all":[{"field":"body","op":"contains","value":"x"}],"target_ids":["t"]},{"id":"r","all":[{"field":"body","op":"contains","value":"y"}],"target_ids":["t"]}]}',
  ];
  for (const body of routingCases) {
    const result = await raw('PUT', routing, body);
    assert.equal(result.status, 422, body);
    assert.equal(result.payload.detail, 'validation_error');
  }
  assert.deepEqual((await request('GET', routing)).payload, { revision: 0, rules: [] });

  assert.deepEqual(await raw('DELETE', messages, undefined, null), {
    status: 405, payload: { detail: 'Method Not Allowed' }, allow: 'POST, GET, HEAD',
  });
  // HEAD runs the GET route, so a management read still needs the management token.
  const head = await fetch(new URL(messages, base), { method: 'HEAD', headers: { authorization: `Bearer ${ingestToken}` } });
  assert.deepEqual([head.status, head.headers.get('www-authenticate'), await head.text()], [401, 'Bearer', '']);
  assert.deepEqual(await raw('GET', ingest, undefined, null), {
    status: 405, payload: { detail: 'Method Not Allowed' }, allow: 'POST',
  });
  t.diagnostic(`${cases.length} malformed receipts and ${routingCases.length} malformed routing writes stored nothing; wrong methods returned 405 with Allow.`);
});

test('retargeting requires a Bark key or Gotify token for the new publish address', { timeout }, async (t) => {
  const { request } = await fixture(t);
  for (const [kind, secret, server_base_url] of [
    ['bark', 'device_key', 'https://public.example/other-prefix'],
    ['gotify', 'app_token', 'http://public.example/prefix'],
  ]) {
    const target = await createTarget(request, {
      name: kind, kind, config: { server_base_url: 'https://public.example/prefix', [secret]: randomBytes(24).toString('base64url') },
    });
    const path = `${targets}/${target.id}`;
    const input = { name: kind, kind, revision: target.revision, config: { server_base_url } };
    assert.deepEqual(await request('PUT', path, input), targetValidation(`config.${secret}`, 'missing'));
    assert.ok((await request('GET', targets)).payload.targets.some(({ id, revision }) => id === target.id && revision === target.revision));
    const newSecret = randomBytes(24).toString('base64url');
    const updated = await request('PUT', path, { ...input, config: { ...input.config, [secret]: newSecret } });
    assert.deepEqual(updated, { status: 200, payload: { ...target, revision: 1, config: { server_base_url } } });
  }
});

test('target revisions use integer values without narrowing full-write flags', { timeout }, async (t) => {
  const { base, request } = await fixture(t);
  const input = ntfy('target flags');
  const created = await createTarget(request, input);
  const path = new URL(`${targets}/${created.id}`, base);
  const send = (method, body) => fetch(path, {
    method, body, signal: t.signal,
    headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
  });
  const { name, kind, config } = input;
  const fields = JSON.stringify({ name, kind, config }).slice(1, -1);
  const patch = await send('PATCH', '{"enabled":false,"revision":0.5}');
  assert.equal(patch.status, 422);
  assert.deepEqual((await patch.json()).errors.map(({ field }) => field), ['body.revision']);
  const absent = await send('PUT', `{${fields},"is_default":1.0,"enabled":0e0}`);
  assert.equal(absent.status, 422);
  assert.deepEqual((await absent.json()).errors.map(({ field }) => field), ['body.revision']);
  const replaced = await send('PUT', `{${fields},"is_default":1.0,"enabled":0e0,"revision":0}`);
  assert.equal(replaced.status, 200);
  assert.deepEqual(await replaced.json(), { ...created, enabled: false, is_default: true, revision: 1 });
  const enabled = await send('PATCH', '{"enabled":true,"revision":1e0}');
  assert.equal(enabled.status, 204);
  assert.deepEqual((await request('GET', targets)).payload, { targets: [{ ...created, is_default: true, revision: 2 }] });
});

test('an ntfy update keeps an omitted token only at the same address and accepts explicit removal', { timeout }, async (t) => {
  const { request, db } = await fixture(t);
  const token = randomBytes(16).toString('base64url');
  const config = { server_base_url: 'https://public.example/prefix', topic: 'alerts' };
  const created = await createTarget(request, { ...ntfy('protected'), config: { ...config, access_token: token } });
  const saved = async () => decryptConfig(
    await db.prepare('SELECT config_encrypted FROM targets WHERE id = ?').bind(created.id).first('config_encrypted'),
    encryptionKey,
  );
  const update = (revision, change) => request('PUT', `${targets}/${created.id}`, {
    ...ntfy('protected'), revision, config: { ...config, ...change },
  });
  assert.ok((await saved()).access_token === token);
  assert.equal((await update(0, {})).status, 200);
  assert.ok((await saved()).access_token === token, 'omitting the token at the same address keeps it');
  assert.deepEqual(await update(1, { access_token: null }), targetValidation('config.access_token', 'string_type'));
  assert.deepEqual(await update(1, { access_token: ' \t ' }), targetValidation('config.access_token', 'string_too_short'));
  assert.ok((await saved()).access_token === token, 'invalid input cannot silently remove a saved token');
  const newAddress = { server_base_url: 'https://ipv4-only.example/prefix' };
  assert.deepEqual(await update(1, newAddress), targetValidation('config.access_token', 'missing'));
  assert.deepEqual(await update(1, { ...newAddress, access_token: null }), targetValidation('config.access_token', 'string_type'));
  assert.deepEqual(await update(1, { ...newAddress, access_token: ' \t ' }), targetValidation('config.access_token', 'string_too_short'));
  assert.equal((await update(1, { ...newAddress, access_token: '' })).status, 200);
  assert.ok(!(await saved()).access_token, 'an empty token removes it');
  assert.deepEqual(await update(2, { server_base_url: 'https://public.example/new-prefix' }), targetValidation('config.access_token', 'missing'));
  assert.equal(JSON.stringify((await request('GET', targets)).payload).includes(token), false);
});

test('changing provider kind does not bypass the ntfy address credential decision', { timeout }, async (t) => {
  const { request } = await fixture(t);
  const original = await createTarget(request, {
    name: 'bark', kind: 'bark', config: {
      server_base_url: 'https://public.example/prefix', device_key: randomBytes(24).toString('base64url'),
    },
  });
  const changed = ntfy('replacement');
  const path = `${targets}/${original.id}`;
  const input = { ...changed, revision: original.revision };
  // The same server_base_url previously published to /prefix/push, not /prefix.
  assert.deepEqual(await request('PUT', path, input), targetValidation('config.access_token', 'missing'));
  assert.deepEqual((await request('GET', targets)).payload, { targets: [original] });
  const { status, payload } = await request('PUT', path, { ...input, config: { ...input.config, access_token: '' } });
  assert.equal(status, 200);
  assert.deepEqual(payload, { ...original, ...changed, revision: original.revision + 1 });
});
