'use strict';

class HttpError extends Error {
  constructor({ status, method, url, body, headers }) {
    const epic = body && typeof body === 'object' ? body : null;
    const detail =
      epic?.errorMessage ||
      epic?.message ||
      (typeof body === 'string' ? body.slice(0, 300) : '');

    super(`HTTP ${status} ${method} ${url}${detail ? `: ${detail}` : ''}`);
    this.name = 'HttpError';
    this.status = status;
    this.method = method;
    this.url = url;
    this.body = body;
    this.epicCode = epic?.errorCode || null;
    this.epicMessage = detail || null;
    this.messageVars = Array.isArray(epic?.messageVars) ? epic.messageVars : [];
    this.retryAfterMs = parseRetryAfter(headers);
  }
}

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);

  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());

  return null;
}

async function request(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 20000
  } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal,
      redirect: 'follow'
    });

    const text = await response.text();
    let data = null;

    if (text) {
      const trimmed = text.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      } else {
        data = text;
      }
    }

    if (!response.ok) {
      throw new HttpError({
        status: response.status,
        method,
        url,
        body: data,
        headers: response.headers
      });
    }

    return {
      status: response.status,
      headers: response.headers,
      data,
      text
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      const timeout = new Error(`Epic request timed out after ${timeoutMs}ms`);
      timeout.code = 'ETIMEDOUT';
      throw timeout;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function formEncode(values) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null) params.set(key, String(value));
  }
  return params;
}

module.exports = { request, formEncode, HttpError };
