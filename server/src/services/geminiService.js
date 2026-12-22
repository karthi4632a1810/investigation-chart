/**
 * Shared AI provider configuration and auth headers for Ask AI (Groq first,
 * Gemini as backup). Supports both APIMAN gateway routes (Bearer app password)
 * and direct Groq / Google AI Studio API keys.
 */
import { config } from '../config.js';

const DEFAULT_GROQ_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'];
// Exclude gemini-flash-lite-latest (alias sharing gemini-3.5-flash-lite's
// 500/day Free Tier quota) and gemini-3.6-flash (repeatedly times out).
const DEFAULT_GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-3.5-flash'];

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
