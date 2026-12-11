/**
 * Self-hosted WAHA WhatsApp client (WAHA 2026.10.1 Core, WEBJS engine).
 *
 * Used as an automatic failsaver when WATI hits its API usage limit (429), or
 * directly when `whatsapp.wahaMode` is set to `waha_only` in Master Settings.
 *
 * Auth:   X-Api-Key header (never Authorization: Bearer)
 * Send:   POST /api/sendFile (PDF header attachment + same WATI template body/footer as caption)
 * Check:  GET  /api/contacts/check-exists
 * Hook:   PUT  /api/sessions/{session}  (message, message.ack, session.status)
 */
import crypto from 'crypto';
import { config } from '../config.js';
import { setting } from './appSettingsService.js';
import { readDocToken, webhookKey } from './publicLinkService.js';
import { getPdfStream } from './storageService.js';
import { countWahaSend } from './watiBudget.js';

const RETRY_DELAYS_MS = [2000, 4000];
const DEFAULT_FOOTER = 'Lab report';

export function isWahaConfigured() {
  return Boolean(config.waha.baseUrl && config.waha.apiKey && config.waha.session);
}

export function wahaWebhookSecret() {
  return config.waha.webhookSecret || webhookKey();
}

export function isWahaWebhookSecret(headerValue) {
  if (!headerValue) return false;
  const expected = Buffer.from(String(wahaWebhookSecret()));
  const given = Buffer.from(String(headerValue));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

export function wahaChatId(phoneOrChatId) {
  const s = String(phoneOrChatId || '').trim();
  if (!s) return '';
  if (s.includes('@')) return s;
  const digits = s.replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}@c.us`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}@c.us`;
  return `${digits}@c.us`;
}

/**
 * Mirrors WATI's approved templates (`investigation`, `investigation_report`,
 * `mapims_lab_rpt`) as a WhatsApp caption under the attached PDF header:
 *  - Header: optional title / the PDF attachment itself
 *  - Body:   exact WATI template wording with {{1}} and {{2}} filled
 *  - Footer: exact WATI template footer (`Lab report`)
 */
export function buildWahaTemplateCaption({ template = 'investigation', name = 'Patient', note = '', header = '', footer = DEFAULT_FOOTER } = {}) {
  const recipient = String(name || 'Patient').trim() || 'Patient';
  const noteLine = String(note || '').trim();
  const tpl = String(template || config.wati.templateId || 'investigation');

  let body;
  if (tpl === 'mapims_lab_rpt') {
    body = [
      `Dear ${recipient},`,
      '',
      'Your laboratory report is ready.',
      '',
      'Please find the report attached.',
      ...(noteLine ? [noteLine] : []),
      'For any assistance, please contact Adhiparasakthi Hospital.',
      '',
      'Thank you.',
    ].join('\n');
  } else if (tpl === 'investigation_report') {
    body = [
      `Dear ${recipient},`,
      '',
      'Your investigation report is ready.',
      '',
      'Please find the report attached.',
      ...(noteLine ? [noteLine] : []),
      'For any assistance, please contact Adhiparasakthi Hospital.',
      '',
      'Thank you.',
    ].join('\n');
  } else {
    // Default WATI template: "investigation"
    body = [
      `Dear ${recipient},`,
      '',
      'Your investigation report is ready.',
      '',
      'Please find the report attached.',
      ...(noteLine ? [noteLine] : []),
      'For any assistance, please contact Adhiparasakthi Hospital.',
      '',
      'Thank you.',
    ].join('\n');
  }

  const parts = [];
  if (String(header || '').trim()) parts.push(`*${String(header).trim()}*`);
  parts.push(body);
  if (String(footer || '').trim()) parts.push(`_${String(footer).trim()}_`);
  return parts.join('\n\n');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function wahaHeaders(hasBody = false) {
  return {
    'X-Api-Key': config.waha.apiKey,
    Accept: 'application/json',
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

/**
 * Calls WAHA REST API. Per the guide (section 10), retries only transient
 * timeouts / 5xx responses (2s, 4s) and never retries 4xx client errors.
 */
async function requestWaha(path, { method = 'GET', body, timeoutMs = 30_000 } = {}) {
  if (!isWahaConfigured()) {
    throw Object.assign(new Error('WAHA is not configured — set WAHA_API_KEY in server/.env'), { status: 400 });
  }
  const url = `${config.waha.baseUrl}${path}`;
  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: wahaHeaders(body !== undefined),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      if (res.ok) return data;

      const msg = data?.message || data?.error || text || `WAHA responded ${res.status}`;
      const err = Object.assign(
        new Error(
          res.status === 401
            ? 'WAHA API key rejected (401) — check WAHA_API_KEY'
            : res.status === 422
              ? `WAHA session "${config.waha.session}" is not ready (${msg})`
              : `WAHA ${res.status}: ${String(msg).slice(0, 300)}`,
        ),
        { status: res.status, transient: res.status >= 500 },
      );
      if (!err.transient || attempt >= RETRY_DELAYS_MS.length) throw err;
      lastError = err;
    } catch (error) {
      const transient = error.transient ?? (error.name === 'TimeoutError' || error.name === 'AbortError' || !error.status);
      if (!transient || attempt >= RETRY_DELAYS_MS.length) throw error;
      lastError = error;
    }
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
  throw lastError;
}

// Serialized pacing queue (guide section 10: pace sends one at a time with a short pause).
let sendQueue = Promise.resolve();
let lastSendAt = 0;

function enqueueWahaSend(fn) {
  const task = sendQueue.then(async () => {
    const baseMs = Math.max(0, Number(setting('whatsapp.wahaPaceMs') ?? 2000));
    if (baseMs > 0 && lastSendAt > 0) {
      const jitter = Math.floor(Math.random() * Math.min(1000, Math.max(250, Math.floor(baseMs / 2))));
      const waitMs = Math.max(0, lastSendAt + baseMs + jitter - Date.now());
      if (waitMs > 0) await sleep(waitMs);
    }
    try {
      return await fn();
    } finally {
      lastSendAt = Date.now();
    }
  });
  sendQueue = task.catch(() => {});
  return task;
}

async function streamToBase64(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('base64');
}

function inferFilename(fileName, pdfUrl) {
  if (fileName && String(fileName).trim()) {
    const clean = String(fileName).trim();
    return clean.toLowerCase().endsWith('.pdf') ? clean : `${clean}.pdf`;
  }
  if (pdfUrl) {
    try {
      const seg = decodeURIComponent(new URL(pdfUrl).pathname.split('/').pop() || '');
      if (seg && seg.toLowerCase().endsWith('.pdf')) return seg;
    } catch {
      // ignore invalid URL
    }
  }
  return 'Report.pdf';
}

function extractTokenKeyFromUrl(pdfUrl) {
  if (!pdfUrl) return null;
  try {
    const m = /\/api\/public\/doc\/([^/]+)\//i.exec(new URL(pdfUrl).pathname);
    return m ? readDocToken(m[1]) : null;
  } catch {
    return null;
  }
}

function isPrivateOrLocalUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|minio|server)$/i.test(u.hostname);
  } catch {
    return true;
  }
}

/**
 * Resolves the PDF attachment for WAHA `POST /api/sendFile`:
 * prefers Base64 `data` directly from buffer/MinIO (so WAHA works even when
 * MinIO or PUBLIC_BASE_URL is local/HTTP), falling back to `url` if remote.
 */
export async function resolveWahaPdfFile({ pdfBuffer, objectKey, pdfUrl, fileName } = {}) {
  const filename = inferFilename(fileName, pdfUrl);
  if (Buffer.isBuffer(pdfBuffer) && pdfBuffer.length) {
    return { mimetype: 'application/pdf', filename, data: pdfBuffer.toString('base64') };
  }
  const key = objectKey || extractTokenKeyFromUrl(pdfUrl);
  if (key) {
    try {
      const pdf = await getPdfStream(key);
      if (pdf?.stream) {
        return { mimetype: 'application/pdf', filename, data: await streamToBase64(pdf.stream) };
      }
    } catch {
      // fall through to URL fetch / URL attachment
    }
  }
  if (pdfUrl) {
    if (isPrivateOrLocalUrl(pdfUrl)) {
      const res = await fetch(pdfUrl, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`Could not fetch PDF for WAHA (${res.status})`);
      const buf = Buffer.from(await res.arrayBuffer());
      return { mimetype: 'application/pdf', filename, data: buf.toString('base64') };
    }
    // Try fetching locally to send reliable Base64, else let WAHA download from URL.
    try {
      const res = await fetch(pdfUrl, { signal: AbortSignal.timeout(15_000) });
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length) return { mimetype: 'application/pdf', filename, data: buf.toString('base64') };
      }
    } catch {
      // fall back to URL below
    }
    return { mimetype: 'application/pdf', filename, url: pdfUrl };
  }
  throw new Error('No PDF buffer, objectKey, or pdfUrl available for WAHA');
}

export async function checkWahaNumberExists(digits) {
  const clean = String(digits || '').replace(/\D/g, '');
  const data = await requestWaha(
    `/api/contacts/check-exists?phone=${encodeURIComponent(clean)}&session=${encodeURIComponent(config.waha.session)}`,
    { timeoutMs: 15_000 },
  );
  return {
    exists: Boolean(data?.numberExists),
    chatId: data?.chatId || `${clean}@c.us`,
  };
}

export function extractWahaMessageId(data) {
  if (!data) return null;
  if (typeof data.id === 'string' && data.id) return data.id;
  if (typeof data.id?._serialized === 'string' && data.id._serialized) return data.id._serialized;
  if (typeof data.key?.id === 'string' && data.key.id) return data.key.id;
  return null;
}

/**
 * Sends a PDF report (or text fallback) via self-hosted WAHA using the same
 * template content, header (PDF file), and footer (`Lab report`) as WATI.
 */
export async function sendInvestigationReportWaha({
  toNumber,
  digits,
  name,
  note,
  pdfUrl,
  pdfBuffer,
  objectKey,
  fileName,
  template,
  footer = DEFAULT_FOOTER,
} = {}) {
  const cleanDigits = String(digits || toNumber || '').replace(/\D/g, '');
  if (!cleanDigits) throw new Error('toNumber is required');

  return enqueueWahaSend(async () => {
    let targetChatId = wahaChatId(cleanDigits);
    if (setting('whatsapp.wahaCheckExists')) {
      try {
        const check = await checkWahaNumberExists(cleanDigits);
        if (!check.exists) {
          throw Object.assign(new Error(`+${cleanDigits} is not a WhatsApp number`), { status: 400, notOnWhatsApp: true });
        }
        if (check.chatId) targetChatId = check.chatId;
      } catch (error) {
        // Hard errors (not on WhatsApp, bad API key, dead session) abort; transient check hiccups fall through to sendFile.
        if (error.notOnWhatsApp || (error.status && error.status < 500)) throw error;
        console.warn(`[waha] check-exists skipped for +${cleanDigits}: ${error.message}`);
      }
    }

    const caption = buildWahaTemplateCaption({ template, name, note, footer });
    let data;
    if (pdfBuffer || objectKey || pdfUrl) {
      const file = await resolveWahaPdfFile({ pdfBuffer, objectKey, pdfUrl, fileName });
      data = await requestWaha('/api/sendFile', {
        method: 'POST',
        timeoutMs: 60_000,
        body: {
          session: config.waha.session,
          chatId: targetChatId,
          file,
          caption,
        },
      });
    } else {
      data = await requestWaha('/api/sendText', {
        method: 'POST',
        timeoutMs: 30_000,
        body: {
          session: config.waha.session,
          chatId: targetChatId,
          text: caption,
        },
      });
    }

    countWahaSend().catch(() => {});
    const wahaMessageId = extractWahaMessageId(data);
    return {
      result: true,
      provider: 'waha',
      wahaMessageId,
      chatId: targetChatId,
      ack: data?.ack ?? 1,
      ackName: data?.ackName || 'SERVER',
      raw: data,
    };
  });
}

export async function getWahaSessionStatus() {
  if (!isWahaConfigured()) {
    return {
      configured: false,
      baseUrl: config.waha.baseUrl,
      session: config.waha.session,
      status: 'NOT_CONFIGURED',
    };
  }
  const data = await requestWaha(`/api/sessions/${encodeURIComponent(config.waha.session)}`, { timeoutMs: 15_000 });
  return {
    configured: true,
    baseUrl: config.waha.baseUrl,
    session: data?.name || config.waha.session,
    status: data?.status || 'UNKNOWN',
    me: data?.me || null,
    webhooks: data?.config?.webhooks || [],
  };
}

/**
 * Registers or updates the WAHA session webhook (PUT /api/sessions/{session}).
 * Note: WAHA replaces the whole session config and restarts the session, so
 * call this only during setup / manual admin button click.
 */
export async function registerWahaWebhook({ baseUrl } = {}) {
  if (!isWahaConfigured()) {
    throw Object.assign(new Error('WAHA is not configured — set WAHA_API_KEY in server/.env'), { status: 400 });
  }
  const cleanBase = String(baseUrl || process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!cleanBase) {
    throw Object.assign(
      new Error('Public base URL is required so WAHA can post delivery webhooks back to this server'),
      { status: 400 },
    );
  }
  let parsed;
  try {
    parsed = new URL(cleanBase);
  } catch {
    throw Object.assign(new Error('Enter a valid URL starting with https:// or http://'), { status: 400 });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw Object.assign(new Error('Webhook URL must use https:// or http://'), { status: 400 });
  }

  const webhookUrl = `${cleanBase}/api/public/waha-webhook/${webhookKey()}`;
  const current = await requestWaha(`/api/sessions/${encodeURIComponent(config.waha.session)}`, { timeoutMs: 15_000 }).catch(() => ({}));
  const existingConfig = current?.config && typeof current.config === 'object' ? current.config : {};
  const otherHooks = Array.isArray(existingConfig.webhooks)
    ? existingConfig.webhooks.filter((w) => !String(w?.url || '').includes('/api/public/waha-webhook/'))
    : [];

  const updated = await requestWaha(`/api/sessions/${encodeURIComponent(config.waha.session)}`, {
    method: 'PUT',
    timeoutMs: 30_000,
    body: {
      config: {
        ...existingConfig,
        webhooks: [
          ...otherHooks,
          {
            url: webhookUrl,
            events: ['message', 'message.ack', 'session.status'],
            customHeaders: [{ name: 'X-Webhook-Secret', value: wahaWebhookSecret() }],
          },
        ],
      },
    },
  });

  return {
    ok: true,
    webhookUrl,
    session: config.waha.session,
    status: updated?.status || 'STARTING',
    webhooks: updated?.config?.webhooks || [],
  };
}

/** Fetches the latest messages in a WAHA chat to refresh a single message's ack on demand. */
export async function fetchWahaMessageAck(chatId, wahaMessageId) {
  if (!isWahaConfigured() || !chatId || !wahaMessageId) return null;
  const items = await requestWaha(
    `/api/${encodeURIComponent(config.waha.session)}/chats/${encodeURIComponent(chatId)}/messages?limit=20`,
    { timeoutMs: 15_000 },
  );
  if (!Array.isArray(items)) return null;
  return items.find((m) => extractWahaMessageId(m) === wahaMessageId) || null;
}
