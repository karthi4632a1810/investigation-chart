import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from './src/config.js';
import { listWatiWebhooks, v3BaseUrl } from './src/services/watiWebhookService.js';
import { sendInvestigationReportWhatsApp } from './src/services/watiService.js';
import { geminiHeaders, reviewDischargeSummary } from './src/services/geminiService.js';
import { buildGeminiRequest, callProvider, parseGeminiResponse, toGeminiSchema } from './src/services/assistantService.js';

test('v3BaseUrl keeps APIMAN app prefix and strips direct WATI tenant path', () => {
  assert.equal(v3BaseUrl('https://apiman.mapims.edu.in/wati/ip-report/'), 'https://apiman.mapims.edu.in/wati/ip-report');
  assert.equal(v3BaseUrl('https://live-mt-server.wati.io/10190409'), 'https://live-mt-server.wati.io');
});

test('listWatiWebhooks hits APIMAN v3 path with Bearer auth', async (t) => {
  const prev = { endpoint: config.wati.endpoint, accessToken: config.wati.accessToken };
  config.wati.endpoint = 'https://apiman.mapims.edu.in/wati/ip-report';
  config.wati.accessToken = 'Bearer test-app-password';

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    config.wati.endpoint = prev.endpoint;
    config.wati.accessToken = prev.accessToken;
  });

  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    seen.push({ url, headers: opts.headers });
    return new Response(JSON.stringify([{ id: 'wh_1', url: 'https://example.org/hook', status: 'Enabled' }]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const list = await listWatiWebhooks();
  assert.equal(list.length, 1);
  assert.equal(seen[0].url, 'https://apiman.mapims.edu.in/wati/ip-report/api/ext/v3/webhooks');
  assert.equal(seen[0].headers.Authorization, 'Bearer test-app-password');
});

test('geminiHeaders uses Bearer for APIMAN and x-goog-api-key for Google AI Studio', () => {
  const apiman = geminiHeaders('https://apiman.mapims.edu.in/gemini/ip-report/api/v1beta', 'secret-pass');
  assert.equal(apiman.Authorization, 'Bearer secret-pass');
  assert.equal('x-goog-api-key' in apiman, false);

  const direct = geminiHeaders('https://generativelanguage.googleapis.com/v1beta', 'AIza-test-key');
  assert.equal(direct['x-goog-api-key'], 'AIza-test-key');
  assert.equal('Authorization' in direct, false);
});

test('reviewDischargeSummary calls APIMAN Gemini generateContent with Bearer auth', async (t) => {
  const prev = { ...config.gemini };
  config.gemini.endpoint = 'https://apiman.mapims.edu.in/gemini/ip-report/api/v1beta';
  config.gemini.apiKey = 'test-app-password';
  config.gemini.model = 'gemini-3.5-flash-lite';

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    Object.assign(config.gemini, prev);
  });

  let req;
  globalThis.fetch = async (url, opts = {}) => {
    req = { url, headers: opts.headers, body: JSON.parse(opts.body) };
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    tldr: 'Patient discharged in stable condition.',
                    sections: [{ label: 'VITALS', structure: 'list', flags: [] }],
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const out = await reviewDischargeSummary({ sections: [{ label: 'VITALS', lines: ['BP: 120/80 mmHg'] }] });
  assert.equal(req.url, 'https://apiman.mapims.edu.in/gemini/ip-report/api/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(req.headers.Authorization, 'Bearer test-app-password');
  assert.equal(req.headers['x-goog-api-key'], undefined);
  assert.equal(out.tldr, 'Patient discharged in stable condition.');
  assert.equal(out.sections.get('VITALS').structure, 'list');
});

test('Gemini native schema & multi-turn tool request/response preserve thoughtSignature', () => {
  const schema = toGeminiSchema({
    type: 'object',
    properties: {
      results: { type: 'array', items: { type: 'integer' } },
      format: { type: 'string', enum: ['pdf', 'csv'] },
    },
    required: ['format'],
  });
  assert.equal(schema.type, 'OBJECT');
  assert.equal(schema.properties.results.type, 'ARRAY');
  assert.equal(schema.properties.results.items.type, 'INTEGER');

  const modelParts = [{ functionCall: { name: 'app_status', args: { area: 'all' }, id: 'c1' }, thoughtSignature: 'sig123' }];
  const parsed = parseGeminiResponse({ candidates: [{ content: { parts: modelParts } }] });
  assert.equal(parsed.tool_calls[0].function.name, 'app_status');
  assert.deepEqual(parsed._geminiParts, modelParts);

  const built = buildGeminiRequest(
    [
      { role: 'system', content: 'Sys prompt' },
      { role: 'user', content: 'Status?' },
      { role: 'assistant', content: '', tool_calls: parsed.tool_calls, _geminiParts: parsed._geminiParts },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: true }) },
    ],
    [{ name: 'app_status', description: 'Check status', parameters: { type: 'object', properties: {} } }],
  );
  assert.equal(built.systemInstruction.parts[0].text, 'Sys prompt');
  assert.equal(built.contents[1].role, 'model');
  assert.equal(built.contents[1].parts[0].thoughtSignature, 'sig123');
  assert.equal(built.contents[2].role, 'user');
  assert.deepEqual(built.contents[2].parts[0].functionResponse, { name: 'app_status', response: { ok: true } });
});

test('callProvider invokes APIMAN Groq OpenAI endpoint cleanly and strips _geminiParts', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let req;
  globalThis.fetch = async (url, opts = {}) => {
    req = { url, headers: opts.headers, body: JSON.parse(opts.body) };
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const msg = await callProvider(
    {
      name: 'groq:openai/gpt-oss-120b',
      format: 'openai',
      baseUrl: 'https://apiman.mapims.edu.in/groq/ip-report/api/v1',
      key: 'test-app-password',
      model: 'openai/gpt-oss-120b',
    },
    [{ role: 'user', content: 'hi', _geminiParts: [{ text: 'ignored' }] }],
    [],
  );
  assert.equal(req.url, 'https://apiman.mapims.edu.in/groq/ip-report/api/v1/chat/completions');
  assert.equal(req.headers.Authorization, 'Bearer test-app-password');
  assert.equal('_geminiParts' in req.body.messages[0], false);
  assert.equal(msg.content, 'OK');
});

test('sendInvestigationReportWhatsApp sends clean JSON and handles empty note via DOCUMENT_TEMPLATES', async (t) => {
  const prev = { ...config.wati };
  config.wati.endpoint = 'https://apiman.mapims.edu.in/wati/ip-report';
  config.wati.accessToken = 'Bearer test-app-password';
  config.wati.templateId = 'investigation';

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    Object.assign(config.wati, prev);
  });

  let req;
  globalThis.fetch = async (url, opts = {}) => {
    req = { url, headers: opts.headers, body: JSON.parse(opts.body) };
    return new Response(
      JSON.stringify({ result: true, validWhatsAppNumber: true, local_message_id: 'loc-snake-1' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const out = await sendInvestigationReportWhatsApp({
    toNumber: '9962460782',
    name: 'Karthi',
    note: '',
    pdfUrl: 'https://pdfobject.com/pdf/sample.pdf',
  });
  assert.equal(req.url, 'https://apiman.mapims.edu.in/wati/ip-report/api/v1/sendTemplateMessage?whatsappNumber=919962460782');
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.equal(req.body.parameters[1].value, ' ');
  assert.equal(out.local_message_id, 'loc-snake-1');
});
