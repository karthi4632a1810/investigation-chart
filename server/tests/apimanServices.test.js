import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { activeAiProviders, geminiHeaders } from '../src/services/geminiService.js';
import { buildGeminiRequest, callProvider, parseGeminiResponse, toGeminiSchema } from '../src/services/assistantService.js';
import { sendInvestigationReportWhatsApp } from '../src/services/watiService.js';

test('geminiHeaders uses Bearer for APIMAN and x-goog-api-key for Google AI Studio', () => {
  const apiman = geminiHeaders('https://apiman.mapims.edu.in/gemini/op-report/api/v1beta', 'secret-pass');
  assert.equal(apiman.Authorization, 'Bearer secret-pass');
  assert.equal('x-goog-api-key' in apiman, false);

  const direct = geminiHeaders('https://generativelanguage.googleapis.com/v1beta', 'AIza-test-key');
  assert.equal(direct['x-goog-api-key'], 'AIza-test-key');
  assert.equal('Authorization' in direct, false);
});

test('activeAiProviders lists Groq models first then deduplicated Gemini models', (t) => {
  const prevGroq = { ...config.groq };
  const prevGemini = { ...config.gemini };
  const prevGroqModels = process.env.GROQ_MODELS;
  const prevGeminiModels = process.env.GEMINI_CHAT_MODELS;
  config.groq.apiKey = 'groq-key';
  config.groq.endpoint = 'https://apiman.mapims.edu.in/groq/op-report/api/v1/';
  config.gemini.apiKey = 'gemini-key';
  config.gemini.endpoint = 'https://apiman.mapims.edu.in/gemini/op-report/api/v1beta/';
  config.gemini.model = 'gemini-3.5-flash-lite';
  delete process.env.GROQ_MODELS;
  delete process.env.GEMINI_CHAT_MODELS;
  t.after(() => {
    Object.assign(config.groq, prevGroq);
    Object.assign(config.gemini, prevGemini);
    if (prevGroqModels === undefined) delete process.env.GROQ_MODELS;
    else process.env.GROQ_MODELS = prevGroqModels;
    if (prevGeminiModels === undefined) delete process.env.GEMINI_CHAT_MODELS;
    else process.env.GEMINI_CHAT_MODELS = prevGeminiModels;
  });

  const providers = activeAiProviders();
  assert.equal(providers[0].name, 'groq:openai/gpt-oss-120b');
  assert.equal(providers[0].baseUrl, 'https://apiman.mapims.edu.in/groq/op-report/api/v1');
  assert.equal(providers[2].name, 'groq:openai/gpt-oss-20b');
  assert.equal(providers[3].name, 'gemini:gemini-3.5-flash-lite');
  assert.equal(providers[3].format, 'gemini-native');
  assert.equal(providers.filter((p) => p.model === 'gemini-3.5-flash-lite').length, 1);
  assert.equal(providers.some((p) => p.model === 'gemini-flash-lite-latest'), false);
  assert.equal(providers.some((p) => p.model === 'gemini-3.6-flash'), false);
  assert.equal(providers.some((p) => p.model === 'gemini-3-flash-preview'), true);

  config.groq.apiKey = '';
  assert.equal(activeAiProviders().every((p) => p.name.startsWith('gemini:')), true);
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
      baseUrl: 'https://apiman.mapims.edu.in/groq/op-report/api/v1',
      key: 'test-app-password',
      model: 'openai/gpt-oss-120b',
    },
    [{ role: 'user', content: 'hi', _geminiParts: [{ text: 'ignored' }] }],
    [],
  );
  assert.equal(req.url, 'https://apiman.mapims.edu.in/groq/op-report/api/v1/chat/completions');
  assert.equal(req.headers.Authorization, 'Bearer test-app-password');
  assert.equal('_geminiParts' in req.body.messages[0], false);
  assert.equal(msg.content, 'OK');
});

test('sendInvestigationReportWhatsApp sends clean JSON via APIMAN WATI with no WAHA failover', async (t) => {
  const prev = { ...config.wati };
  config.wati.endpoint = 'https://apiman.mapims.edu.in/wati/op-report';
  config.wati.accessToken = 'Bearer test-app-password';
  config.wati.templateId = 'mapims_lab_rpt';

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    Object.assign(config.wati, prev);
  });

  let req;
  globalThis.fetch = async (url, opts = {}) => {
    req = { url, headers: opts.headers, body: JSON.parse(opts.body) };
    return new Response(
      JSON.stringify({ result: true, validWhatsAppNumber: true, local_message_id: 'loc-op-1' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const out = await sendInvestigationReportWhatsApp({
    toNumber: '9962460782',
    name: 'Karthi',
    note: '',
    pdfUrl: 'https://pdfobject.com/pdf/sample.pdf',
  });
  assert.equal(req.url, 'https://apiman.mapims.edu.in/wati/op-report/api/v1/sendTemplateMessage?whatsappNumber=919962460782');
  assert.equal(req.headers['Content-Type'], 'application/json');
  assert.equal(req.body.template_name, 'mapims_lab_rpt');
  assert.deepEqual(req.body.parameters, [
    { name: '1', value: 'Karthi' },
    { name: 'attachmentLink', value: 'https://pdfobject.com/pdf/sample.pdf' },
  ]);
  assert.equal(out.local_message_id, 'loc-op-1');
});
