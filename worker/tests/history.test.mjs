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
import { encodeCursor } from '../src/message-page.ts';

const migrations = new URL('../migrations/', import.meta.url);
const failedHistoryMigration = '0004_failed_delivery_history.sql';
const timeout = 20_000;
let workerSource;
const meteredWorker = `
  import worker from './worker.mjs';
  export default {
    async fetch(request, env) {
      let rowsRead = 0;
      const DB = {
        prepare: (sql) => ({
          bind: (...args) => ({
            async all() {
              const result = await env.DB.prepare(sql).bind(...args).all();
              rowsRead += result.meta.rows_read;
              return result;
            },
          }),
        }),
      };
      const response = await worker.fetch(request, { ...env, DB });
      const measured = new Response(response.body, response);
      measured.headers.set('x-test-rows-read', String(rowsRead));
      return measured;
    },
  };
`;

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

async function applyMigration(db, name) {
  const sql = await readFile(new URL(name, migrations), 'utf8');
  await db.batch([db.prepare(sql)]);
}

async function fixture(t, { beforeMigration, measureHistory = false } = {}) {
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
          mainModule: measureHistory ? 'metered.mjs' : 'worker.mjs',
          modules: {
            'worker.mjs': { type: 'esm', contents: workerSource },
            ...(measureHistory ? { 'metered.mjs': { type: 'esm', contents: meteredWorker } } : {}),
          },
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
    if (migration === beforeMigration) break;
    await applyMigration(db, migration);
  }
  async function request(method, path, credential = admin) {
    const response = await fetch(new URL(path, base), {
      method,
      headers: credential ? { authorization: `Bearer ${credential}` } : {},
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(timeout / 2)]),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }
  return {
    db,
    get: (path, credential) => request('GET', path, credential),
    post: (path) => request('POST', path),
    ingest,
    wrong,
  };
}

const stamp = 1_700_000_000.123456;
const uuid = (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function message(db, id, time = stamp, title = 'History fixture', body = 'Details') {
  return db.prepare(`
    INSERT INTO messages (id, received_at, title, body, priority, idempotency_key, content_hash)
    VALUES (?, ?, ?, ?, 3, 'fixture-idempotency-key:' || ?1, 'fixture-content-hash')
  `).bind(id, time, title, body);
}

test('management reads require the admin token, bypass caches and expose only public settings', { timeout }, async (t) => {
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
  const failed = `${path}?delivery_status=failed`;
  for (const result of [session, settings, empty, await get(detail), await get(failed), await get('/api/targets'), await get('/api/routing')]) {
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
  }
  for (const route of ['/api/session', '/api/settings', path, detail, failed, '/api/targets', '/api/routing']) {
    for (const badToken of [ingest, wrong, '']) {
      const result = await get(route, badToken);
      assert.equal(result.status, 401);
      assert.equal(result.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(result.data, { detail: 'invalid_token' });
    }
  }
  t.diagnostic('Management GETs, including filtered history: admin=200 with no-store; ingest, wrong, missing=401.');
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

test('previews keep text after embedded NULs without splitting Unicode characters', { timeout }, async (t) => {
  const { db, get } = await fixture(t);
  const title = '\u0000Important alert';
  const body = '🙂'.repeat(198) + '\u0000界' + '🦀'.repeat(1000);
  await message(db, uuid(1), stamp, title, body).run();
  const page = await get('/api/messages');
  assert.equal(page.status, 200);
  const [preview] = page.data.messages;
  assert.equal(preview.title_preview, title);
  assert.equal(preview.body_preview, '🙂'.repeat(198) + '\u0000界');
  const detail = await get(`/api/messages/${preview.id}`);
  assert.equal(detail.data.body, body);
});

test('failed history pages matching receipts and reflects the current delivery state', { timeout }, async (t) => {
  const { db, get, post } = await fixture(t);
  await db.batch([
    message(db, uuid(1), stamp),
    message(db, uuid(2), stamp),
    message(db, uuid(3), stamp),
    message(db, uuid(4), stamp + 1),
    message(db, uuid(5), stamp + 2),
    db.prepare(`
      INSERT INTO targets (id, name, kind, config_encrypted, is_default, enabled)
      VALUES ('first', 'First', 'ntfy', 'unused', 0, 1), ('second', 'Second', 'ntfy', 'unused', 0, 1)
    `),
    db.prepare(`
      INSERT INTO deliveries (id, message_id, target_id, target_name, kind, status, available_at, created_at, updated_at)
      VALUES ('older-failed', ?1, 'first', 'One', 'ntfy', 'failed', ?5, ?5, ?5),
             ('first-failed', ?2, 'first', 'Two', 'ntfy', 'failed', ?5, ?5, ?5),
             ('second-failed', ?2, 'second', 'Three', 'ntfy', 'failed', ?5, ?5, ?5),
             ('also-delivered', ?2, NULL, 'Four', 'ntfy', 'sent', ?5, ?5, ?5),
             ('auto-retry', ?3, 'first', 'Five', 'ntfy', 'retry', ?5, ?5, ?5),
             ('newest-delivered', ?4, NULL, 'Six', 'ntfy', 'sent', ?5, ?5, ?5)
    `).bind(uuid(1), uuid(3), uuid(4), uuid(5), stamp),
  ]);
  const history = '/api/messages?limit=1';
  const failedHistory = `${history}&delivery_status=failed`;
  const unfiltered = await get(history);
  assert.equal(unfiltered.status, 200);
  assert.deepEqual(unfiltered.data.messages.map(({ id }) => id), [uuid(5)]);

  const first = await get(failedHistory);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.messages.map(({ id }) => id), [uuid(3)]);
  assert.deepEqual(first.data.messages[0].delivery_counts, { pending: 0, sending: 0, retry: 0, sent: 1, failed: 2 });
  assert.ok(first.data.next_cursor);
  const last = await get(`${failedHistory}&before=${first.data.next_cursor}`);
  assert.equal(last.status, 200);
  assert.deepEqual(last.data.messages.map(({ id }) => id), [uuid(1)]);
  assert.equal(last.data.next_cursor, null);

  const retryFirst = await post('/api/deliveries/first-failed/retry');
  assert.equal(retryFirst.status, 200);
  assert.equal(retryFirst.data.status, 'pending');
  const partlyFailed = await get(failedHistory);
  assert.equal(partlyFailed.status, 200);
  assert.deepEqual(partlyFailed.data.messages.map(({ id }) => id), [uuid(3)]);
  assert.deepEqual(partlyFailed.data.messages[0].delivery_counts, { pending: 1, sending: 0, retry: 0, sent: 1, failed: 1 });

  const retrySecond = await post('/api/deliveries/second-failed/retry');
  assert.equal(retrySecond.status, 200);
  assert.equal(retrySecond.data.status, 'pending');
  const remaining = await get(failedHistory);
  assert.equal(remaining.status, 200);
  assert.deepEqual(remaining.data.messages.map(({ id }) => id), [uuid(1)]);
  assert.equal(remaining.data.next_cursor, null);

  const retryLast = await post('/api/deliveries/older-failed/retry');
  assert.equal(retryLast.status, 200);
  const empty = await get(failedHistory);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data, { messages: [], next_cursor: null });

  for (const value of ['sent', '', 'failed&delivery_status=failed']) {
    const invalid = await get(`${history}&delivery_status=${value}`);
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.data, { detail: 'invalid_delivery_status' });
  }
  t.diagnostic('Failed history skips newer non-failures, pages equal timestamps, and drops a receipt only after its last failed delivery is requeued.');
});

test('upgrading populated history preserves records and pages failures in receipt order', { timeout }, async (t) => {
  const { db, get } = await fixture(t, { beforeMigration: failedHistoryMigration });
  await db.batch([
    message(db, uuid(1), stamp - 1),
    message(db, uuid(2)),
    message(db, uuid(3)),
    message(db, uuid(4), stamp + 1),
    message(db, uuid(5), stamp + 2),
    db.prepare(`
      INSERT INTO routing_decisions (message_id, routing_decision_json)
      SELECT id, '{"mode":"explicit","rules_revision":null,"matched_rule_ids":[]}' FROM messages
    `),
    db.prepare(`
      INSERT INTO deliveries (id, message_id, target_name, kind, status, available_at, created_at, updated_at)
      VALUES ('older', ?1, 'One', 'ntfy', 'failed', ?6, ?6 + 30, ?6),
             ('tied-second', ?2, 'Two', 'ntfy', 'failed', ?6, ?6 + 20, ?6),
             ('tied-first-a', ?3, 'Three', 'ntfy', 'failed', ?6, ?6 - 20, ?6),
             ('tied-first-b', ?3, 'Four', 'ntfy', 'failed', ?6, ?6 - 30, ?6),
             ('retry-only', ?4, 'Five', 'ntfy', 'retry', ?6, ?6, ?6),
             ('successful', ?5, 'Six', 'ntfy', 'sent', ?6, ?6, ?6)
    `).bind(uuid(1), uuid(2), uuid(3), uuid(4), uuid(5), stamp),
  ]);
  const snapshot = async () => (await db.batch([
    db.prepare('SELECT * FROM messages ORDER BY id'),
    db.prepare('SELECT * FROM routing_decisions ORDER BY message_id'),
    db.prepare('SELECT * FROM deliveries ORDER BY id'),
  ])).map(({ results }) => results);
  const records = await snapshot();
  await applyMigration(db, failedHistoryMigration);
  assert.deepEqual(await snapshot(), records);

  const path = '/api/messages?limit=1&delivery_status=failed';
  const first = await get(path);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.messages.map(({ id }) => id), [uuid(3)]);
  assert.equal(first.data.messages[0].delivery_counts.failed, 2);
  assert.ok(first.data.next_cursor);
  const second = await get(`${path}&before=${first.data.next_cursor}`);
  assert.equal(second.status, 200);
  assert.deepEqual(second.data.messages.map(({ id }) => id), [uuid(2)]);
  assert.ok(second.data.next_cursor);
  const last = await get(`${path}&before=${second.data.next_cursor}`);
  assert.equal(last.status, 200);
  assert.deepEqual(last.data.messages.map(({ id }) => id), [uuid(1)]);
  assert.equal(last.data.next_cursor, null);
  t.diagnostic('0004 preserves populated receipt, decision, and delivery rows; failure cursors use receipt time rather than delivery creation time.');

  const remove = db.prepare('DELETE FROM deliveries WHERE id = ?');
  await remove.bind('tied-first-a').run();
  const remaining = await get(path);
  assert.equal(remaining.status, 200);
  assert.deepEqual(remaining.data.messages.map(({ id }) => id), [uuid(3)]);
  assert.equal(remaining.data.messages[0].delivery_counts.failed, 1);
  await remove.bind('tied-first-b').run();
  const next = await get(path);
  assert.equal(next.status, 200);
  assert.deepEqual(next.data.messages.map(({ id }) => id), [uuid(2)]);
});

test('failed history reads page-sized work even across a large same-time backlog', { timeout }, async (t) => {
  const { db, get } = await fixture(t, { measureHistory: true });
  const seed = (first, last) => db.batch([
    db.prepare(`
      WITH RECURSIVE seq(n) AS (SELECT ?1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?2)
      INSERT INTO messages (id, received_at, title, body, priority, content_hash)
      SELECT printf('00000000-0000-4000-8000-%012x', n), ?3, 'Fixture', 'Fixture', 3, 'fixture' FROM seq
    `).bind(first, last, stamp),
    db.prepare(`
      INSERT INTO deliveries (id, message_id, target_name, kind, status, available_at, created_at, updated_at)
      SELECT id, id, 'Fixture', 'ntfy', 'failed', ?3, ?3, ?3
      FROM messages WHERE id BETWEEN ?1 AND ?2
    `).bind(uuid(first), uuid(last), stamp),
  ]);

  async function page(expectedFirst, before) {
    const query = new URLSearchParams({ limit: '50', delivery_status: 'failed' });
    if (before) query.set('before', before);
    const { status, data, headers } = await get(`/api/messages?${query}`);
    assert.equal(status, 200);
    assert.deepEqual(data.messages.map(({ id }) => id),
      Array.from({ length: 50 }, (_, index) => uuid(expectedFirst - index)));
    const rowsRead = Number(headers.get('x-test-rows-read'));
    assert.ok(rowsRead > 0);
    return { cursor: data.next_cursor, rowsRead };
  }

  async function readBacklog(size) {
    const first = await page(size);
    assert.ok(first.cursor);
    const next = await page(size - 50, first.cursor);
    const deep = await page(99, encodeCursor([stamp, uuid(100)]));
    return [first.rowsRead, next.rowsRead, deep.rowsRead];
  }

  await seed(1, 1_000);
  const small = await readBacklog(1_000);
  await seed(1_001, 10_000);
  const large = await readBacklog(10_000);
  t.diagnostic(`D1 rows_read (first, next, deep; limit=50): 1,000 failures ${small}; 10,000 failures ${large}.`);
  assert.ok(small.every((rowsRead) => rowsRead < 1_000), `Page reads exceeded a page-sized budget: ${small}`);
  assert.ok(large.every((rowsRead, index) => rowsRead <= small[index] + 50), `Read work grew with the backlog: ${large}`);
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
