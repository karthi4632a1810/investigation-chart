import test from 'node:test';
import assert from 'node:assert/strict';
import { setting } from './src/services/appSettingsService.js';
import { syncWhatsAppRetryWorker } from './src/services/whatsappRetryService.js';
import {
  getPollState,
  pollWhatsAppStatuses,
  requeueRateLimitedSends,
  syncWhatsAppStatusPoller,
} from './src/services/whatsappLogService.js';
import { buildWebhookUrl, registerWatiWebhook } from './src/services/watiWebhookService.js';
import { isWebhookKey, webhookKey } from './src/services/publicLinkService.js';
import { checkRoute } from './src/services/accessControl.js';
import { GUIDE } from './src/services/appGuide.js';
import { SETTINGS } from './src/services/appSettingsService.js';
import { sendInvestigationReportWhatsApp } from './src/services/watiService.js';
import { noteWatiOk, watiPausedUntil } from './src/services/watiBudget.js';
import { config } from './src/config.js';

test('retry and status polling default to off', () => {
  assert.equal(setting('retry.enabled'), false);
  assert.equal(setting('retry.notOnWhatsApp'), false);
  assert.equal(setting('wati.statusPolling'), false);
});

test('retry worker and status poller stay disabled when settings are off', async () => {
  assert.equal(syncWhatsAppRetryWorker(), false);
  assert.equal(syncWhatsAppStatusPoller(), false);
  assert.equal(await requeueRateLimitedSends(), 0);
  const poll = await pollWhatsAppStatuses();
  assert.equal(poll.enabled, false);
  assert.equal(poll.skipped, 'Status checks turned off (Master Settings)');
});

test('webhook key verification uses constant-time match', () => {
  const key = webhookKey();
  assert.ok(key.length >= 16);
  assert.equal(isWebhookKey(key), true);
  assert.equal(isWebhookKey(`${key}x`), false);
  assert.equal(isWebhookKey('wrong-key'), false);
});

test('buildWebhookUrl validates public URLs and rejects localhost', () => {
  assert.throws(() => buildWebhookUrl(''), /Public base URL is required/);
  assert.throws(() => buildWebhookUrl('http://localhost:2003'), /cannot reach localhost/);
  assert.throws(() => buildWebhookUrl('ftp://example.com'), /https:\/\/ or http:\/\//);
  assert.equal(
    buildWebhookUrl('https://reports.example.org/'),
    `https://reports.example.org/api/public/wati-webhook/${webhookKey()}`,
  );
});

test('registerWatiWebhook creates, updates, or leaves unchanged via WATI API', async (t) => {
  const prevEndpoint = config.wati.endpoint;
  const prevToken = config.wati.accessToken;
  config.wati.endpoint = 'https://live-mt-server.wati.io/999999';
  config.wati.accessToken = 'Bearer test-token';

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    config.wati.endpoint = prevEndpoint;
    config.wati.accessToken = prevToken;
  });

  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    if (url.endsWith('/api/ext/v3/webhooks')) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/api/ext/v3/webhooks/event-types')) {
      return new Response(
        JSON.stringify(['templateMessageSent', 'sentMessageDELIVERED_v2', 'sentMessageREAD_v2', 'templateMessageFailed']),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/v2/webhookEndpoints')) {
      return new Response(JSON.stringify({ result: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const created = await registerWatiWebhook({ baseUrl: 'https://reports.example.org', phoneNumber: '+91 98765 43210' });
  assert.equal(created.action, 'created');
  assert.equal(created.webhookUrl, `https://reports.example.org/api/public/wati-webhook/${webhookKey()}`);
  const postCall = calls.find((c) => c.method === 'POST');
  assert.ok(postCall);
  assert.equal(postCall.body[0].phoneNumber, '919876543210');
  assert.equal(postCall.body[0].status, 1);
  assert.deepEqual(postCall.body[0].eventTypes, [
    'templateMessageSent',
    'sentMessageDELIVERED_v2',
    'sentMessageREAD_v2',
    'templateMessageFailed',
  ]);
});

test('registerWatiWebhook updates existing disabled/incomplete webhook and skips when unchanged', async (t) => {
  const prevEndpoint = config.wati.endpoint;
  const prevToken = config.wati.accessToken;
  config.wati.endpoint = 'https://live-mt-server.wati.io/999999';
  config.wati.accessToken = 'Bearer test-token';

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    config.wati.endpoint = prevEndpoint;
    config.wati.accessToken = prevToken;
  });

  const targetUrl = `https://reports.example.org/api/public/wati-webhook/${webhookKey()}`;
  let existing = {
    id: 'wh_123',
    url: targetUrl,
    status: 'Disabled',
    eventTypes: ['message', 'templateMessageSent'],
  };
  let putCalled = 0;

  globalThis.fetch = async (url, opts = {}) => {
    if (url.endsWith('/api/ext/v3/webhooks') && (opts.method || 'GET') === 'GET') {
      return new Response(JSON.stringify([existing]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.endsWith('/api/ext/v3/webhooks/event-types')) {
      return new Response(
        JSON.stringify(['templateMessageSent', 'sentMessageDELIVERED_v2', 'sentMessageREAD_v2', 'templateMessageFailed']),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/ext/v3/webhooks/wh_123') && opts.method === 'PUT') {
      putCalled += 1;
      const body = JSON.parse(opts.body);
      existing = { id: 'wh_123', ...body };
      return new Response(JSON.stringify(existing), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const updated = await registerWatiWebhook({ baseUrl: 'https://reports.example.org' });
  assert.equal(updated.action, 'updated');
  assert.equal(putCalled, 1);
  assert.equal(existing.status, 'Enabled');
  assert.ok(existing.eventTypes.includes('message'));
  assert.ok(existing.eventTypes.includes('sentMessageREAD_v2'));

  const unchanged = await registerWatiWebhook({ baseUrl: 'https://reports.example.org' });
  assert.equal(unchanged.action, 'unchanged');
  assert.equal(putCalled, 1);
});

test('registerWatiWebhook surfaces 429 rate-limit guidance cleanly', async (t) => {
  const prevEndpoint = config.wati.endpoint;
  const prevToken = config.wati.accessToken;
  config.wati.endpoint = 'https://live-mt-server.wati.io/999999';
  config.wati.accessToken = 'Bearer test-token';

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    config.wati.endpoint = prevEndpoint;
    config.wati.accessToken = prevToken;
  });

  globalThis.fetch = async () => new Response('API usage limit exceeded', { status: 429 });

  await assert.rejects(
    () => registerWatiWebhook({ baseUrl: 'https://reports.example.org', phoneNumber: '919876543210' }),
    (err) => err.status === 429 && err.rateLimited === true && /Connectors → Webhooks/.test(err.message),
  );
});

test('accessControl restricts webhook management routes to monitor write access', () => {
  const reader = { isSuperAdmin: false, permissions: { screens: { monitor: 'read' } } };
  const writer = { isSuperAdmin: false, permissions: { screens: { monitor: 'write' } } };
  assert.notEqual(checkRoute(reader, 'GET', '/api/admin/whatsapp/webhook'), true);
  assert.notEqual(checkRoute(reader, 'POST', '/api/admin/whatsapp/webhook/register'), true);
  assert.notEqual(checkRoute(reader, 'POST', '/api/admin/whatsapp/webhook/test'), true);
  assert.equal(checkRoute(writer, 'GET', '/api/admin/whatsapp/webhook'), true);
  assert.equal(checkRoute(writer, 'POST', '/api/admin/whatsapp/webhook/register'), true);
  assert.equal(checkRoute(writer, 'POST', '/api/admin/whatsapp/webhook/test'), true);
});

test('appGuide and pollState reflect disabled retry and polling defaults', () => {
  const quotaSection = GUIDE.find((g) => g.id === 'wati-quota');
  assert.ok(quotaSection);
  assert.match(quotaSection.text, /automatic retries are off/i);
  assert.match(quotaSection.text, /turned off/i);
  assert.doesNotMatch(quotaSection.text, /waha/i);
  const state = getPollState();
  assert.equal(state.enabled, false);
  assert.ok('lastHitAt' in state.webhook);
  assert.equal(state.waha, undefined);
});

test('Master Settings and config have no WAHA entries', () => {
  assert.equal(SETTINGS.some((s) => /waha/i.test(s.key)), false);
  assert.equal('waha' in config, false);
});

test('sendInvestigationReportWhatsApp uses WATI only and surfaces 429 without WAHA failover', async (t) => {
  const prevEndpoint = config.wati.endpoint;
  const prevToken = config.wati.accessToken;
  config.wati.endpoint = 'https://live-mt-server.wati.io/999999';
  config.wati.accessToken = 'Bearer test-token';
  noteWatiOk();

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    config.wati.endpoint = prevEndpoint;
    config.wati.accessToken = prevToken;
    noteWatiOk();
  });

  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined });
    if (calls.length === 1) {
      return new Response(JSON.stringify({ result: true, validWhatsAppNumber: true, localMessageId: 'loc-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('API usage limit exceeded', { status: 429 });
  };

  const okRes = await sendInvestigationReportWhatsApp({
    toNumber: '9876543210',
    name: 'Test Patient',
    note: 'Attached: Lab Report',
    pdfUrl: 'https://reports.example.org/api/public/doc/tok/Lab-Report.pdf',
  });
  assert.equal(okRes.result, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /live-mt-server\.wati\.io\/999999\/api\/v1\/sendTemplateMessage\?whatsappNumber=919876543210/);
  assert.equal(calls[0].body.template_name, config.wati.templateId);

  await assert.rejects(
    () =>
      sendInvestigationReportWhatsApp({
        toNumber: '9876543210',
        name: 'Test Patient',
        note: 'Attached: Lab Report',
        pdfUrl: 'https://reports.example.org/api/public/doc/tok/Lab-Report.pdf',
      }),
    /429.*automatic retries are off/i,
  );
  assert.equal(calls.length, 2);
  assert.ok(watiPausedUntil());
});
