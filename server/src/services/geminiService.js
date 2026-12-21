/**
 * AI-assisted review of the discharge summary's already-extracted content
 * — used only to decide presentation (list vs. paragraph per section), flag
 * suspected typos for a human to check, and write a short, disclaimed
 * overview. It never rewrites, corrects, or invents any clinical text: the
 * model is instructed to work only from what's given and to quote flagged
 * text verbatim rather than "fixing" it. Table-kind sections aren't sent —
 * their structure is decided by the existing deterministic classifier in
 * dischargeSummaryService.js, not by this.
 *
 * Provider order matches Ask AI: tries Groq models first, then falls back to
 * Gemini models (native REST via APIMAN or Google AI Studio, or OpenAI-compat
 * if the endpoint ends in /openai). Throws if every configured provider fails —
 * the caller (dischargeSummaryService.js) catches this and falls back to
 * rendering the summary without AI formatting, same as any other external
 * dependency in this codebase (EMR, WATI): failure here must never block a
 * real patient's discharge document.
 */
import { config } from '../config.js';

const DEFAULT_GROQ_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
// Exclude gemini-flash-lite-latest (alias sharing gemini-3.5-flash-lite's
// 500/day Free Tier quota) and gemini-3.6-flash (repeatedly times out).
const DEFAULT_GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-3.5-flash'];
const REVIEW_TIMEOUT_MS = 20_000;

const SYSTEM_PROMPT = `You are a formatting assistant for an already-finalized hospital discharge summary. You must NEVER invent, infer, add, or alter any clinical fact, value, medication, diagnosis, or detail that is not already explicitly present in the input text you are given.

Your only three jobs:
1. For each input section with kind "paragraph", decide whether its lines read better as a flowing "paragraph" or as a bulleted "list" of discrete items (e.g. vitals, exam findings, one-line observations usually read better as a list; narrative history usually reads better as a paragraph).
2. Flag any exact substrings you suspect may be a typo or unclear abbreviation, quoting them EXACTLY as given — character for character, from the input. Never provide a corrected or rewritten version. If you are not certain a substring appears verbatim in the input, do not flag it.
3. Write a short "tldr": 2-4 sentences using ONLY facts explicitly stated in the input. No severity judgment, no clinical interpretation, no recommendation, and no fact that isn't literally written somewhere in the input.

Respond with ONLY a single JSON object, no markdown fencing, no commentary, matching exactly:
{
  "tldr": "string",
  "sections": [
    { "label": "string — must exactly match an input section's label", "structure": "list" | "paragraph", "flags": [{ "text": "exact substring from that section's lines", "reason": "short reason" }] }
  ]
}`;

function listFromEnv(value, fallback) {
  const list = String(value || '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return list.length ? list : fallback;
}

function bearerHeader(apiKey) {
  const key = String(apiKey || '').trim();
  return /^Bearer\s+/i.test(key) ? key : `Bearer ${key}`;
}

/**
 * Returns configured AI providers in priority order: Groq models first, then
 * Gemini backup models. Override lists with GROQ_MODELS / GEMINI_CHAT_MODELS.
 */
export function activeAiProviders() {
  const groqKey = String(config.groq?.apiKey || '').trim();
  const groqUrl = String(config.groq?.endpoint || 'https://api.groq.com/openai/v1')
    .trim()
    .replace(/\/+$/, '');
  const geminiKey = String(config.gemini?.apiKey || '').trim();
  const geminiEndpoint = String(config.gemini?.endpoint || 'https://generativelanguage.googleapis.com/v1beta')
    .trim()
    .replace(/\/+$/, '');
  const geminiFormat = /\/openai$/i.test(geminiEndpoint) ? 'openai' : 'gemini-native';
  const defaultGemini = [...new Set([config.gemini?.model || DEFAULT_GEMINI_MODELS[0], ...DEFAULT_GEMINI_MODELS].filter(Boolean))];

  return [
    ...listFromEnv(process.env.GROQ_MODELS, DEFAULT_GROQ_MODELS).map((model) => ({
      name: `groq:${model}`,
      format: 'openai',
      baseUrl: groqUrl,
      key: groqKey,
      model,
    })),
    ...listFromEnv(process.env.GEMINI_CHAT_MODELS, defaultGemini).map((model) => ({
      name: `gemini:${model}`,
      format: geminiFormat,
      baseUrl: geminiEndpoint,
      key: geminiKey,
      model,
    })),
  ].filter((p) => p.key);
}

/**
 * Builds auth headers for Gemini calls:
 * - APIMAN gateway routes (`https://apiman.mapims.edu.in/gemini/...`) expect
 *   `Authorization: Bearer <APP-PASSWORD>` and inject `x-goog-api-key` server-side.
 * - Direct Google AI Studio (`generativelanguage.googleapis.com`) expects `x-goog-api-key`.
 */
export function geminiHeaders(endpoint = config.gemini.endpoint, apiKey = config.gemini.apiKey) {
  const key = String(apiKey || '').trim();
  const host = (() => {
    try {
      return new URL(String(endpoint || '')).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  const useBearer = /^Bearer\s+/i.test(key) || (host && host !== 'generativelanguage.googleapis.com');
  return {
    ...(useBearer ? { Authorization: bearerHeader(key) } : { 'x-goog-api-key': key }),
    'Content-Type': 'application/json',
  };
}

function stripJsonFences(raw) {
  const text = String(raw || '').trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  return match ? match[1].trim() : text;
}

function parseReviewResponse(raw, providerName) {
  const text = stripJsonFences(raw);
  if (!text) throw new Error(`${providerName} response had no content`);

  const parsed = JSON.parse(text);
  if (typeof parsed.tldr !== 'string' || !Array.isArray(parsed.sections)) {
    throw new Error(`${providerName} response did not match the expected schema`);
  }

  const sectionsByLabel = new Map();
  for (const s of parsed.sections) {
    if (!s || typeof s.label !== 'string') continue;
    const structure = s.structure === 'list' ? 'list' : 'paragraph';
    const flags = Array.isArray(s.flags)
      ? s.flags.filter((f) => f && typeof f.text === 'string' && f.text.trim())
      : [];
    sectionsByLabel.set(s.label, { structure, flags });
  }

  return { tldr: parsed.tldr.trim(), sections: sectionsByLabel };
}

async function requestReviewFromProvider(provider, userContent) {
  let res;
  if (provider.format === 'gemini-native') {
    res = await fetch(`${provider.baseUrl}/models/${provider.model}:generateContent`, {
      method: 'POST',
      headers: geminiHeaders(provider.baseUrl, provider.key),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: userContent }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
        },
      }),
      signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
    });
  } else {
    res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: bearerHeader(provider.key), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        temperature: 0.2,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
    });
  }

  if (!res.ok) {
    throw new Error(`${provider.name} responded ${res.status}: ${await res.text()}`);
  }

  const data = await res.json();
  if (provider.format === 'gemini-native') {
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts
      .filter((p) => typeof p?.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
      .trim();
    return parseReviewResponse(text, provider.name);
  }

  return parseReviewResponse(data?.choices?.[0]?.message?.content, provider.name);
}

export async function reviewDischargeSummary({ sections }) {
  const providers = activeAiProviders();
  if (!providers.length) {
    throw new Error('AI review is not configured — set GROQ_API_KEY or GEMINI_API_KEY in server/.env');
  }

  // The caller only ever collects lines for paragraph-kind sections (table
  // sections are never populated), so no separate "kind" field is needed —
  // just filter out anything that ended up empty.
  const paragraphSections = (sections || []).filter((s) => s.lines?.length);
  if (!paragraphSections.length) {
    throw new Error('No paragraph-kind sections to review');
  }

  const userContent = `Review this discharge summary's extracted sections and respond with the JSON schema described.\n\nSECTIONS:\n${JSON.stringify(
    paragraphSections,
  )}`;

  const errors = [];
  for (const provider of providers) {
    try {
      return await requestReviewFromProvider(provider, userContent);
    } catch (error) {
      errors.push(`${provider.name}: ${error.message}`);
      console.warn(`[discharge-summary] ${provider.name} review failed: ${String(error.message).slice(0, 160)}`);
    }
  }

  throw new Error(`All AI providers failed (${errors.join(' | ')})`);
}
