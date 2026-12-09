import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { deliveryPolicy } from '../src/delivery-policy.ts';

const migrations = new URL('../migrations/', import.meta.url);
const timeout = 20_000;
let workerSource;

before(async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
    format: 'esm',
    bundle: true,
    platform: 'neutral',
    external: ['node:*'],
    write: false,
  });
  workerSource = outputFiles[0].text;
});

async function fixture(t) {
  const token = () => randomBytes(32).toString('base64url');
  const admin = token();
  const ingest = token();
  const wrong = token();
  const scratch = await mkdtemp(join(tmpdir(), 'herald-history-tests-'));
  let mf;
  t.after(async () => {
    try {
      await mf?.dispose();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
  mf = new Miniflare({
    host: '127.0.0.1',
    port: 0,
    cf: false,
    telemetry: { enabled: false },
    resourceTmpPath: scratch,
    workers: [{
      dev: {
        outboundService: {
          type: 'fetcher',
          handler() { throw new Error('history queries must not make outbound requests'); },
        },
      },
      config: {
        name: 'herald-history-test',
        compatibilityDate: '2026-12-07',
        manifest: {
          mainModule: 'worker.mjs',
          modules: { 'worker.mjs': { type: 'esm', contents: workerSource } },
        },
        env: {
          DB: { type: 'd1', id: randomUUID(), dev: { remote: false } },
          HERALD_ADMIN_TOKEN: { type: 'text', value: admin },
          HERALD_INGEST_TOKEN: { type: 'text', value: ingest },
          HERALD_ENCRYPTION_KEY: { type: 'text', value: token() },
        },
      },
    }],
  });
  const base = await mf.ready;
  const db = await mf.getD1Database('DB');
  for (const migration of (await readdir(migrations)).filter((file) => file.endsWith('.sql')).sort()) {
    const sql = await readFile(new URL(migration, migrations), 'utf8');
    await db.batch([db.prepare(sql)]);
  }
  async function get(path, credential = admin) {
    const response = await fetch(new URL(path, base), {
      headers: credential ? { authorization: `Bearer ${credential}` } : {},
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout / 2)]),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  return { db, get, ingest, wrong };
}

const stamp = 1_700_000_000.123456;
const uuid = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function message(db, id, time = stamp, title = 'History fixture', body = 'Details') {
  return db.prepare(`
    INSERT INTO messages (id, received_at, title, body, priority, idempotency_key, content_hash)
    VALUES (?, ?, ?, ?, 3, 'fixture-idempotency-key:' || ?1, 'fixture-content-hash')
  `).bind(id, time, title, body);
}

test('all four management reads require the admin token and settings expose only policy', { timeout }, async (t) => {
  const { db, get, ingest, wrong } = await fixture(t);
  const path = '/api/messages';
  const session = await get('/api/session');
  const settings = await get('/api/settings');
  const empty = await get(path);
  assert.deepEqual(session.data, { authenticated: true });
  assert.deepEqual(settings.data, {
    ingest_path: '/api/ingest',
    retention_days: deliveryPolicy.retentionDays,
    max_attempts: deliveryPolicy.maxAttempts,
    delivery_timeout: deliveryPolicy.timeoutSeconds,
  });
  assert.deepEqual(empty.data, { messages: [], next_cursor: null });
  await message(db, uuid(1)).run();
  const detail = `${path}/${uuid(1)}`;
  for (const result of [session, settings, empty, await get(detail)]) {
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  for (const route of ['/api/session', '/api/settings', path, detail]) {
    for (const badToken of [ingest, wrong, '']) {
      const result = await get(route, badToken);
      assert.equal(result.status, 401);
      assert.equal(result.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(result.data, { detail: 'invalid_token' });
    }
  }
  t.diagnostic('All four GETs: admin=200; ingest, wrong, missing=401; empty page returns no cursor.');
});

test('history summaries are bounded and the cursor splits equal receipt timestamps without loss', { timeout }, async (t) => {
  const { db, get } = await fixture(t);
  const title = '🙂'.repeat(201);
  const body = '帧'.repeat(300);
  await db.batch([
    message(db, uuid(1), stamp),
    message(db, uuid(2), stamp, title, body),
    message(db, uuid(3), stamp),
    message(db, uuid(4), stamp + 0.0001),
    message(db, uuid(5), stamp - 1),
    db.prepare(`
      INSERT INTO deliveries (id, message_id, target_name, kind, status, available_at, created_at, updated_at)
      VALUES ('d1', ?1, 'One', 'ntfy', 'pending', ?2, ?2, ?2),
             ('d2', ?1, 'Two', 'ntfy', 'sending', ?2, ?2, ?2),
             ('d3', ?1, 'Three', 'bark', 'retry', ?2, ?2, ?2),
             ('d4', ?1, 'Four', 'ntfy', 'sent', ?2, ?2, ?2),
             ('d5', ?1, 'Five', 'gotify', 'failed', ?2, ?2, ?2),
             ('d6', ?1, 'Six', 'gotify', 'failed', ?2, ?2, ?2)
    `).bind(uuid(2), stamp),
  ]);
  const path = '/api/messages?limit=2';
  const p1 = await get(path);
  const p2 = await get(`${path}&before=${p1.data.next_cursor}`);
  const p3 = await get(`${path}&before=${p2.data.next_cursor}`);
  for (const page of [p1, p2, p3]) assert.equal(page.status, 200);
  const ids = [p1, p2, p3].flatMap(({ data }) => data.messages.map(({ id }) => id));
  assert.deepEqual(ids, [4, 3, 2, 1, 5].map(uuid));
  assert.equal(p3.data.next_cursor, null);
  const row = p2.data.messages[0];
  assert.deepEqual(row, {
    id: uuid(2),
    title_preview: '🙂'.repeat(200),
    body_preview: '帧'.repeat(200),
    received_at: new Date(stamp * 1_000).toISOString(),
    priority: 3,
    delivery_counts: { pending: 1, sending: 1, retry: 1, sent: 1, failed: 2 },
  });
  for (const limit of ['', '0', '101', '1.5', 'none', '1&limit=2']) {
    const result = await get(`/api/messages?limit=${limit}`);
    assert.equal(result.status, 400);
    assert.deepEqual(result.data, { detail: 'invalid_page_size' });
  }
  const malformedCursor = Buffer.from(JSON.stringify(['not-a-timestamp', uuid(1)])).toString('base64url');
  for (const before of ['', '-!', malformedCursor, `${p1.data.next_cursor}&before=${p2.data.next_cursor}`]) {
    const result = await get(`${path}&before=${before}`);
    assert.equal(result.status, 400);
    assert.deepEqual(result.data, { detail: 'invalid_cursor' });
  }
  t.diagnostic('5 distinct rows over 3 pages sharing a receipt timestamp; Unicode previews are 200 characters.');
});

test('detail reads full body and recorded decision separately and projects delivery history', { timeout }, async (t) => {
  const { db, get } = await fixture(t);
  const id = uuid(1);
  const body = '<b>Plain text</b>' + '界'.repeat(345_000);
  const decision = { mode: 'rules', rules_revision: 2, matched_rule_ids: ['r'.repeat(1_000_000)] };
  assert.ok(Buffer.byteLength(body) + Buffer.byteLength(JSON.stringify(decision)) > 2_000_000);
  await db.batch([
    message(db, id, stamp, 'Original', body),
    db.prepare('INSERT INTO routing_decisions (message_id, routing_decision_json) VALUES (?, ?)')
      .bind(id, JSON.stringify({ ...decision, internal_epoch: 7 })),
    db.prepare('UPDATE routing_config SET revision = 9 WHERE id = 1'),
    db.prepare(`
      INSERT INTO deliveries (id, message_id, target_name, kind, status, available_at, created_at, updated_at,
                              completed_at, attempts, cycle_attempts, last_error, lease_token, lease_expires_at)
      VALUES ('old-delivery', ?1, 'Deleted target', 'mqtt', 'sent', ?2, ?2, ?2, ?2, 2, 1, NULL, NULL, NULL),
             ('active-delivery', ?1, 'Current target', 'ntfy', 'sending', ?2, ?2, ?2, NULL, 1, 1, NULL, 'internal-lease', ?2 + 60)
    `).bind(id, stamp),
  ]);
  const result = await get(`/api/messages/${id}`);
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.data).sort(), ['body', 'deliveries', 'id', 'priority', 'received_at', 'routing_decision', 'title']);
  assert.equal(result.data.body, body);
  assert.deepEqual(result.data.routing_decision, decision);
  assert.deepEqual(result.data.deliveries.map(({ id: delivery, target_id, status, kind }) => ({ delivery, target_id, status, kind })), [
    { delivery: 'active-delivery', target_id: null, status: 'sending', kind: 'ntfy' },
    { delivery: 'old-delivery', target_id: null, status: 'sent', kind: 'mqtt' },
  ]);
  for (const delivery of result.data.deliveries) {
    assert.equal('lease_token' in delivery, false);
    assert.equal('lease_expires_at' in delivery, false);
  }
  const missing = await get(`/api/messages/${uuid(2)}`);
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.data, { detail: 'message_not_found' });
  t.diagnostic('Detail body + routing decision >2 MB; original revision retained, lease omitted, missing ID=404.');
});
