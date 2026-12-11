#!/usr/bin/env node
/**
 * Register or inspect the WATI status webhook from the `server` directory:
 *
 *   node scripts/setup-wati-webhook.js --check
 *   node scripts/setup-wati-webhook.js --url https://reports.example.org [--phone 919876543210]
 *
 * Or inside the running backend container:
 *
 *   docker exec investigation-backend node scripts/setup-wati-webhook.js --url https://reports.example.org
 */
import '../src/config.js';
import { buildWebhookUrl, listWatiWebhooks, registerWatiWebhook } from '../src/services/watiWebhookService.js';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const hasValue = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--');
      args[key] = hasValue ? argv[++i] : true;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

try {
  if (args.check) {
    const hooks = await listWatiWebhooks();
    console.log(JSON.stringify({ ok: true, count: hooks.length, webhooks: hooks }, null, 2));
  } else {
    const baseUrl = args.url || process.env.PUBLIC_BASE_URL;
    if (!baseUrl) {
      console.error('Usage: node scripts/setup-wati-webhook.js --url https://<public-host> [--phone <channel-phone>]');
      console.error('   or: node scripts/setup-wati-webhook.js --check');
      process.exit(1);
    }
    console.log('Target webhook URL:', buildWebhookUrl(baseUrl));
    const result = await registerWatiWebhook({ baseUrl, phoneNumber: args.phone });
    console.log(JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error('Failed:', error.message);
  process.exit(1);
}
