/**
 * WATI webhook management via WATI's REST API (on-demand only — never polled
 * in the background, because every WATI API call counts toward the monthly quota).
 *
 * - List webhooks:   GET  <origin>/api/ext/v3/webhooks
 * - Event types:     GET  <origin>/api/ext/v3/webhooks/event-types
 * - Create webhook:  POST <endpoint>/api/v2/webhookEndpoints
 * - Update webhook:  PUT  <origin>/api/ext/v3/webhooks/:id
 */
import { config } from '../config.js';
import { PUBLIC_BASE_URL, webhookKey } from './publicLinkService.js';
import { countWatiCall, noteWatiOk, noteWatiRateLimited } from './watiBudget.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

export const STATUS_WEBHOOK_EVENTS = [
  'templateMessageSent',
  'templateMessageSent_v2',
  'sentMessageDELIVERED',
  'sentMessageDELIVERED_v2',
  'sentMessageREAD',
  'sentMessageREAD_v2',
  'sentMessageREPLIED',
  'sentMessageREPLIED_v2',
  'templateMessageFailed',
  'templateMessageFailed_v2',
  'sentMessageFAILED',
];

const FALLBACK_EVENTS = [
  'templateMessageSent',
  'sentMessageDELIVERED',
  'sentMessageREAD',
  'sentMessageREPLIED',
  'templateMessageFailed',
];

function ensureConfigured() {
  if (!config.wati.endpoint || !config.wati.accessToken) {
    throw Object.assign(new Error('WATI is not configured — set API_ENDPOINT and WATI_ACCESS_TOKEN in server/.env'), { status: 400 });
  }
}

/**
 * Resolves the base URL for WATI v3 endpoints (`/api/ext/v3/...`).
 * Direct WATI hosts strip the numeric tenant path (e.g. `https://live-mt-server.wati.io/123`
 * -> `https://live-mt-server.wati.io`), whereas gateway routes (e.g. APIMAN
 * `https://apiman.mapims.edu.in/wati/ip-report`) keep their app path prefix.
 */
export function v3BaseUrl(endpoint = config.wati.endpoint) {
  const clean = String(endpoint || '').trim().replace(/\/+$/, '');
  const u = new URL(clean);
  if (/\.wati\.io$/i.test(u.hostname) && /^\/\d+$/.test(u.pathname)) return u.origin;
  return clean;
}

function watiHeaders(hasBody = false) {
  return {
    Authorization: config.wati.accessToken,
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

async function callWati(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: watiHeaders(body !== undefined),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 429) {
    countWatiCall('other', { rateLimited: true }).catch(() => {});
    noteWatiRateLimited();
    throw Object.assign(
      new Error('WATI API usage limit exceeded (429) — add the webhook manually in WATI dashboard under Connectors → Webhooks (dashboard setup uses zero API quota)'),
      { status: 429, rateLimited: true },
    );
  }
  countWatiCall('other').catch(() => {});
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const detail = data?.message || data?.info || data?.error || text || `WATI responded ${res.status}`;
    throw Object.assign(new Error(String(detail).slice(0, 300)), { status: res.status >= 400 && res.status < 500 ? 400 : 502 });
  }
  noteWatiOk();
  return data;
}

function extractItems(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.webhooks)) return data.webhooks;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.result)) return data.result;
  return [];
}

/** Builds the public WATI webhook callback URL for a given base URL (defaults to PUBLIC_BASE_URL). */
export function buildWebhookUrl(baseUrl = PUBLIC_BASE_URL) {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!clean) {
    throw Object.assign(
      new Error('Public base URL is required (e.g. https://reports.example.org) — WATI needs a reachable URL to deliver webhook events'),
      { status: 400 },
    );
  }
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw Object.assign(new Error('Enter a valid URL starting with https:// or http://'), { status: 400 });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw Object.assign(new Error('Webhook URL must use https:// or http://'), { status: 400 });
  }
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/i.test(parsed.hostname)) {
    throw Object.assign(new Error('WATI cannot reach localhost — enter your public HTTPS domain or tunnel URL'), { status: 400 });
  }
  return `${clean}/api/public/wati-webhook/${webhookKey()}`;
}

export async function listWatiWebhooks() {
  ensureConfigured();
  const data = await callWati(`${v3BaseUrl()}/api/ext/v3/webhooks`);
  return extractItems(data);
}

export async function getSupportedWebhookEventTypes() {
  ensureConfigured();
  try {
    const data = await callWati(`${v3BaseUrl()}/api/ext/v3/webhooks/event-types`);
    const list = extractItems(data).length ? extractItems(data) : Array.isArray(data?.eventTypes) ? data.eventTypes : [];
    const names = list.map((x) => (typeof x === 'string' ? x : x?.name || x?.eventType)).filter(Boolean);
    return names.length ? names : null;
  } catch (error) {
    if (error.rateLimited) throw error;
    return null;
  }
}

function desiredEventTypes(supported) {
  if (!supported?.length) return FALLBACK_EVENTS;
  const set = new Set(supported);
  const picked = STATUS_WEBHOOK_EVENTS.filter((ev) => set.has(ev));
  return picked.length ? picked : FALLBACK_EVENTS;
}

function isEnabledWebhook(w) {
  const s = String(w?.status ?? '').toLowerCase();
  return s === 'enabled' || s === 'active' || w?.status === 1;
}

/**
 * Ensures WATI has an Enabled webhook pointing at our status callback URL
 * with message status events ticked. Creates or updates as needed.
 */
export async function registerWatiWebhook({ baseUrl, phoneNumber } = {}) {
  ensureConfigured();
  const webhookUrl = buildWebhookUrl(baseUrl || PUBLIC_BASE_URL);
  const existingList = await listWatiWebhooks();
  const pathSuffix = `/api/public/wati-webhook/${webhookKey()}`;
  const existing = existingList.find((w) => w?.url === webhookUrl || String(w?.url || '').includes('/api/public/wati-webhook/'));
  const supported = await getSupportedWebhookEventTypes();
  const desired = desiredEventTypes(supported);

  if (existing) {
    const currentEvents = Array.isArray(existing.eventTypes) ? existing.eventTypes : [];
    const missing = desired.filter((ev) => !currentEvents.includes(ev));
    if (isEnabledWebhook(existing) && existing.url === webhookUrl && missing.length === 0) {
      return { ok: true, action: 'unchanged', webhookUrl, webhook: existing };
    }
    const eventTypes = [...new Set([...currentEvents, ...desired])];
    const updated = await callWati(`${v3BaseUrl()}/api/ext/v3/webhooks/${encodeURIComponent(existing.id)}`, {
      method: 'PUT',
      body: { url: webhookUrl, status: 'Enabled', eventTypes },
    });
    return { ok: true, action: 'updated', webhookUrl, webhook: updated, pathMatched: existing.url !== webhookUrl ? pathSuffix : undefined };
  }

  const rawPhone =
    String(phoneNumber || process.env.WATI_CHANNEL_PHONE || '').replace(/\D/g, '') ||
    String(existingList.find((w) => w?.channelPhoneNumber || w?.phoneNumber)?.channelPhoneNumber || existingList.find((w) => w?.phoneNumber)?.phoneNumber || '').replace(/\D/g, '');
  if (!rawPhone) {
    throw Object.assign(
      new Error('Enter your WATI WhatsApp Business channel phone number (e.g. 919876543210) to create the webhook'),
      { status: 400 },
    );
  }

  const created = await callWati(`${config.wati.endpoint}/api/v2/webhookEndpoints`, {
    method: 'POST',
    body: [
      {
        phoneNumber: rawPhone,
        url: webhookUrl,
        status: 1,
        eventTypes: desired,
      },
    ],
  });
  return { ok: true, action: 'created', webhookUrl, webhook: created };
}
