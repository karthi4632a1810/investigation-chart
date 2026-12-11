/**
 * Links that work without a login — for WhatsApp/WATI, which can't sign in.
 *
 *  - PDF links: /api/public/doc/<signed token>/<file name>.pdf, streamed from
 *    MinIO by this server. Used as the WhatsApp document header when
 *    PUBLIC_BASE_URL is set (e.g. https://reports.example.org). An https link
 *    that stays valid for weeks is what lets WATI's inbox show the PDF — the old
 *    MinIO link was plain http (blocked inside WATI's https page) and expired
 *    after an hour, so the inbox showed "This plugin is not supported".
 *  - The WATI webhook key, part of /api/public/wati-webhook/<key>.
 *
 * Tokens are HMAC-signed (object key + expiry), so a link can't be edited to
 * open another patient's report.
 */
import crypto from 'crypto';
import { config } from '../config.js';
import { getPdfPresignedUrl } from './storageService.js';
import { setting } from './appSettingsService.js';

// "hex:<64 hex digits>" = the key's raw bytes — how scripts/reset-superadmin-password.sh
// keeps the key that used to come from APP_PASSWORD, so links already sent keep working.
const envKey = (v) => (/^hex:[0-9a-f]{64}$/i.test(String(v || '')) ? Buffer.from(String(v).slice(4), 'hex') : v);
const signingKey =
  envKey(process.env.PUBLIC_LINK_SECRET) ||
  crypto.createHash('sha256').update(`investigation-public-link:${config.auth.username}:${config.auth.password}`).digest();

export const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
// How long a WhatsApp PDF link keeps working (WhatsApp itself fetches it once, at
// send time; this is for opening it later from WATI's inbox). MinIO links max out at 7 days.
// Master Settings → WhatsApp sending (default: WHATSAPP_LINK_DAYS, 2 days).
const linkDays = () => setting('whatsapp.linkDays');
const linkSeconds = () => linkDays() * 86400;

function sign(payload) {
  return crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function makeDocToken(objectKey, ttlSeconds = linkSeconds()) {
  const payload = Buffer.from(JSON.stringify({ k: objectKey, e: Math.floor(Date.now() / 1000) + ttlSeconds })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/** The object key a token grants, or null if it's forged or expired. */
export function readDocToken(token) {
  const [payload, signature] = String(token || '').split('.');
  if (!payload || !signature || !safeEqual(sign(payload), signature)) return null;
  try {
    const { k, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof k === 'string' && e > Date.now() / 1000 ? k : null;
  } catch {
    return null;
  }
}

/** File name the patient sees in WhatsApp, e.g. "Lab-Report-6214201.pdf". */
export function whatsappFileName(label, id) {
  const clean = (s) => String(s || '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${[clean(label), clean(id)].filter(Boolean).join('-') || 'Report'}.pdf`;
}

/** True when MinIO's public endpoint is not a loopback/unspecified local host. */
export function hasPublicMinioEndpoint() {
  const host = String(process.env.MINIO_PUBLIC_ENDPOINT || process.env.MINIO_ENDPOINT || 'localhost').trim().toLowerCase();
  return !['', 'localhost', '127.0.0.1', '::1', '0.0.0.0'].includes(host);
}

/** The document link handed to WATI for one WhatsApp message. */
export async function whatsappPdfUrl(objectKey, fileName) {
  // Without PUBLIC_BASE_URL: the MinIO link, as before (plain http until HTTPS is set up).
  if (!PUBLIC_BASE_URL) return getPdfPresignedUrl(objectKey, linkSeconds());
  return `${PUBLIC_BASE_URL}/api/public/doc/${makeDocToken(objectKey)}/${encodeURIComponent(fileName || 'Report.pdf')}`;
}

export function whatsappLinkInfo() {
  return PUBLIC_BASE_URL
    ? { mode: 'app', baseUrl: PUBLIC_BASE_URL, https: PUBLIC_BASE_URL.startsWith('https://'), days: linkDays() }
    : { mode: 'minio', baseUrl: null, https: false, days: linkDays() };
}

/** Secret part of the WATI webhook URL (set WATI_WEBHOOK_KEY to choose it). */
export function webhookKey() {
  const configured = String(process.env.WATI_WEBHOOK_KEY || '').trim();
  return configured || sign('wati-webhook').slice(0, 32);
}

export function isWebhookKey(key) {
  const candidate = String(key || '').trim();
  return Boolean(candidate) && safeEqual(candidate, webhookKey());
}
