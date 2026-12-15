// Klien REST Supabase minimal (tanpa dependensi), ESM.
import { normalizeSupabaseUrl, missingEnv } from './env.js';

export function supabaseBaseUrl() {
  return normalizeSupabaseUrl(process.env.SUPABASE_URL || '');
}

export function supabaseHeaders(extra) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  return Object.assign(
    {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json'
    },
    extra || {}
  );
}

export async function supabaseRest(path, options = {}) {
  const missing = missingEnv();
  if (missing.length > 0) {
    const err = new Error(`missing_env:${missing.join(',')}`);
    err.code = 'MISSING_ENV';
    throw err;
  }

  const base = supabaseBaseUrl();
  if (!/^https?:\/\//i.test(base)) {
    const err = new Error('invalid_supabase_url');
    err.code = 'INVALID_URL';
    throw err;
  }

  const res = await fetch(`${base}/rest/v1/${path}`, {
    method: options.method || 'GET',
    headers: supabaseHeaders(options.headers),
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  return { ok: res.ok, status: res.status, data };
}
