/**
 * Self-hosted WAHA (Core, WEBJS engine) WhatsApp client — configured as an
 * automatic failsafe whenever WATI hits its API usage limit (429), and usable
 * directly for template-formatted PDFs and text messages per
 * WhatsApp-API-Developer-Guide.pdf.
 */
import path from 'path';
import { config } from '../config.js';
import { setting } from './appSettingsService.js';
import { getPdfStream } from './storageService.js';
import { countWatiCall } from './watiBudget.js';

const RETRY_DELAYS_MS = [2000, 4000];
const SESSION_CACHE_MS = 30_000;

let cachedSessionState = null;
let cachedSessionAt = 0;

// Serialize WAHA sends with a gentle delay between consecutive messages so bulk
// sends never fire in bursts (WhatsApp-API-Developer-Guide.pdf section 10).
let sendChain = Promise.resolve();
let lastSendFinishedAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isWahaConfigured() {
  return Boolean(config.waha.baseUrl && config.waha.apiKey && config.waha.session);
}

export function isWahaFailoverAvailable() {
  return isWahaConfigured() && Boolean(setting('waha.failover'));
}

export function toWahaDigits(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  return digits;
}

export function toWahaChatId(raw) {
  const s = String(raw || '').trim();
  if (s.includes('@')) return s;
  return `${toWahaDigits(s)}@c.us`;
}

function cleanHospitalFooter(addressHtml) {
  const plain = String(addressHtml || '')
    .replace(/<br\s*\/?>/gi, ' · ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain;
}

/**
 * Renders the exact WATI template wording with hospital header & footer in
 * WhatsApp formatting (*bold*, _italic_) for WAHA caption / text sends.
 */
export function renderWahaTemplateCaption({ template = 'mapims_lab_rpt', name = 'Patient', note = '', hospital = config.hospital } = {}) {
  const hospitalName = String(hospital?.nameEn || 'Adhiparasakthi Hospitals').trim();
  const recipient = String(name || 'Patient').trim() || 'Patient';
  const extraLine = String(note || '').trim();
  const footerAddress = cleanHospitalFooter(hospital?.address);

  const header = `*${hospitalName}*`;
  const footer = footerAddress ? `_${footerAddress}_` : '';

  let body;
  if (template === 'mapims_lab_rpt') {
    body = [
      `Dear *${recipient}*,`,
      '',
      'Your laboratory report is ready.',
      '',
      'Please find your report attached.',
      '',
      'If you have any questions, please contact the laboratory.',
      '',
      'Thank you,',
      'Adhiparasakthi Hospital',
    ].join('\n');
  } else if (template === 'investigation_report') {
    body = [
      `Dear *${recipient}*,`,
      '',
      'Your investigation report is ready.',
      '',
      'Please find the report attached.',
      'For any assistance, please contact Adhiparasakthi Hospital.',
      '',
      'Thank you.',
    ].join('\n');
  } else {
    // 'investigation' (and any custom note template)
    body = [
      `Dear *${recipient}*,`,
      '',
      'Your investigation report is ready.',
      '',
      'Please find the report attached.',
      ...(extraLine ? [extraLine] : []),
      'For any assistance, please contact Adhiparasakthi Hospital.',
      '',
      'Thank you.',
    ].join('\n');
  }

  return [header, '', body, ...(footer ? ['', footer] : [])].join('\n');
}

function formatWahaHttpError(status, bodyText) {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.message || parsed?.error || bodyText;
  } catch {
    // keep raw text
  }
  const clean = String(detail || '').trim().slice(0, 300);
  if (status === 401) return `WAHA API key is missing or invalid (401)${clean ? `: ${clean}` : ''}`;
  if (status === 404) return `WAHA session or endpoint not found (404)${clean ? `: ${clean}` : ''}`;
  if (status === 422) return `WAHA session "${config.waha.session}" is not ready (422)${clean ? `: ${clean}` : ''}`;
  if (status === 400) return `WAHA rejected the message request (400)${clean ? `: ${clean}` : ''}`;
  return `WAHA responded ${status}${clean ? `: ${clean}` : ''}`;
}

async function wahaCall(method, apiPath, body, { timeoutMs = 20_000, retryTransient = true } = {}) {
  if (!isWahaConfigured()) {
    throw new Error('WAHA failsafe is not configured — set WAHA_BASE_URL, WAHA_API_KEY and WAHA_SESSION in .env');
  }
  const url = `${config.waha.baseUrl}${apiPath}`;
  const retryCount = retryTransient ? RETRY_DELAYS_MS.length : 0;

  for (let attempt = 0; attempt <= retryCount; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'X-Api-Key': config.waha.apiKey,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.ok) return text ? JSON.parse(text) : null;

      // Never retry 4xx errors — only transient 500/502/503 per Guide section 10.
      const transient = res.status === 500 || res.status === 502 || res.status === 503;
      if (transient && attempt < retryCount) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      const err = new Error(formatWahaHttpError(res.status, text));
      err.status = res.status;
      throw err;
    } catch (error) {
      const isHttp4xx = error?.status >= 400 && error?.status < 500;
      if (!isHttp4xx && attempt < retryCount) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw error;
    }
  }
  throw new Error('WAHA call failed');
}

/**
 * Gap between two WAHA messages. One a minute is the safe rate for a normal
 * WhatsApp number, even when many patients are due at the same time — it never
 * fires in bursts. WAHA_SEND_DELAY_MS overrides it (the tests set it to 0).
 */
function sendIntervalMs() {
  if (config.waha.sendDelayMs !== null) return config.waha.sendDelayMs;
  const seconds = Number(setting('waha.sendIntervalSeconds'));
  return Math.max(60, Number.isFinite(seconds) ? seconds : 60) * 1000;
}

function enqueuePacedSend(fn) {
  const run = async () => {
    const baseDelay = sendIntervalMs();
    if (baseDelay > 0 && lastSendFinishedAt > 0) {
      // Up to 10 s of random slack on the one-a-minute rate, so the gap never
      // looks machine-regular to WhatsApp.
      const maxJitter = baseDelay >= 30_000 ? 10_000 : Math.min(1500, Math.max(250, baseDelay));
      const jitter = Math.floor(Math.random() * maxJitter);
      const targetWait = baseDelay + jitter;
      const elapsed = Date.now() - lastSendFinishedAt;
      if (elapsed < targetWait) await sleep(targetWait - elapsed);
    }
    try {
      return await fn();
    } finally {
      lastSendFinishedAt = Date.now();
    }
  };
  const next = sendChain.then(run, run);
  sendChain = next.catch(() => {});
  return next;
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function isLocalOrPrivateUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '::1', '0.0.0.0', 'minio', 'server'].includes(host) || host.endsWith('.local');
  } catch {
    return true;
  }
}

function safePdfFilename(fileName, pdfUrl) {
  let name = String(fileName || '').trim();
  if (!name && pdfUrl) {
    try {
      name = path.basename(new URL(pdfUrl).pathname);
    } catch {
      name = '';
    }
  }
  name = name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!name) name = 'Lab-Report.pdf';
  if (!/\.pdf$/i.test(name)) name = `${name}.pdf`;
  return name;
}

/**
 * Resolves the WAHA `file` attachment object ({ mimetype, filename, data | url }).
 * Prefers reading the PDF bytes from MinIO (or provided Buffer) and sending raw
 * Base64 per Guide section 4.2 so it works even behind private networks/logins.
 */
export async function resolveWahaPdfFile({ pdfBuffer, objectKey, pdfUrl, fileName } = {}) {
  const filename = safePdfFilename(fileName, pdfUrl);

  if (pdfBuffer && Buffer.isBuffer(pdfBuffer)) {
    return { mimetype: 'application/pdf', filename, data: pdfBuffer.toString('base64') };
  }

  if (objectKey) {
    const pdf = await getPdfStream(objectKey).catch(() => null);
    if (pdf?.stream) {
      const buf = await streamToBuffer(pdf.stream);
      if (buf.length > 0) {
        return { mimetype: 'application/pdf', filename, data: buf.toString('base64') };
      }
    }
  }

  if (pdfUrl) {
    if (isLocalOrPrivateUrl(pdfUrl) || config.waha.preferPdfBase64) {
      try {
        const res = await fetch(pdfUrl, { signal: AbortSignal.timeout(25_000) });
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 0) {
            return { mimetype: 'application/pdf', filename, data: buf.toString('base64') };
          }
        }
      } catch {
        // If pdfUrl is public, fall back to letting WAHA fetch it directly.
      }
      if (isLocalOrPrivateUrl(pdfUrl)) {
        throw new Error('Could not read local PDF bytes for WAHA upload');
      }
    }
    return { mimetype: 'application/pdf', filename, url: pdfUrl };
  }

  return null;
}

export async function checkWahaNumberExists(rawPhone) {
  const digits = toWahaDigits(rawPhone);
  const res = await wahaCall(
    'GET',
    `/api/contacts/check-exists?phone=${encodeURIComponent(digits)}&session=${encodeURIComponent(config.waha.session)}`,
    undefined,
    { timeoutMs: 15_000, retryTransient: false },
  );
  return {
    digits,
    numberExists: Boolean(res?.numberExists),
    chatId: res?.chatId || `${digits}@c.us`,
  };
}

export function extractWahaMessageId(response) {
  if (!response || typeof response !== 'object') return null;
  if (typeof response.id === 'string' && response.id) return response.id;
  if (typeof response.id?._serialized === 'string' && response.id._serialized) return response.id._serialized;
  if (typeof response._data?.id?._serialized === 'string' && response._data.id._serialized) return response._data.id._serialized;
  if (typeof response.key?.id === 'string' && response.key.id) return response.key.id;
  return null;
}

/**
 * Sends a PDF report (or text if no PDF source exists) via WAHA using the same
 * header/body/footer template wording as WATI.
 */
export async function sendWahaDocument({
  toNumber,
  name,
  note,
  template,
  pdfUrl,
  pdfBuffer,
  objectKey,
  fileName,
} = {}) {
  const digits = toWahaDigits(toNumber);
  if (!digits) throw new Error('toNumber is required');

  const caption = renderWahaTemplateCaption({ template, name, note, hospital: config.hospital });
  const file = await resolveWahaPdfFile({ pdfBuffer, objectKey, pdfUrl, fileName });

  return enqueuePacedSend(async () => {
    try {
      let chatId = toWahaChatId(digits);
      if (setting('waha.checkExists')) {
        try {
          const check = await checkWahaNumberExists(digits);
          if (!check.numberExists) {
            throw Object.assign(new Error(`+${digits} is not a WhatsApp number`), { notOnWhatsApp: true, status: 400 });
          }
          chatId = check.chatId || chatId;
        } catch (err) {
          if (err.notOnWhatsApp || err.status === 401 || err.status === 422) throw err;
          // Transient check-exists errors shouldn't block delivery — fall back to <digits>@c.us.
        }
      }

      const data = file
        ? await wahaCall(
            'POST',
            '/api/sendFile',
            {
              session: config.waha.session,
              chatId,
              file,
              caption,
            },
            { timeoutMs: 60_000, retryTransient: true },
          )
        : await wahaCall(
            'POST',
            '/api/sendText',
            {
              session: config.waha.session,
              chatId,
              text: caption,
            },
            { timeoutMs: 20_000, retryTransient: true },
          );

      countWatiCall('wahaSend').catch(() => {});
      const messageId = extractWahaMessageId(data);
      return {
        provider: 'waha',
        result: true,
        validWhatsAppNumber: true,
        wahaSession: config.waha.session,
        wahaChatId: chatId,
        wahaMessageId: messageId,
        id: messageId,
        raw: data,
      };
    } catch (error) {
      countWatiCall('wahaFailed').catch(() => {});
      throw error;
    }
  });
}

export async function sendWahaText({ toNumber, text }) {
  const digits = toWahaDigits(toNumber);
  if (!digits) throw new Error('toNumber is required');
  return enqueuePacedSend(async () => {
    const data = await wahaCall(
      'POST',
      '/api/sendText',
      {
        session: config.waha.session,
        chatId: toWahaChatId(digits),
        text: String(text || ''),
      },
      { timeoutMs: 20_000, retryTransient: true },
    );
    countWatiCall('wahaSend').catch(() => {});
    return { provider: 'waha', wahaMessageId: extractWahaMessageId(data), raw: data };
  });
}

export function setWahaSessionState(status, extra = {}) {
  cachedSessionState = {
    configured: isWahaConfigured(),
    failoverEnabled: Boolean(setting('waha.failover')),
    baseUrl: config.waha.baseUrl,
    session: config.waha.session,
    status: status || null,
    checkedAt: new Date().toISOString(),
    ...extra,
  };
  cachedSessionAt = Date.now();
  return cachedSessionState;
}

export async function getWahaSessionStatus({ force = false } = {}) {
  if (!isWahaConfigured()) {
    return {
      configured: false,
      failoverEnabled: Boolean(setting('waha.failover')),
      baseUrl: config.waha.baseUrl,
      session: config.waha.session,
      status: 'UNCONFIGURED',
      me: null,
      error: 'Set WAHA_API_KEY in .env to enable WAHA failsafe',
    };
  }
  if (!force && cachedSessionState && Date.now() - cachedSessionAt < SESSION_CACHE_MS) {
    return cachedSessionState;
  }
  try {
    const data = await wahaCall('GET', `/api/sessions/${encodeURIComponent(config.waha.session)}`, undefined, {
      timeoutMs: 8_000,
      retryTransient: false,
    });
    return setWahaSessionState(data?.status || 'UNKNOWN', { me: data?.me || null, error: null });
  } catch (error) {
    return setWahaSessionState('UNREACHABLE', { error: error.message });
  }
}

/**
 * Registers or updates the WAHA session webhook (Guide section 7.1), merging
 * with the session's existing config so unrelated settings aren't lost.
 */
export async function registerWahaWebhook({ webhookUrl, events = ['message', 'message.ack', 'session.status'], secret = config.waha.webhookSecret } = {}) {
  if (!webhookUrl) throw new Error('webhookUrl is required');
  const current = await wahaCall('GET', `/api/sessions/${encodeURIComponent(config.waha.session)}`, undefined, {
    timeoutMs: 15_000,
    retryTransient: false,
  });
  const existingConfig = current?.config && typeof current.config === 'object' ? current.config : {};
  const existingHooks = Array.isArray(existingConfig.webhooks) ? existingConfig.webhooks : [];
  const otherHooks = existingHooks.filter((h) => !String(h?.url || '').includes('/api/public/waha-webhook/'));
  const entry = {
    url: webhookUrl,
    events,
    ...(secret ? { customHeaders: [{ name: 'X-Webhook-Secret', value: secret }] } : {}),
  };
  const payload = {
    config: {
      ...existingConfig,
      webhooks: [...otherHooks, entry],
    },
  };
  return wahaCall('PUT', `/api/sessions/${encodeURIComponent(config.waha.session)}`, payload, {
    timeoutMs: 20_000,
    retryTransient: false,
  });
}
