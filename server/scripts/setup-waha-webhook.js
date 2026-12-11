#!/usr/bin/env node
/**
 * Check self-hosted WAHA session status or register its status webhook once:
 *
 *   node scripts/setup-waha-webhook.js --check
 *   node scripts/setup-waha-webhook.js --url https://reports.example.org
 *
 * Reads WAHA_BASE_URL, WAHA_API_KEY, WAHA_SESSION from server/.env.
 */
import '../src/config.js';
import { getWahaSessionStatus, registerWahaWebhook } from '../src/services/wahaService.js';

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
    console.log(JSON.stringify({ ok: true, ...(await getWahaSessionStatus()) }, null, 2));
  } else {
    const baseUrl = args.url || process.env.PUBLIC_BASE_URL;
    if (!baseUrl) {
      console.error('Usage: node scripts/setup-waha-webhook.js --url https://<public-host>');
      console.error('   or: node scripts/setup-waha-webhook.js --check');
      process.exit(1);
    }
    console.log(JSON.stringify(await registerWahaWebhook({ baseUrl }), null, 2));
  }
} catch (error) {
  console.error('Failed:', error.message);
  process.exit(1);
}
