/**
 * WATI WhatsApp API — sends the "investigation" template message, which has
 * three parameters: {{1}} recipient name, {{2}} an extra body line, {{3}} the
 * document URL used as the header attachment (confirmed against the live
 * template via GET /api/v1/getMessageTemplates).
 */
import { config } from '../config.js';
import { setting } from './appSettingsService.js';
import { isWahaConfigured, isWahaFailoverAvailable, sendWahaDocument } from './wahaService.js';
import { getWatiSettings } from './watiSettingsService.js';
import { countWatiCall, noteWatiOk, noteWatiRateLimited, watiPausedUntil } from './watiBudget.js';
import { logRetryStart, logSendResult, logSendStart } from './whatsappLogService.js';

// WATI's edge (Cloudflare) rejects requests with no/generic User-Agent with a
// 403 "error code: 1010" bot-block — confirmed while testing this directly.
// Node's fetch doesn't send one by default, so a browser-like one is required.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

/**
 * WATI expects the WhatsApp number as country-code-prefixed digits only, e.g.
 * "919384508490" — no "+", spaces, or leading zero. EMR mobiles and numbers
 * typed into WATI Settings are usually bare 10-digit Indian numbers, which WATI
 * would otherwise reject or route to the wrong country, so those get "91".
 */
export function toWatiNumber(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`;
  return digits;
}

/**
 * Checks a WhatsApp number someone typed. Returns { ok, digits } or
 * { ok: false, error } with a message to show them — e.g. a 9-digit number
 * asks for the full 10-digit mobile.
 */
export function checkWhatsAppNumber(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return { ok: false, error: 'Enter the WhatsApp number' };
  let local = digits;
  if (local.length === 12 && local.startsWith('91')) local = local.slice(2);
  else if (local.length === 11 && local.startsWith('0')) local = local.slice(1);
  if (local.length < 10) {
    return { ok: false, error: `That number has only ${local.length} digit${local.length === 1 ? '' : 's'} — please enter the full 10-digit mobile number` };
  }
  if (local.length === 10) {
    if (!/^[6-9]/.test(local)) return { ok: false, error: 'Indian mobile numbers start with 6, 7, 8 or 9 — please check the number' };
    return { ok: true, digits: `91${local}` };
  }
  if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith('91')) return { ok: true, digits }; // another country
  return { ok: false, error: `That number has ${digits.length} digits — please check it (10-digit mobile, with or without +91)` };
}

/**
 * How every message leaves the portal (Master Settings → WhatsApp sending):
 *  - 'wati_waha': WATI first, WAHA when WATI fails or is at its quota limit.
 *  - 'waha': WAHA only — WATI is never called.
 *  - 'test': every message goes to the test number, never to the patient.
 */
export const DELIVERY_MODES = ['wati_waha', 'waha', 'test'];

export function deliveryMode() {
  const mode = setting('whatsapp.deliveryMode');
  return DELIVERY_MODES.includes(mode) ? mode : 'wati_waha';
}

/**
 * Approved WATI templates with a per-message PDF header, and how each one's
 * parameters are filled (checked against GET /api/v1/getMessageTemplates).
 *  - investigation: {{1}} name, {{2}} extra line, {{3}} PDF — the reports' default
 *  - investigation_report: {{1}} name, {{3}} PDF
 *  - mapims_lab_rpt: {{1}} name, {{attachmentLink}} PDF — "Your laboratory report is ready"
 */
export const DOCUMENT_TEMPLATES = {
  investigation: (name, note, url) => [
    { name: '1', value: name },
    { name: '2', value: note || ' ' },
    { name: '3', value: url },
  ],
  investigation_report: (name, _note, url) => [
    { name: '1', value: name },
    { name: '3', value: url },
  ],
  mapims_lab_rpt: (name, _note, url) => [
    { name: '1', value: name },
    { name: 'attachmentLink', value: url },
  ],
};

/**
 * The template's {{2}} line. Each document goes out as its own message (a
 * WhatsApp template carries at most one document header), so the line names
 * which document this one is, followed by the optional extra text from WATI
 * Settings. Template params can't contain newlines, hence a single line.
 */
export function documentLine(label, extra) {
  const text = String(extra || '').trim();
  return text ? `Attached: ${label} — ${text}` : `Attached: ${label}`;
}

/**
 * @param log optional context for the WhatsApp monitor (whatsappLogService.js):
 *   { trigger, via, triggeredBy, document, documentLabel, reportDate, regNo,
 *     patientName, department, liveMode }. Every send with it is recorded as
 *   pending -> sent / failed, and later delivered / read.
 */
export async function sendInvestigationReportWhatsApp({
  toNumber,
  name,
  note,
  pdfUrl,
  pdfBuffer,
  objectKey,
  fileName,
  log,
  template,
}) {
  const mode = deliveryMode();
  const wahaOnly = mode === 'waha';
  const watiConfigured = Boolean(config.wati.endpoint && config.wati.accessToken);
  const wahaFailover = isWahaFailoverAvailable();
  if (wahaOnly) {
    if (!isWahaConfigured()) {
      throw new Error('Delivery mode is WAHA only, but WAHA is not configured — set WAHA_BASE_URL, WAHA_API_KEY and WAHA_SESSION in .env');
    }
  } else if (!watiConfigured && !wahaFailover) {
    throw new Error('WATI is not configured — set WATI_URL and WATI_TOKEN in .env (or API_ENDPOINT and WATI_ACCESS_TOKEN in server/.env)');
  }
  if (!toNumber) throw new Error('toNumber is required');
  if (!pdfUrl && !objectKey && !pdfBuffer) throw new Error('pdfUrl or PDF file is required');

  // Test mode never reaches a patient — the test number from WATI Settings wins.
  let target = toNumber;
  if (mode === 'test') {
    const watiSettings = await getWatiSettings().catch(() => null);
    target = watiSettings?.fixedNumber || config.wati.testPhone || toNumber;
  }

  const digits = toWatiNumber(target);

  const templateName = template && DOCUMENT_TEMPLATES[template] ? template : config.wati.templateId;
  const builder = DOCUMENT_TEMPLATES[templateName];
  const parameters = builder
    ? builder(name || 'Patient', note, pdfUrl || '')
    : [
        { name: '1', value: name || 'Patient' },
        { name: '2', value: note || ' ' },
        { name: '3', value: pdfUrl || '' },
      ];
  const payload = {
    template_name: templateName,
    broadcast_name: `${templateName}_${digits}_${Date.now()}`,
    parameters,
  };

  // A retry (log.existingId) reuses the failed record; anything else starts a new one.
  const logId = log?.existingId
    ? await logRetryStart(log.existingId, log).catch(() => null)
    : log
      ? await logSendStart({ ...log, toNumber: digits, template: templateName, patientName: log.patientName ?? name }).catch(() => null)
      : null;

  const sendViaWahaFailover = async (failoverReason) => {
    const wahaRes = await sendWahaDocument({
      toNumber: digits,
      name: name || 'Patient',
      note,
      template: templateName,
      pdfUrl,
      pdfBuffer,
      objectKey,
      fileName,
    });
    return { ...wahaRes, failoverReason };
  };

  try {
    // While WATI is refusing calls (429), route straight to WAHA failsafe when
    // configured; otherwise automatic sends wait instead of wasting quota.
    const paused = watiPausedUntil();
    let data;
    if (wahaOnly) {
      data = await sendViaWahaFailover('Delivery mode: WAHA only');
    } else if (!watiConfigured && wahaFailover) {
      data = await sendViaWahaFailover('WATI not configured');
    } else if (paused && wahaFailover) {
      data = await sendViaWahaFailover(`WATI API usage limit reached (paused until ${paused.toISOString()})`);
    } else if (paused && log?.trigger === 'auto') {
      const suffix = setting('retry.enabled') ? ', will retry' : ' — automatic retries are off';
      throw new Error(`WATI API usage limit exceeded (429) — sending paused until ${paused.toISOString()}${suffix}`);
    } else {
      try {
        data = await postTemplate(digits, payload);
      } catch (watiError) {
        const isQuotaError = Boolean(watiError?.rateLimited) || /\b429\b|usage limit/i.test(String(watiError?.message || ''));
        if (isQuotaError && wahaFailover) {
          console.warn(`[whatsapp] WATI hit API limit — failing over to WAHA for +${digits}`);
          data = await sendViaWahaFailover(watiError.message);
        } else {
          throw watiError;
        }
      }
    }
    await logSendResult(logId, { ok: true, response: data }).catch(() => {});
    // logId: the WhatsApp Monitor record, so the caller can follow its ticks.
    return { ...data, logId };
  } catch (error) {
    await logSendResult(logId, { ok: false, error: error.message }).catch(() => {});
    throw error;
  }
}

async function postTemplate(digits, payload) {
  const res = await fetch(`${config.wati.endpoint}/api/v1/sendTemplateMessage?whatsappNumber=${digits}`, {
    method: 'POST',
    headers: {
      Authorization: config.wati.accessToken,
      'Content-Type': 'application/json-patch+json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });

  if (res.status === 429) {
    // WATI's API usage limit (shared by sending and status checks) — temporary.
    countWatiCall('send', { rateLimited: true }).catch(() => {});
    noteWatiRateLimited();
    throw Object.assign(
      new Error(setting('retry.enabled') ? 'WATI API usage limit exceeded (429) — will retry later' : 'WATI API usage limit exceeded (429) — automatic retries are off'),
      { rateLimited: true, status: 429 },
    );
  }
  countWatiCall('send').catch(() => {});
  noteWatiOk();
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.result !== true) {
    throw new Error(data?.info || data?.message || `WATI responded ${res.status}`);
  }
  if (data.validWhatsAppNumber === false) {
    throw new Error(`+${digits} is not a WhatsApp number`);
  }
  return data;
}
