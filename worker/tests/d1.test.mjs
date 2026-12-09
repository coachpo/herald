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

async function fixture(t, alternateKey) {
  let gate;
  const databaseId = randomUUID();
  const worker = (name, key) => ({
    dev: {
      outboundService: {
        type: 'fetcher',
        handler: simulatedDns,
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
        HERALD_ADMIN_TOKEN: { type: 'text', value: adminToken },
        HERALD_INGEST_TOKEN: { type: 'text', value: ingestToken },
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
  const renamed = await request('PUT', `${targets}/${b.id}`, ntfy('renamed'));
  assert.equal(renamed.status, 200);
  assert.equal((await request('GET', routing)).payload.revision, 2);
  targetGate.release();
  const targetReceived = await targetRace;
  const targetRows = await receipt(db, 'target-race');
  assertReceipt(targetRows, targetReceived, decision('rules', 2, ['second', 'third']), [renamed.payload, c, d]);

  const disablingGate = pauseReceipts();
  const disablingRace = request('POST', ingest, { body: 'No partial delivery or fallback', idempotency_key: 'unavailable-race' });
  await disablingGate.entered;
  const disabled = await request('PUT', `${targets}/${c.id}`, { ...ntfy('c'), enabled: false });
  assert.equal(disabled.status, 200);
  disablingGate.release();
  const unavailable = await disablingRace;
  assert.deepEqual(unavailable, rejected(400, 'target_unavailable'));
  assert.deepEqual(await receipt(db, 'unavailable-race'), { rows: [], deliveries: [] });
  const final = await totals();
  assert.deepEqual(final, expectedTotals(2, 6));
  t.diagnostic(JSON.stringify({
    saveStatuses: saves.map(({ status }) => status), losingSave: saves[1 - winner], savedRevision: saved.revision,
    ruleRace: { status: received.status, revision: updated.payload.revision, deliveries: ruleRows.deliveries },
    targetRace: { status: targetReceived.status, revision: 2, deliveries: targetRows.deliveries },
    disablingRace: unavailable, final,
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
  // device_key is mandatory, so omission on PUT can succeed only when the old
  // encrypted config is reused. Explicit null is not treated as omission.
  const preserved = await request('PUT', url, { ...bark, name: 'renamed', config: { server_base_url: config.server_base_url } });
  assert.equal(preserved.status, 200, JSON.stringify(preserved.payload));
  assert.deepEqual(preserved.payload.config, created.config);
  const updatedCiphertext = await db.prepare('SELECT config_encrypted FROM targets WHERE id = ?').bind(created.id).first();
  assert.ok(updatedCiphertext.config_encrypted !== stored.config_encrypted);
  const updatedConfig = await decryptConfig(updatedCiphertext.config_encrypted, encryptionKey);
  assert.ok(updatedConfig.device_key === deviceKey, 'editing without a device key must preserve its value');
  assert.equal((await request('PUT', url, { ...bark, config: { ...config, device_key: null } })).status, 422);
  assert.deepEqual((await request('GET', targets)).payload, { targets: [preserved.payload] });
  const invalid = await Promise.all([
    request('POST', targets, { ...bark, config: { ...config, server_base_url: 'https://mixed.example/path' } }),
    request('POST', targets, { ...bark, config: { ...config, server_base_url: 'https://broken-family.example/path' } }),
    request('POST', targets, { ...bark, config: { ...config, server_base_url: `https://user:${deviceKey}@public.example/path` } }),
    request('POST', targets, { ...bark, config: { ...config, unexpected: deviceKey } }),
  ]);
  assert.ok(invalid.every(({ status }) => status === 422));
  assert.equal(JSON.stringify(invalid).includes(deviceKey), false);
  assert.deepEqual((await request('GET', targets)).payload, { targets: [preserved.payload] });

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
  assert.equal((await request('POST', ingest, { body: 'Use default' })).status, 201);
  assert.deepEqual(await request('DELETE', url), rejected(409, 'target_has_unfinished_deliveries'));
  assert.deepEqual(await request('PUT', url, ntfy('different kind')), rejected(409, 'target_has_unfinished_deliveries'));
});

test('unsupported legacy targets remain visible but cannot receive new deliveries', { timeout }, async (t) => {
  const { request, db, totals } = await fixture(t);
  const accepted = await createTarget(request, ntfy('default', true));
  const oldConfig = { server_base_url: 'https://public.example:8443', topic: 'alerts' };
  const oldCipher = await encryptConfig(oldConfig, encryptionKey);
  const oldMqtt = await encryptConfig({ broker_host: 'public.example', topic: 'alerts' }, encryptionKey);
  const compatible = await encryptConfig({ server_base_url: 'https://public.example', topic: 'alerts' }, encryptionKey);
  const legacy = [
    { id: 'legacy-port', kind: 'ntfy', cipher: oldCipher },
    { id: 'legacy-mqtt', kind: 'mqtt', cipher: oldMqtt },
    { id: 'legacy-compatible', kind: 'ntfy', cipher: compatible },
  ];
  await db.batch(legacy.map(({ id, kind, cipher }) => db.prepare(`
    INSERT INTO targets (id, name, kind, config_encrypted, is_default, enabled)
    VALUES (?1, ?1, ?2, ?3, 0, 1)
  `).bind(id, kind, cipher)));

  const configured = (await request('GET', targets)).payload.targets;
  assert.deepEqual(configured.filter(({ delivery_error }) => delivery_error).map(({ id }) => id),
    ['legacy-mqtt', 'legacy-port']);
  const offPolicy = [
    { ...ntfy('nondefault'), config: oldConfig },
    { ...ntfy('IP literal'), config: { server_base_url: 'https://8.8.8.8', topic: 'alerts' } },
    { ...ntfy('MQTT'), kind: 'mqtt', config: { broker_host: 'public.example', topic: 'alerts' } },
  ];
  for (const payload of offPolicy) {
    assert.deepEqual(await request('POST', targets, payload), rejected(422, 'unsupported_target'));
    assert.deepEqual(await request('PUT', `${targets}/legacy-port`, payload), rejected(422, 'unsupported_target'));
  }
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
  const { request, alternateRequest, db } = await fixture(t, randomBytes(32).toString('base64url'));
  // Only the primary Worker's D1 binding ran the migrations.
  assert.deepEqual(await alternateRequest('GET', routing), { status: 200, payload: { revision: 0, rules: [] } });
  const created = await createTarget(request, ntfy('original'));
  const saved = await db.prepare('SELECT config_encrypted FROM targets WHERE id = ?').bind(created.id).first();
  const rejectedCreate = await alternateRequest('POST', targets, ntfy('other'));
  const rejectedKindChange = await alternateRequest('PUT', `${targets}/${created.id}`, {
    name: 'new kind',
    kind: 'bark',
    config: { server_base_url: 'https://public.example', device_key: randomBytes(24).toString('base64url') },
  });
  assert.deepEqual(rejectedCreate, rejected(503, 'storage_unavailable'));
  assert.deepEqual(rejectedKindChange, rejected(503, 'storage_unavailable'));
  const { results } = await db.prepare('SELECT id, kind, config_encrypted FROM targets').all();
  assert.equal(results.length, 1);
  assert.equal(results[0].id, created.id);
  assert.equal(results[0].kind, 'ntfy');
  assert.ok(results[0].config_encrypted === saved.config_encrypted, 'the original ciphertext must not change');
  assert.deepEqual((await request('GET', targets)).payload, { targets: [created] });
  t.diagnostic(JSON.stringify({ rejectedCreate, rejectedKindChange, targets: results.length }));
});
