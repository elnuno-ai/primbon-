// Utilitas bersama untuk endpoint Supabase (ESM).
// Tidak mengubah /api/vip-sync yang sudah berjalan.

export const REQUIRED_ENV = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];

export function normalizeSupabaseUrl(raw) {
  if (!raw) return '';
  let url = String(raw).trim();
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/rest\/v1$/i, '');
  url = url.replace(/\/+$/, '');
  return url;
}

export function missingEnv() {
  return REQUIRED_ENV.filter((key) => !process.env[key] || !String(process.env[key]).trim());
}

export function maskSecret(value) {
  if (!value) return null;
  const s = String(value);
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}...${s.slice(-4)} (${s.length})`;
}

export function envDiagnostics() {
  const rawUrl = process.env.SUPABASE_URL || '';
  const normalized = normalizeSupabaseUrl(rawUrl);
  return {
    SUPABASE_URL: maskSecret(rawUrl),
    SUPABASE_URL_normalized: normalized || null,
    SUPABASE_URL_had_extra_path: Boolean(rawUrl) && rawUrl.trim().replace(/\/+$/, '') !== normalized,
    SUPABASE_SERVICE_ROLE_KEY: maskSecret(process.env.SUPABASE_SERVICE_ROLE_KEY),
    JWT_SECRET: process.env.JWT_SECRET ? 'set' : null,
    CODE_PEPPER: process.env.CODE_PEPPER ? 'set' : null,
    LYNK_WEBHOOK_SECRET: process.env.LYNK_WEBHOOK_SECRET ? 'set' : null,
    ADMIN_API_SECRET: process.env.ADMIN_API_SECRET ? 'set' : null
  };
}

export function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(JSON.stringify(payload));
}
