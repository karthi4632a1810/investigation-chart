import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';

process.env.WATI_WEBHOOK_KEY = 'test-webhook-secret-key';
process.env.WATI_URL = 'https://live-mt-server.wati.io/10190409';
process.env.WATI_TOKEN = 'test-token';
process.env.WATI_STATUS_POLL = 'false';
process.env.WATI_STATUS_CHECKS_PER_DAY = '0';
process.env.WHATSAPP_RETRY_ENABLED = 'false';
process.env.WHATSAPP_RETRY_NOT_ON_WHATSAPP = 'false';

const { setMongoCollectionFactoryForTest } = await import('../src/services/mongo.js');
const { ensureWatiQuotaSafeDefaults, loadSettings, setting, updateSettings } = await import('../src/services/appSettingsService.js');
const {
  clearPendingRetries,
  getPollState,
  getWhatsappMessage,
  handleWatiWebhook,
  importWatiHistory,
  logSendResult,
  logSendStart,
  pollWhatsAppStatuses,
  requeueRateLimitedSends,
  webhookStatus,
} = await import('../src/services/whatsappLogService.js');
const { runDueRetries } = await import('../src/services/whatsappRetryService.js');
const { webhookKey } = await import('../src/services/publicLinkService.js');
const { createApp } = await import('../src/index.js');

// ---- Minimal in-memory Mongo collection mock for unit tests ----
function cloneDoc(val) {
  if (val instanceof ObjectId) return new ObjectId(val);
  if (val instanceof Date) return new Date(val.getTime());
  if (Array.isArray(val)) return val.map(cloneDoc);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = cloneDoc(v);
    return out;
  }
  return val;
}

function getPath(obj, path) {
  return path.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), obj);
}

function setPath(obj, path, val) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = val;
}

function unsetPath(obj, path) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!cur || typeof cur !== 'object') return;
    cur = cur[parts[i]];
  }
  if (cur && typeof cur === 'object') delete cur[parts[parts.length - 1]];
}

function valEq(a, b) {
  if (a instanceof ObjectId || b instanceof ObjectId) return String(a) === String(b);
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

function matchesCond(docVal, cond) {
  if (cond && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof ObjectId) && !Array.isArray(cond)) {
    const keys = Object.keys(cond);
    if (keys.some((k) => k.startsWith('$'))) {
      for (const [op, target] of Object.entries(cond)) {
        if (op === '$in') {
          const arr = Array.isArray(docVal) ? docVal : [docVal];
          if (!arr.some((v) => target.some((t) => valEq(v, t)))) return false;
        } else if (op === '$ne') {
          if (valEq(docVal ?? null, target)) return false;
        } else if (op === '$gte') {
          if (docVal == null || docVal < target) return false;
        } else if (op === '$lte') {
          if (docVal == null || docVal > target) return false;
        } else if (op === '$exists') {
          if (Boolean(docVal !== undefined) !== Boolean(target)) return false;
        }
      }
      return true;
    }
  }
  if (Array.isArray(docVal)) return docVal.some((v) => valEq(v, cond));
  if (cond === null) return docVal === null || docVal === undefined;
  return valEq(docVal, cond);
}

function matchesFilter(doc, filter = {}) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
    } else if (key === '$and') {
      if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
    } else if (!matchesCond(getPath(doc, key), cond)) {
      return false;
    }
  }
  return true;
}

function makeMemoryDb() {
  const cols = new Map();
  const getCol = (name) => {
    if (!cols.has(name)) cols.set(name, []);
    const rows = cols.get(name);
    const applyUpdate = (doc, update) => {
      if (update.$set) for (const [k, v] of Object.entries(update.$set)) setPath(doc, k, v);
      if (update.$unset) for (const k of Object.keys(update.$unset)) unsetPath(doc, k);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) setPath(doc, k, (getPath(doc, k) || 0) + v);
      }
      if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
          const cur = getPath(doc, k) || [];
          if (v && typeof v === 'object' && Array.isArray(v.$each)) {
            cur.push(...v.$each);
            if (typeof v.$slice === 'number' && v.$slice < 0 && cur.length > -v.$slice) {
              cur.splice(0, cur.length + v.$slice);
            }
          } else {
            cur.push(v);
          }
          setPath(doc, k, cur);
        }
      }
    };
    return {
      rows,
      async createIndex() {},
      async findOne(filter = {}) {
        const found = rows.find((d) => matchesFilter(d, filter));
        return found ? cloneDoc(found) : null;
      },
      find(filter = {}) {
        let list = rows.filter((d) => matchesFilter(d, filter)).map((d) => cloneDoc(d));
        let limitN = Infinity;
        const cursor = {
          sort(spec) {
            const entries = Object.entries(spec);
            list.sort((a, b) => {
              for (const [k, dir] of entries) {
                const av = getPath(a, k);
                const bv = getPath(b, k);
                if (av == null && bv == null) continue;
                if (av == null) return -1 * dir;
                if (bv == null) return 1 * dir;
                if (av < bv) return -1 * dir;
                if (av > bv) return 1 * dir;
              }
              return 0;
            });
            return cursor;
          },
          limit(n) {
            limitN = n;
            return cursor;
          },
          async toArray() {
            return list.slice(0, limitN);
          },
        };
        return cursor;
      },
      async insertOne(doc) {
        const copy = cloneDoc(doc);
        if (!copy._id) copy._id = new ObjectId();
        rows.push(copy);
        return { insertedId: copy._id };
      },
      async updateOne(filter, update, opts = {}) {
        const idx = rows.findIndex((d) => matchesFilter(d, filter));
        if (idx === -1) {
          if (!opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
          const doc = {};
          if (filter._id !== undefined) doc._id = filter._id;
          if (update.$setOnInsert) for (const [k, v] of Object.entries(update.$setOnInsert)) setPath(doc, k, v);
          applyUpdate(doc, update);
          if (!doc._id) doc._id = new ObjectId();
          rows.push(doc);
          return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
        }
        applyUpdate(rows[idx], update);
        return { matchedCount: 1, modifiedCount: 1 };
      },
      async updateMany(filter, update) {
        let count = 0;
        for (const doc of rows) {
          if (matchesFilter(doc, filter)) {
            applyUpdate(doc, update);
            count += 1;
          }
        }
        return { matchedCount: count, modifiedCount: count };
      },
      async countDocuments(filter = {}) {
        return rows.filter((d) => matchesFilter(d, filter)).length;
      },
    };
  };
  return { getCol };
}

test('defaults keep automatic retries and WATI status polling turned off', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  assert.equal(setting('retry.enabled'), false);
  assert.equal(setting('retry.notOnWhatsApp'), false);
  assert.equal(setting('wati.statusPolling'), false);
  assert.equal(setting('wati.statusChecksPerDay'), 0);
});

test('quota-safe migration overrides stale Mongo retry/polling true values once and clears queued retries', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);

  await db.getCol('app_settings').insertOne({
    _id: 'master',
    values: {
      retry: { enabled: true, notOnWhatsApp: true },
      wati: { statusPolling: true, statusChecksPerDay: 100 },
    },
  });
  const staleId = new ObjectId();
  await db.getCol('whatsapp_messages').insertOne({
    _id: staleId,
    status: 'failed',
    document: 'lab',
    regNo: '12345',
    reportDate: '2026-12-10',
    nextRetryAt: new Date(Date.now() - 60_000),
    autoRetry: true,
  });

  await loadSettings();
  assert.equal(setting('retry.enabled'), true);

  const migrated = await ensureWatiQuotaSafeDefaults();
  assert.equal(migrated, true);
  assert.equal(setting('retry.enabled'), false);
  assert.equal(setting('retry.notOnWhatsApp'), false);
  assert.equal(setting('wati.statusPolling'), false);
  assert.equal(setting('wati.statusChecksPerDay'), 0);

  const msg = await getWhatsappMessage(String(staleId));
  assert.equal(msg.nextRetryAt, null);
  assert.equal(msg.autoRetry, false);

  // Second run is a no-op so explicit admin choices later are respected.
  await updateSettings({ 'retry.enabled': true }, 'superadmin');
  const migratedAgain = await ensureWatiQuotaSafeDefaults();
  assert.equal(migratedAgain, false);
  assert.equal(setting('retry.enabled'), true);
});

test('retry system off prevents queuing, requeuing, and running due retries', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  const id = await logSendStart({
    trigger: 'auto',
    document: 'lab',
    documentLabel: 'Lab Report',
    reportDate: '2026-12-10',
    regNo: 'UHID100',
    patientName: 'KARTHICK',
    toNumber: '919962460782',
    template: 'mapims_lab_rpt',
  });

  await logSendResult(id, { ok: false, error: 'WATI API usage limit exceeded (429)' });
  const failed = await getWhatsappMessage(id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.autoRetry, false);
  assert.equal(failed.nextRetryAt, null);

  assert.equal(await requeueRateLimitedSends(), 0);

  // Even if a record still had a past nextRetryAt, runDueRetries does nothing while off.
  await db.getCol('whatsapp_messages').updateOne({ _id: new ObjectId(id) }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });
  await runDueRetries();
  const stillFailed = await getWhatsappMessage(id);
  assert.equal(stillFailed.status, 'failed');

  assert.equal(await clearPendingRetries(), 1);
  assert.equal((await getWhatsappMessage(id)).nextRetryAt, null);
});

test('WATI status polling and history import skip API calls when polling is off', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  let fetchCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCount += 1;
    throw new Error('Should not call WATI API');
  };
  try {
    const state = await pollWhatsAppStatuses();
    assert.equal(state.enabled, false);
    assert.equal(state.skipped, 'Status checks turned off (Master Settings)');

    const forced = await pollWhatsAppStatuses({ force: true });
    assert.equal(forced.skipped, "Today's 0 status checks are used up");

    const imported = await importWatiHistory(['+919962460782']);
    assert.equal(imported, 0);
    assert.equal(fetchCount, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('webhookStatus recognizes WATI v1 and v2 status events and ignores inbound chat messages', () => {
  assert.equal(webhookStatus({ eventType: 'templateMessageSent' }), 'sent');
  assert.equal(webhookStatus({ eventType: 'templateMessageSent_v2' }), 'sent');
  assert.equal(webhookStatus({ eventType: 'sentMessageDELIVERED' }), 'delivered');
  assert.equal(webhookStatus({ eventType: 'sentMessageDELIVERED_v2' }), 'delivered');
  assert.equal(webhookStatus({ eventType: 'sentMessageREAD' }), 'read');
  assert.equal(webhookStatus({ eventType: 'sentMessageREAD_v2' }), 'read');
  assert.equal(webhookStatus({ eventType: 'sentMessageREPLIED_v2' }), 'read');
  assert.equal(webhookStatus({ eventType: 'templateMessageFailed' }), 'failed');
  assert.equal(webhookStatus({ eventType: 'sentMessageFAILED_v2' }), 'failed');
  assert.equal(webhookStatus({ eventType: 'message', statusString: 'Received' }), null);
  assert.equal(webhookStatus({ eventType: 'templateReviewed' }), null);
});

test('handleWatiWebhook updates sent -> delivered -> read via localMessageId and waId fallback', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  const id1 = await logSendStart({
    trigger: 'auto',
    document: 'lab',
    documentLabel: 'Lab Report',
    reportDate: '2026-12-10',
    regNo: 'UHID201',
    patientName: 'S. SARASWATHI',
    toNumber: '919840123456',
    template: 'mapims_lab_rpt',
  });
  await logSendResult(id1, { ok: true, response: { result: true, localMessageId: 'local-abc-1', validWhatsAppNumber: true } });

  const deliveredRes = await handleWatiWebhook({
    eventType: 'sentMessageDELIVERED_v2',
    statusString: 'Delivered',
    localMessageId: 'local-abc-1',
    whatsappMessageId: 'wamid.test.1',
    id: 'wati-id-1',
    timestamp: '1796900000',
  });
  assert.equal(deliveredRes.matched, true);
  assert.equal(deliveredRes.status, 'delivered');
  assert.equal(deliveredRes.changed, true);

  const readRes = await handleWatiWebhook({
    eventType: 'sentMessageREAD_v2',
    statusString: 'Read',
    whatsappMessageId: 'wamid.test.1',
    timestamp: '1796900120',
  });
  assert.equal(readRes.matched, true);
  assert.equal(readRes.status, 'read');
  assert.equal(readRes.changed, true);

  // Out-of-order older status does not move read backward to delivered.
  const staleRes = await handleWatiWebhook({
    eventType: 'sentMessageDELIVERED_v2',
    statusString: 'Delivered',
    whatsappMessageId: 'wamid.test.1',
    timestamp: '1796900010',
  });
  assert.equal(staleRes.matched, true);
  assert.equal(staleRes.changed, false);

  const rec1 = await getWhatsappMessage(id1);
  assert.equal(rec1.status, 'read');
  assert.equal(rec1.whatsappMessageId, 'wamid.test.1');
  assert.ok(rec1.deliveredAt);
  assert.ok(rec1.readAt);

  // Fallback by waId when WATI send response didn't return an id.
  const id2 = await logSendStart({
    trigger: 'manual',
    document: 'lab',
    documentLabel: 'Lab Report',
    reportDate: '2026-12-10',
    regNo: 'UHID202',
    patientName: 'ARUN KUMAR',
    toNumber: '919840999888',
    template: 'mapims_lab_rpt',
  });
  await logSendResult(id2, { ok: true, response: { result: true } });

  const failRes = await handleWatiWebhook({
    eventType: 'templateMessageFailed',
    statusString: 'Failed',
    waId: '919840999888',
    whatsappMessageId: 'wamid.test.2',
    failedCode: '131026',
    failedDetail: 'Message undeliverable',
    text: 'Dear ARUN KUMAR, Your laboratory report is ready.',
    created: new Date().toISOString(),
  });
  assert.equal(failRes.matched, true);
  assert.equal(failRes.status, 'failed');
  assert.equal(failRes.changed, true);

  const rec2 = await getWhatsappMessage(id2);
  assert.equal(rec2.status, 'failed');
  assert.equal(rec2.notOnWhatsApp, true);
  assert.equal(rec2.autoRetry, false);
  assert.equal(rec2.nextRetryAt, null);

  // Unmatched EMR webhook still marks webhook active without touching our records.
  const unmatched = await handleWatiWebhook({
    eventType: 'sentMessageDELIVERED_v2',
    whatsappMessageId: 'wamid.other.emr',
    waId: '919999999999',
  });
  assert.equal(unmatched.matched, false);
  assert.equal(getPollState().webhook.active, true);
});

test('HTTP webhook route validates key, supports GET verification, and processes POST batch payloads', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  const id = await logSendStart({
    trigger: 'manual',
    document: 'lab',
    documentLabel: 'Lab Report',
    reportDate: '2026-12-10',
    regNo: 'UHID300',
    patientName: 'PRIYA DEVI',
    toNumber: '919876543210',
    template: 'mapims_lab_rpt',
  });
  await logSendResult(id, { ok: true, response: { result: true, localMessageId: 'http-hook-1' } });

  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  const key = webhookKey();

  try {
    const badGet = await fetch(`http://127.0.0.1:${port}/api/public/wati-webhook/wrong-key`);
    assert.equal(badGet.status, 404);

    const okGet = await fetch(`http://127.0.0.1:${port}/api/public/wati-webhook/${key}`);
    assert.equal(okGet.status, 200);
    assert.deepEqual(await okGet.json(), { ok: true, webhook: 'wati' });

    const okPost = await fetch(`http://127.0.0.1:${port}/api/public/wati-webhook/${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { eventType: 'sentMessageDELIVERED_v2', statusString: 'Delivered', localMessageId: 'http-hook-1', whatsappMessageId: 'wamid.http.1' },
        { eventType: 'sentMessageREAD_v2', statusString: 'Read', whatsappMessageId: 'wamid.http.1' },
      ]),
    });
    assert.equal(okPost.status, 200);
    const body = await okPost.json();
    assert.equal(body.ok, true);
    assert.equal(body.results.length, 2);
    assert.equal(body.results[0].status, 'delivered');
    assert.equal(body.results[1].status, 'read');

    const msg = await getWhatsappMessage(id);
    assert.equal(msg.status, 'read');
    assert.equal(msg.whatsappMessageId, 'wamid.http.1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
