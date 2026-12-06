// Centralized Resilient Gemini AI Gateway (`ARCH-09`, `BE-P1-01`, `BE-P1-10`)
// Enforces header-based `x-goog-api-key` authentication (never `?key=` query strings),
// official `systemInstruction`, bounded payload size, PII-safe structured telemetry,
// and a short-window upstream failure circuit breaker so outages fail fast cleanly.

import { fetchWithTimeout } from './external-crypto.mjs';
import { logEvent } from './logger.mjs';

const DEFAULT_MODEL = 'gemini-2.5-flash';
const MAX_REQUEST_BYTES = 2_600_000;
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_COOLDOWN_MS = 60_000;

const breakerState = {
  consecutiveFailures: 0,
  openUntilMs: 0
};

export function resetAiGatewayCircuitBreaker() {
  breakerState.consecutiveFailures = 0;
  breakerState.openUntilMs = 0;
}

export function isAiGatewayCircuitOpen(nowMs = Date.now()) {
  return breakerState.openUntilMs > nowMs;
}

function recordGatewaySuccess() {
  breakerState.consecutiveFailures = 0;
  breakerState.openUntilMs = 0;
}

function recordGatewayFailure(nowMs = Date.now()) {
  breakerState.consecutiveFailures += 1;
  if (breakerState.consecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
    breakerState.openUntilMs = nowMs + BREAKER_COOLDOWN_MS;
  }
}

/**
 * Invoke Gemini generateContent through a single audited, circuit-broken gateway.
 * Returns `{ ok: true, text, raw, latencyMs }` or `{ ok: false, reason, status?, latencyMs }`.
 */
export async function invokeGeminiContent(env, {
  model = DEFAULT_MODEL,
  systemInstruction = null,
  parts = null,
  contents = null,
  generationConfig = {},
  timeoutMs = 8000,
  operation = null,
  routeTag = null
} = {}) {
  const opName = operation || routeTag || 'gemini_generate';
  const resolvedParts = Array.isArray(parts)
    ? parts
    : (Array.isArray(contents?.[0]?.parts) ? contents[0].parts : []);
  const apiKey = typeof env?.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    return { ok: false, reason: 'api_key_missing', latencyMs: 0 };
  }

  const nowMs = Date.now();
  if (isAiGatewayCircuitOpen(nowMs)) {
    logEvent('warn', 'ai_gateway_circuit_open', {
      details: { operation: opName, model, retryAfterMs: Math.max(0, breakerState.openUntilMs - nowMs) }
    });
    return { ok: false, reason: 'circuit_open', latencyMs: 0 };
  }

  const bodyObj = {
    ...(systemInstruction
      ? { systemInstruction: { parts: [{ text: String(systemInstruction) }] } }
      : {}),
    contents: [{ role: 'user', parts: resolvedParts }],
    ...(generationConfig && Object.keys(generationConfig).length ? { generationConfig } : {})
  };
  const serializedBody = JSON.stringify(bodyObj);
  if (new TextEncoder().encode(serializedBody).length > MAX_REQUEST_BYTES) {
    logEvent('warn', 'ai_gateway_payload_too_large', { details: { operation: opName, model } });
    return { ok: false, reason: 'payload_too_large', latencyMs: 0 };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const startedMs = Date.now();
  try {
    const res = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: serializedBody
    }, timeoutMs);
    const latencyMs = Date.now() - startedMs;

    if (!res.ok) {
      if (res.status === 429 || res.status >= 500) {
        recordGatewayFailure(Date.now());
      }
      logEvent('warn', 'ai_gateway_upstream_error', {
        status: res.status,
        durationMs: latencyMs,
        details: { operation: opName, model, consecutiveFailures: breakerState.consecutiveFailures }
      });
      return { ok: false, reason: 'upstream_http_error', status: res.status, latencyMs };
    }

    const raw = await res.json();
    const text = String(raw?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    recordGatewaySuccess();
    logEvent('info', 'ai_gateway_request_succeeded', {
      status: res.status,
      durationMs: latencyMs,
      details: { operation: opName, model, outputChars: text.length }
    });
    return { ok: true, text, raw, latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - startedMs;
    recordGatewayFailure(Date.now());
    logEvent('warn', 'ai_gateway_request_failed', {
      durationMs: latencyMs,
      details: { operation: opName, model, message: err?.message || 'network_error', consecutiveFailures: breakerState.consecutiveFailures }
    });
    return { ok: false, reason: 'network_error', latencyMs };
  }
}
