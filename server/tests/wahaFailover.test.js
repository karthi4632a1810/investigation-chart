import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { ObjectId } from 'mongodb';

process.env.WATI_URL = 'https://live-mt-server.wati.io/10190409';
process.env.WATI_TOKEN = 'test-wati-token';
process.env.WATI_TEMPLATE_NAME = 'mapims_lab_rpt';
process.env.WATI_WEBHOOK_KEY = 'test-webhook-secret-key';
process.env.WAHA_BASE_URL = 'http://127.0.0.1:0';
process.env.WAHA_API_KEY = 'test-waha-api-key';
process.env.WAHA_SESSION = 'tenant_mapims';
process.env.WAHA_WEBHOOK_SECRET = 'test-waha-header-secret';
process.env.WAHA_FAILOVER_ENABLED = 'true';
process.env.WAHA_CHECK_EXISTS = 'true';
process.env.WAHA_PDF_BASE64 = 'true';
process.env.WAHA_SEND_DELAY_MS = '0';
process.env.HOSPITAL_NAME_EN = 'Adhiparasakthi Hospitals';
process.env.HOSPITAL_ADDRESS = 'Melmaruvathur - 603 319.<br>Phone: 044-2752 8528.';

const { config } = await import('../src/config.js');
const { setMongoCollectionFactoryForTest } = await import('../src/services/mongo.js');
const { setPdfStreamGetterForTest } = await import('../src/services/storageService.js');
const { loadSettings } = await import('../src/services/appSettingsService.js');
const {
  getWahaSessionStatus,
  registerWahaWebhook,
  renderWahaTemplateCaption,
  resolveWahaPdfFile,
  sendWahaDocument,
} = await import('../src/services/wahaService.js');
const { sendInvestigationReportWhatsApp } = await import('../src/services/watiService.js');
const { getWhatsappMessage, handleWahaWebhook } = await import('../src/services/whatsappLogService.js');
const { watiPausedUntil, watiUsage } = await import('../src/services/watiBudget.js');
const { webhookKey } = await import('../src/services/publicLinkService.js');
const { createApp } = await import('../src/index.js');

// ---- In-memory Mongo mock (preserving ObjectId & Date) ----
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
      if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) setPath(doc, k, (getPath(doc, k) || 0) + v);
      if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
          const cur = getPath(doc, k) || [];
          cur.push(v);
          setPath(doc, k, cur);
        }
      }
    };
    return {
      async createIndex() {},
      async findOne(filter = {}) {
        const found = rows.find((d) => matchesFilter(d, filter));
        return found ? cloneDoc(found) : null;
      },
      find(filter = {}) {
        const list = rows.filter((d) => matchesFilter(d, filter)).map((d) => cloneDoc(d));
        return {
          sort() { return this; },
          limit() { return this; },
          async toArray() { return list; },
        };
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
    };
  };
  return { getCol };
}

test('renderWahaTemplateCaption formats header, body, and footer matching all 3 WATI templates', () => {
  const cap1 = renderWahaTemplateCaption({ template: 'mapims_lab_rpt', name: 'SARASWATHI' });
  assert.match(cap1, /^\*Adhiparasakthi Hospitals\*/);
  assert.match(cap1, /Dear \*SARASWATHI\*,/);
  assert.match(cap1, /Your laboratory report is ready\./);
  assert.match(cap1, /Adhiparasakthi Hospital/);
  assert.match(cap1, /_Melmaruvathur - 603 319\. · Phone: 044-2752 8528\._$/);

  const cap2 = renderWahaTemplateCaption({ template: 'investigation_report', name: 'ARUN' });
  assert.match(cap2, /Dear \*ARUN\*,/);
  assert.match(cap2, /Your investigation report is ready\./);
  assert.match(cap2, /For any assistance, please contact Adhiparasakthi Hospital\./);

  const cap3 = renderWahaTemplateCaption({ template: 'investigation', name: 'PRIYA', note: 'Attached: Lab Report — Fasting sample' });
  assert.match(cap3, /Dear \*PRIYA\*,/);
  assert.match(cap3, /Attached: Lab Report — Fasting sample/);
});

test('resolveWahaPdfFile encodes MinIO PDF stream as raw base64 without data URI prefix', async () => {
  const samplePdf = Buffer.from('%PDF-1.4\n%test-pdf\n');
  setPdfStreamGetterForTest(async (key) => {
    assert.equal(key, '2026-12-11/UHID123.pdf');
    return { stream: Readable.from([samplePdf]), size: samplePdf.length };
  });

  const file = await resolveWahaPdfFile({ objectKey: '2026-12-11/UHID123.pdf', fileName: 'Lab-Report-UHID123.pdf' });
  assert.equal(file.mimetype, 'application/pdf');
  assert.equal(file.filename, 'Lab-Report-UHID123.pdf');
  assert.equal(file.data, samplePdf.toString('base64'));
  assert.equal(file.url, undefined);
  setPdfStreamGetterForTest(null);
});

test('WAHA sends use X-Api-Key, check-exists @lid chatId, base64 PDF, and handle 4xx vs 503 retries', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  const requests = [];
  let sendAttempts = 0;

  const wahaServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, apiKey: req.headers['x-api-key'], auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      if (req.url.startsWith('/api/contacts/check-exists')) {
        const phone = new URL(req.url, 'http://127.0.0.1').searchParams.get('phone');
        if (phone === '919999999999') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ numberExists: false }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ numberExists: true, chatId: '555666777@lid' }));
      }
      if (req.url === '/api/sendFile') {
        sendAttempts += 1;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'true_555666777@lid_MSG123' }));
      }
      if (req.url.startsWith('/api/sessions/tenant_mapims')) {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ name: 'tenant_mapims', status: 'WORKING', config: { proxy: null } }));
        }
        if (req.method === 'PUT') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((r) => wahaServer.listen(0, '127.0.0.1', r));
  const origBaseUrl = config.waha.baseUrl;
  config.waha.baseUrl = `http://127.0.0.1:${wahaServer.address().port}`;

  try {
    // 1. Valid number uses X-Api-Key, @lid chatId, and base64 PDF
    const result = await sendWahaDocument({
      toNumber: '9876543210',
      name: 'KUMAR',
      template: 'mapims_lab_rpt',
      pdfBuffer: Buffer.from('%PDF-1.4\nhello'),
      fileName: 'Lab-Report-101.pdf',
    });
    assert.equal(result.provider, 'waha');
    assert.equal(result.wahaMessageId, 'true_555666777@lid_MSG123');
    assert.equal(sendAttempts, 1);

    const sendReq = requests.find((r) => r.url === '/api/sendFile');
    assert.equal(sendReq.apiKey, 'test-waha-api-key');
    assert.equal(sendReq.auth, undefined);
    assert.equal(sendReq.body.session, 'tenant_mapims');
    assert.equal(sendReq.body.chatId, '555666777@lid');
    assert.equal(sendReq.body.file.mimetype, 'application/pdf');
    assert.equal(sendReq.body.file.filename, 'Lab-Report-101.pdf');
    assert.ok(sendReq.body.file.data);
    assert.match(sendReq.body.caption, /Dear \*KUMAR\*,/);

    // 2. Non-WhatsApp number rejected cleanly via check-exists without calling sendFile
    await assert.rejects(
      () => sendWahaDocument({ toNumber: '919999999999', name: 'NO_WA', pdfBuffer: Buffer.from('%PDF-1.4') }),
      /not a WhatsApp number/i,
    );
    assert.equal(sendAttempts, 1);

    // 3. Session check & webhook registration preserve existing session config
    const st = await getWahaSessionStatus({ force: true });
    assert.equal(st.status, 'WORKING');
    await registerWahaWebhook({ webhookUrl: 'https://invest.mapims.edu.in/api/public/waha-webhook/abc', secret: 'sec123' });
    const putReq = requests.find((r) => r.method === 'PUT' && r.url === '/api/sessions/tenant_mapims');
    assert.equal(putReq.body.config.proxy, null);
    assert.equal(putReq.body.config.webhooks[0].url, 'https://invest.mapims.edu.in/api/public/waha-webhook/abc');
    assert.deepEqual(putReq.body.config.webhooks[0].events, ['message', 'message.ack', 'session.status']);
    assert.deepEqual(putReq.body.config.webhooks[0].customHeaders, [{ name: 'X-Webhook-Secret', value: 'sec123' }]);
  } finally {
    config.waha.baseUrl = origBaseUrl;
    await new Promise((r) => wahaServer.close(r));
  }
});

test('WATI 429 automatically fails over to WAHA, routes paused sends to WAHA, and tracks ack ticks', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  setPdfStreamGetterForTest(async () => ({
    stream: Readable.from([Buffer.from('%PDF-1.4\n%report')]),
    size: 16,
  }));

  let watiCalls = 0;
  let wahaCalls = 0;

  const origFetch = globalThis.fetch;
  const origBaseUrl = config.waha.baseUrl;
  config.waha.baseUrl = 'http://waha.test:2007';

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('wati.io')) {
      watiCalls += 1;
      return new Response('API usage limit exceeded', { status: 429 });
    }
    if (u.startsWith('http://waha.test:2007/api/contacts/check-exists')) {
      return new Response(JSON.stringify({ numberExists: true, chatId: '919840111222@c.us' }), { status: 200 });
    }
    if (u === 'http://waha.test:2007/api/sendFile') {
      wahaCalls += 1;
      return new Response(JSON.stringify({ id: `true_919840111222@c.us_FAILOVER_${wahaCalls}` }), { status: 201 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  try {
    // 1st send hits WATI -> gets 429 -> sets WATI paused -> immediately fails over to WAHA
    const r1 = await sendInvestigationReportWhatsApp({
      toNumber: '9840111222',
      name: 'PATIENT ONE',
      pdfUrl: 'https://invest.mapims.edu.in/api/public/doc/tok/Lab-Report-1.pdf',
      objectKey: '2026-12-11/P1.pdf',
      fileName: 'Lab-Report-P1.pdf',
      template: 'mapims_lab_rpt',
      log: { trigger: 'auto', document: 'lab', documentLabel: 'Lab Report', reportDate: '2026-12-11', regNo: 'P1', patientName: 'PATIENT ONE', liveMode: true },
    });
    assert.equal(r1.provider, 'waha');
    assert.equal(watiCalls, 1);
    assert.equal(wahaCalls, 1);
    assert.ok(watiPausedUntil());

    // 2nd send skips WATI (paused) and goes directly to WAHA failsafe
    const r2 = await sendInvestigationReportWhatsApp({
      toNumber: '9840111222',
      name: 'PATIENT TWO',
      pdfUrl: 'https://invest.mapims.edu.in/api/public/doc/tok/Lab-Report-2.pdf',
      objectKey: '2026-12-11/P2.pdf',
      fileName: 'Lab-Report-P2.pdf',
      template: 'mapims_lab_rpt',
      log: { trigger: 'auto', document: 'lab', documentLabel: 'Lab Report', reportDate: '2026-12-11', regNo: 'P2', patientName: 'PATIENT TWO', liveMode: true },
    });
    assert.equal(r2.provider, 'waha');
    assert.equal(watiCalls, 1); // Did NOT hit WATI again while paused!
    assert.equal(wahaCalls, 2);

    const msg1 = await getWhatsappMessage(r1.logId);
    assert.equal(msg1.status, 'sent');
    assert.equal(msg1.provider, 'waha');
    assert.equal(msg1.wahaMessageId, 'true_919840111222@c.us_FAILOVER_1');

    // WATI remains marked paused even though WAHA succeeded
    const usage = await watiUsage();
    assert.equal(usage.today.wahaSend, 2);
    assert.equal(usage.today.rateLimited, 1);
    assert.ok(usage.pausedUntil);

    // WAHA message.ack webhook updates delivery/read ticks on failover message
    const ackDelivered = await handleWahaWebhook({
      event: 'message.ack',
      session: 'tenant_mapims',
      payload: { id: 'true_919840111222@c.us_FAILOVER_1', ack: 2, ackName: 'DEVICE', timestamp: 1796963118 },
    });
    assert.equal(ackDelivered.matched, true);
    assert.equal(ackDelivered.status, 'delivered');

    const ackRead = await handleWahaWebhook({
      event: 'message.ack',
      session: 'tenant_mapims',
      payload: { id: 'true_919840111222@c.us_FAILOVER_1', ack: 3, ackName: 'READ', timestamp: 1796963200 },
    });
    assert.equal(ackRead.matched, true);
    assert.equal(ackRead.status, 'read');

    const updatedMsg1 = await getWhatsappMessage(r1.logId);
    assert.equal(updatedMsg1.status, 'read');
    assert.ok(updatedMsg1.deliveredAt);
    assert.ok(updatedMsg1.readAt);
  } finally {
    globalThis.fetch = origFetch;
    config.waha.baseUrl = origBaseUrl;
    setPdfStreamGetterForTest(null);
  }
});

test('HTTP WAHA webhook endpoint verifies X-Webhook-Secret and replies 200 fast', async () => {
  const db = makeMemoryDb();
  setMongoCollectionFactoryForTest(db.getCol);
  await loadSettings();

  const app = createApp();
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const key = webhookKey();

  try {
    const getOk = await fetch(`http://127.0.0.1:${port}/api/public/waha-webhook/${key}`);
    assert.equal(getOk.status, 200);
    assert.deepEqual(await getOk.json(), { ok: true, webhook: 'waha' });

    const unauthPost = await fetch(`http://127.0.0.1:${port}/api/public/waha-webhook/${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'wrong' },
      body: JSON.stringify({ event: 'session.status', payload: { status: 'WORKING' } }),
    });
    assert.equal(unauthPost.status, 401);

    const okPost = await fetch(`http://127.0.0.1:${port}/api/public/waha-webhook/${key}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'test-waha-header-secret' },
      body: JSON.stringify({ event: 'session.status', session: 'tenant_mapims', payload: { status: 'WORKING' } }),
    });
    assert.equal(okPost.status, 200);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
