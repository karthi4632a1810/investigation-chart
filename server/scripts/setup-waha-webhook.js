#!/usr/bin/env node
/**
 * One-time helper to register our WAHA session webhook (message, message.ack,
 * session.status) per WhatsApp-API-Developer-Guide.pdf section 7.1.
 *
 * Usage:
 *   node scripts/setup-waha-webhook.js --url https://your-domain/api/public/waha-webhook/<key>
 *
 * Or inside Docker:
 *   docker exec op-lab-backend node scripts/setup-waha-webhook.js
 *   (defaults to PUBLIC_BASE_URL + /api/public/waha-webhook/<webhookKey()>)
 */
import '../src/config.js';
import { config } from '../src/config.js';
import { PUBLIC_BASE_URL, webhookKey } from '../src/services/publicLinkService.js';
import { registerWahaWebhook } from '../src/services/wahaService.js';

const args = process.argv.slice(2);
let url = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url' && args[i + 1]) url = args[++i];
}

if (!url && PUBLIC_BASE_URL) {
  url = `${PUBLIC_BASE_URL}/api/public/waha-webhook/${webhookKey()}`;
}

if (!url) {
  console.error('Usage: node scripts/setup-waha-webhook.js --url <https://your-host/api/public/waha-webhook/<key>>');
  process.exit(1);
}

try {
  const result = await registerWahaWebhook({
    webhookUrl: url,
    events: ['message', 'message.ack', 'session.status'],
    secret: config.waha.webhookSecret,
  });
  console.log('WAHA webhook registered:', JSON.stringify(result, null, 2));
} catch (error) {
  console.error('Failed to register WAHA webhook:', error.message);
  process.exit(1);
}
