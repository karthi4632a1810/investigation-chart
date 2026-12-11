import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from './src/config.js';
import { checkRoute } from './src/services/accessControl.js';
import {
  buildWahaTemplateCaption,
  registerWahaWebhook,
  resolveWahaPdfFile,
  sendInvestigationReportWaha,
  wahaChatId,
} from './src/services/wahaService.js';
import { sendInvestigationReportWhatsApp } from './src/services/watiService.js';
import { noteWatiOk } from './src/services/watiBudget.js';
import { wahaAckToStatus } from './src/services/whatsappLogService.js';
import { webhookKey } from './src/services/publicLinkService.js';

function configureWaha(t) {
  const prev = {
    watiEndpoint: config.wati.endpoint,
    watiToken: config.wati.accessToken,
    wahaBaseUrl: config.waha.baseUrl,
    wahaApiKey: config.waha.apiKey,
    wahaSession: config.waha.session,
  };
  config.wati.endpoint = 'https://live-mt-server.wati.io/999999';
  config.wati.accessToken = 'Bearer test-wati-token';
  config.waha.baseUrl = 'http://179.67.196.81:2007';
  config.waha.apiKey = 'test-waha-key';
  config.waha.session = 'tenant_mapims';
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    config.wati.endpoint = prev.watiEndpoint;
    config.wati.accessToken = prev.watiToken;
    config.waha.baseUrl = prev.wahaBaseUrl;
    config.waha.apiKey = prev.wahaApiKey;
    config.waha.session = prev.wahaSession;
    noteWatiOk();
  });
}

test('buildWahaTemplateCaption mirrors WATI template header, body, and footer', () => {
  const inv = buildWahaTemplateCaption({
    template: 'investigation',
    name: 'Ramesh',
    note: 'Attached: Lab Report — Fasting sample',
  });
  assert.match(inv, /^Dear Ramesh,/);
  assert.match(inv, /Your investigation report is ready\./);
  assert.match(inv, /Attached: Lab Report — Fasting sample/);
  assert.match(inv, /For any assistance, please contact Adhiparasakthi Hospital\./);
  assert.match(inv, /_Lab report_$/);

  const labRpt = buildWahaTemplateCaption({
    template: 'mapims_lab_rpt',
    name: 'Priya',
  });
  assert.match(labRpt, /Your laboratory report is ready\./);
  assert.match(labRpt, /_Lab report_$/);
});

test('wahaChatId normalises Indian and international numbers', () => {
  assert.equal(wahaChatId('9876543210'), '919876543210@c.us');
  assert.equal(wahaChatId('09876543210'), '919876543210@c.us');
  assert.equal(wahaChatId('+91 98765 43210'), '919876543210@c.us');
  assert.equal(wahaChatId('123456789012345@lid'), '123456789012345@lid');
});

test('resolveWahaPdfFile encodes buffer to clean base64 without data-url prefix', async () => {
  const buf = Buffer.from('%PDF-1.4 test');
  const file = await resolveWahaPdfFile({ pdfBuffer: buf, fileName: 'Lab-Report-IP001' });
  assert.equal(file.mimetype, 'application/pdf');
  assert.equal(file.filename, 'Lab-Report-IP001.pdf');
  assert.equal(file.data, buf.toString('base64'));
  assert.ok(!file.data.startsWith('data:'));
});

test('sendInvestigationReportWaha uses X-Api-Key, check-exists, and POST /api/sendFile', async (t) => {
  configureWaha(t);
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : undefined });
    if (url.includes('/api/contacts/check-exists')) {
      return new Response(JSON.stringify({ numberExists: true, chatId: '123456789012345@lid' }), { status: 200 });
    }
    if (url.endsWith('/api/sendFile')) {
      return new Response(JSON.stringify({ id: 'true_123456789012345@lid_ABC123', ack: 1, ackName: 'SERVER' }), { status: 201 });
    }
    return new Response('{}', { status: 404 });
  };

  const res = await sendInvestigationReportWaha({
    digits: '919876543210',
    name: 'Karthi',
    note: 'Attached: Lab Report',
    pdfBuffer: Buffer.from('%PDF-1.4 sample'),
    fileName: 'Lab-Report-IP123.pdf',
    template: 'investigation',
  });

  assert.equal(res.provider, 'waha');
  assert.equal(res.wahaMessageId, 'true_123456789012345@lid_ABC123');
  assert.equal(res.chatId, '123456789012345@lid');

  const checkCall = calls.find((c) => c.url.includes('/api/contacts/check-exists'));
  assert.equal(checkCall.headers['X-Api-Key'], 'test-waha-key');
  assert.equal(checkCall.headers.Authorization, undefined);

  const sendCall = calls.find((c) => c.url.endsWith('/api/sendFile'));
  assert.equal(sendCall.body.session, 'tenant_mapims');
  assert.equal(sendCall.body.chatId, '123456789012345@lid');
  assert.equal(sendCall.body.file.filename, 'Lab-Report-IP123.pdf');
  assert.equal(sendCall.body.file.mimetype, 'application/pdf');
  assert.ok(sendCall.body.file.data);
  assert.match(sendCall.body.caption, /Dear Karthi,/);
  assert.match(sendCall.body.caption, /_Lab report_$/);
});

test('sendInvestigationReportWaha aborts when number is not on WhatsApp', async (t) => {
  configureWaha(t);
  let sentFile = false;
  globalThis.fetch = async (url) => {
    if (url.includes('/api/contacts/check-exists')) {
      return new Response(JSON.stringify({ numberExists: false }), { status: 200 });
    }
    if (url.endsWith('/api/sendFile')) {
      sentFile = true;
      return new Response('{}', { status: 201 });
    }
    return new Response('{}', { status: 404 });
  };

  await assert.rejects(
    () =>
      sendInvestigationReportWaha({
        digits: '919876543210',
        name: 'Test',
        pdfBuffer: Buffer.from('%PDF-1.4'),
        fileName: 'test.pdf',
      }),
    (err) => err.notOnWhatsApp === true && /not a WhatsApp number/.test(err.message),
  );
  assert.equal(sentFile, false);
});

test('sendInvestigationReportWhatsApp automatically fails over to WAHA when WATI hits 429', async (t) => {
  configureWaha(t);
  let watiCalls = 0;
  let wahaCalls = 0;

  globalThis.fetch = async (url) => {
    if (url.includes('live-mt-server.wati.io')) {
      watiCalls += 1;
      return new Response('API usage limit exceeded', { status: 429 });
    }
    if (url.includes('/api/contacts/check-exists')) {
      return new Response(JSON.stringify({ numberExists: true, chatId: '919876543210@c.us' }), { status: 200 });
    }
    if (url.endsWith('/api/sendFile')) {
      wahaCalls += 1;
      return new Response(JSON.stringify({ id: 'true_919876543210@c.us_XYZ', ack: 1, ackName: 'SERVER' }), { status: 201 });
    }
    return new Response('{}', { status: 404 });
  };

  const first = await sendInvestigationReportWhatsApp({
    toNumber: '9876543210',
    name: 'Asha',
    note: 'Attached: Discharge Summary',
    pdfBuffer: Buffer.from('%PDF-1.4 summary'),
    fileName: 'Discharge-Summary-IP1.pdf',
  });
  assert.equal(watiCalls, 1);
  assert.equal(wahaCalls, 1);
  assert.equal(first.provider, 'waha');
  assert.equal(first.failoverFrom, 'wati');
  assert.equal(first.wahaMessageId, 'true_919876543210@c.us_XYZ');

  // While WATI is paused from 429, subsequent calls fail over straight to WAHA without re-hitting WATI.
  const second = await sendInvestigationReportWhatsApp({
    toNumber: '9876543210',
    name: 'Asha',
    note: 'Attached: Lab Report',
    pdfBuffer: Buffer.from('%PDF-1.4 lab'),
    fileName: 'Lab-Report-IP1.pdf',
  });
  assert.equal(watiCalls, 1);
  assert.equal(wahaCalls, 2);
  assert.equal(second.provider, 'waha');
  assert.equal(second.failoverFrom, 'wati');
});

test('registerWahaWebhook configures PUT /api/sessions/{session} with custom secret header', async (t) => {
  configureWaha(t);
  let putBody = null;
  globalThis.fetch = async (url, opts = {}) => {
    if (url.endsWith('/api/sessions/tenant_mapims') && (opts.method || 'GET') === 'GET') {
      return new Response(JSON.stringify({ name: 'tenant_mapims', status: 'WORKING', config: { proxy: null } }), { status: 200 });
    }
    if (url.endsWith('/api/sessions/tenant_mapims') && opts.method === 'PUT') {
      putBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ name: 'tenant_mapims', status: 'STARTING', config: putBody.config }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const res = await registerWahaWebhook({ baseUrl: 'https://reports.example.org/' });
  assert.equal(res.ok, true);
  assert.equal(res.webhookUrl, `https://reports.example.org/api/public/waha-webhook/${webhookKey()}`);
  assert.equal(putBody.config.proxy, null);
  assert.equal(putBody.config.webhooks.length, 1);
  assert.deepEqual(putBody.config.webhooks[0].events, ['message', 'message.ack', 'session.status']);
  assert.equal(putBody.config.webhooks[0].customHeaders[0].name, 'X-Webhook-Secret');
});

test('wahaAckToStatus maps WAHA ack codes/names and accessControl protects WAHA admin routes', () => {
  assert.equal(wahaAckToStatus(1, 'SERVER'), 'sent');
  assert.equal(wahaAckToStatus(2, 'DEVICE'), 'delivered');
  assert.equal(wahaAckToStatus(3, 'READ'), 'read');
  assert.equal(wahaAckToStatus(4, 'PLAYED'), 'read');
  assert.equal(wahaAckToStatus(-1, 'ERROR'), 'failed');

  const reader = { isSuperAdmin: false, permissions: { screens: { monitor: 'read' } } };
  const writer = { isSuperAdmin: false, permissions: { screens: { monitor: 'write' } } };
  assert.notEqual(checkRoute(reader, 'GET', '/api/admin/whatsapp/waha-status'), true);
  assert.notEqual(checkRoute(reader, 'POST', '/api/admin/whatsapp/waha-webhook/register'), true);
  assert.equal(checkRoute(writer, 'GET', '/api/admin/whatsapp/waha-status'), true);
  assert.equal(checkRoute(writer, 'POST', '/api/admin/whatsapp/waha-webhook/register'), true);
});
