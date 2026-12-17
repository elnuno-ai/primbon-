// Utilitas bersama untuk endpoint Vercel (ESM).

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

function readJwtRole(value) {
	const token = String(value || '');
	if (!/^eyJ/i.test(token)) return null;
	const parts = token.split('.');
	if (parts.length !== 3) return null;
	try {
		const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
		const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
		const payload = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
		return payload && payload.role ? String(payload.role) : null;
	} catch (e) {
		return null;
	}
}

export function envDiagnostics() {
	const rawUrl = process.env.SUPABASE_URL || '';
	const normalized = normalizeSupabaseUrl(rawUrl);
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
	const keyType = !key ? null : /^sb_secret_/i.test(key) ? 'secret_key' : /^sb_publishable_/i.test(key) ? 'publishable_key' : /^eyJ/i.test(key) ? 'jwt' : 'unknown';
	return {
		SUPABASE_URL: maskSecret(rawUrl),
		SUPABASE_URL_normalized: normalized || null,
		SUPABASE_URL_had_extra_path: Boolean(rawUrl) && rawUrl.trim().replace(/\/+$/, '') !== normalized,
		SUPABASE_SERVICE_ROLE_KEY: maskSecret(key),
		SUPABASE_SERVICE_ROLE_KEY_type: keyType,
		SUPABASE_SERVICE_ROLE_KEY_jwt_role: readJwtRole(key),
		JWT_SECRET: process.env.JWT_SECRET ? 'set' : null,
		LYNK_WEBHOOK_SECRET: process.env.LYNK_WEBHOOK_SECRET ? 'set' : null,
		ALLOWED_ORIGIN: process.env.ALLOWED_ORIGIN || null
	};
}

export function json(res, status, payload) {
	res.statusCode = status;
	res.setHeader('Content-Type', 'application/json; charset=utf-8');
	res.setHeader('Cache-Control', 'no-store, max-age=0');
	res.end(JSON.stringify(payload));
}
