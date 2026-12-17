import assert from 'node:assert';
import { normalizeSupabaseUrl, maskSecret, missingEnv, envDiagnostics, REQUIRED_ENV } from '../api/_lib/env.js';
import { supabaseHeaders } from '../api/_lib/supabase.js';

function mockRes() {
	return {
		statusCode: 0,
		headers: {},
		body: '',
		setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
		end(b) { this.body = b; }
	};
}

function clearEnv() {
	['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'JWT_SECRET', 'LYNK_WEBHOOK_SECRET', 'ALLOWED_ORIGIN'].forEach((k) => {
		delete process.env[k];
	});
}

const results = [];
async function test(name, fn) {
	try {
		await fn();
		results.push(`PASS ${name}`);
	} catch (e) {
		results.push(`FAIL ${name} -> ${e.message}`);
		process.exitCode = 1;
	}
}

await test('required env list', () => {
	assert.deepStrictEqual(REQUIRED_ENV, ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
});

await test('normalize: trailing slash & /rest/v1', () => {
	assert.strictEqual(normalizeSupabaseUrl('https://abc.supabase.co/'), 'https://abc.supabase.co');
	assert.strictEqual(normalizeSupabaseUrl('https://abc.supabase.co/rest/v1'), 'https://abc.supabase.co');
	assert.strictEqual(normalizeSupabaseUrl('https://abc.supabase.co/rest/v1/'), 'https://abc.supabase.co');
	assert.strictEqual(normalizeSupabaseUrl('  https://abc.supabase.co  '), 'https://abc.supabase.co');
	assert.strictEqual(normalizeSupabaseUrl(''), '');
	assert.strictEqual(normalizeSupabaseUrl(null), '');
});

await test('maskSecret hides middle', () => {
	const masked = maskSecret('abcdefghijklmnop');
	assert.ok(masked.startsWith('abcd'));
	assert.ok(masked.includes('mnop'));
	assert.ok(masked.includes('(16)'));
	assert.ok(!masked.includes('efghijkl'));
});

await test('missingEnv detects missing keys', () => {
	clearEnv();
	assert.deepStrictEqual(missingEnv(), ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
	process.env.SUPABASE_URL = 'https://abc.supabase.co';
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'key';
	assert.deepStrictEqual(missingEnv(), []);
	clearEnv();
});

await test('envDiagnostics flags extra path without leaking values', () => {
	clearEnv();
	process.env.SUPABASE_URL = 'https://abc.supabase.co/rest/v1';
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key-123';
	process.env.LYNK_WEBHOOK_SECRET = 'lynk-secret';
	const d = envDiagnostics();
	assert.strictEqual(d.SUPABASE_URL_had_extra_path, true);
	assert.strictEqual(d.SUPABASE_URL_normalized, 'https://abc.supabase.co');
	assert.strictEqual(d.LYNK_WEBHOOK_SECRET, 'set');
	assert.ok(!JSON.stringify(d).includes('service-role-key-123'));
	clearEnv();
});

await test('envDiagnostics membaca role JWT service_role vs anon', () => {
	clearEnv();
	const makeJwt = (role) => {
		const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
		const payload = Buffer.from(JSON.stringify({ role, iss: 'supabase' })).toString('base64url');
		return `${header}.${payload}.signature-rahasia`;
	};
	process.env.SUPABASE_SERVICE_ROLE_KEY = makeJwt('service_role');
	const service = envDiagnostics();
	assert.strictEqual(service.SUPABASE_SERVICE_ROLE_KEY_type, 'jwt');
	assert.strictEqual(service.SUPABASE_SERVICE_ROLE_KEY_jwt_role, 'service_role');
	assert.ok(!JSON.stringify(service).includes('signature-rahasia'));
	process.env.SUPABASE_SERVICE_ROLE_KEY = makeJwt('anon');
	assert.strictEqual(envDiagnostics().SUPABASE_SERVICE_ROLE_KEY_jwt_role, 'anon');
	clearEnv();
});

await test('supabaseHeaders: secret key baru hanya di apikey; legacy JWT tetap Bearer', () => {
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_contoh123';
	const modern = supabaseHeaders();
	assert.strictEqual(modern.apikey, 'sb_secret_contoh123');
	assert.strictEqual(modern.Authorization, undefined);
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'eyJlegacy.jwt.key';
	const legacy = supabaseHeaders();
	assert.strictEqual(legacy.apikey, 'eyJlegacy.jwt.key');
	assert.strictEqual(legacy.Authorization, 'Bearer eyJlegacy.jwt.key');
	delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

const { default: health } = await import('../api/health.js');

await test('health: tanpa env -> configured false', async () => {
	clearEnv();
	const res = mockRes();
	await health({ method: 'GET', headers: {}, query: {} }, res);
	const body = JSON.parse(res.body);
	assert.strictEqual(body.configured, false);
	assert.strictEqual(body.connected, false);
	assert.deepStrictEqual(body.missing, ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']);
});

await test('health: URL tanpa skema -> error jelas', async () => {
	clearEnv();
	process.env.SUPABASE_URL = 'abc.supabase.co';
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'key';
	const res = mockRes();
	await health({ method: 'GET', headers: {}, query: {} }, res);
	const body = JSON.parse(res.body);
	assert.strictEqual(body.configured, true);
	assert.strictEqual(body.connected, false);
	assert.ok(/tidak valid/i.test(body.error));
	clearEnv();
});

await test('health: host tidak terjangkau -> tidak crash', async () => {
	clearEnv();
	process.env.SUPABASE_URL = 'http://127.0.0.1:1';
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'key';
	const res = mockRes();
	await health({ method: 'GET', headers: {}, query: {} }, res);
	const body = JSON.parse(res.body);
	assert.strictEqual(body.configured, true);
	assert.strictEqual(body.connected, false);
	assert.strictEqual(body.tables.length, 4);
	assert.ok(body.tables.every((t) => t.ok === false));
	clearEnv();
});

await test('health: method tidak diizinkan', async () => {
	const res = mockRes();
	await health({ method: 'DELETE', headers: {}, query: {} }, res);
	assert.strictEqual(res.statusCode, 405);
});

console.log(results.join('\n'));
