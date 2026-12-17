import assert from 'node:assert';
import http from 'node:http';

function mockRes() {
	return {
		statusCode: 0,
		headers: {},
		body: '',
		setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
		end(b) { this.body = b; }
	};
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

const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://localhost');
	const match = url.pathname.match(/^\/rest\/v1\/([a-zA-Z_]+)$/);
	res.setHeader('Content-Type', 'application/json');

	if (!match) {
		res.statusCode = 404;
		res.end(JSON.stringify({ message: 'Invalid path specified in request URL' }));
		return;
	}

	const table = match[1];
	const known = ['vip_members', 'member_profiles', 'user_feedbacks', 'lynk_payments'];
	if (!known.includes(table)) {
		res.statusCode = 404;
		res.end(JSON.stringify({ code: 'PGRST205', message: `relation "${table}" does not exist` }));
		return;
	}

	if (!req.headers.apikey) {
		res.statusCode = 401;
		res.end(JSON.stringify({ message: 'No API key found in request' }));
		return;
	}

	if (req.method === 'POST') {
		let body = '';
		req.on('data', (c) => (body += c));
		req.on('end', () => {
			let parsed = [];
			try { parsed = JSON.parse(body); } catch { parsed = []; }
			const row = Object.assign({ id: 'fb_test_1' }, Array.isArray(parsed) ? parsed[0] : parsed);
			res.statusCode = 201;
			res.end(JSON.stringify([row]));
		});
		return;
	}

	res.statusCode = 200;
	res.end(JSON.stringify([{ id: 'x' }]));
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const { default: health } = await import('../api/health.js');

await test('health: server tiruan sehat -> connected true', async () => {
	process.env.SUPABASE_URL = `http://127.0.0.1:${port}`;
	process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
	const res = mockRes();
	await health({ method: 'GET', headers: {}, query: {} }, res);
	const body = JSON.parse(res.body);
	assert.strictEqual(body.configured, true);
	assert.strictEqual(body.connected, true);
	assert.strictEqual(body.verdict, 'terhubung');
	assert.strictEqual(body.tables.length, 4);
	assert.ok(body.tables.every((t) => t.ok));
});

await test('health: write=1 -> insert berhasil', async () => {
	const res = mockRes();
	await health({ method: 'GET', headers: {}, query: { write: '1' } }, res);
	const body = JSON.parse(res.body);
	assert.strictEqual(body.write_test.ok, true);
	assert.strictEqual(body.write_test.id, 'fb_test_1');
	assert.strictEqual(body.connected, true);
});

await test('health: URL dengan /rest/v1 tetap dinormalisasi', async () => {
	process.env.SUPABASE_URL = `http://127.0.0.1:${port}/rest/v1/`;
	const res = mockRes();
	await health({ method: 'GET', headers: {}, query: {} }, res);
	const body = JSON.parse(res.body);
	assert.strictEqual(body.connected, true);
	assert.strictEqual(body.env.SUPABASE_URL_had_extra_path, true);
});

await test('health: service role key kosong -> dilaporkan missing', async () => {
	delete process.env.SUPABASE_SERVICE_ROLE_KEY;
	process.env.SUPABASE_URL = `http://127.0.0.1:${port}`;
	const res = mockRes();
	await health({ method: 'GET', headers: {}, query: {} }, res);
	const body = JSON.parse(res.body);
	assert.strictEqual(body.configured, false);
	assert.ok(body.missing.includes('SUPABASE_SERVICE_ROLE_KEY'));
});

await new Promise((resolve) => server.close(resolve));
console.log(results.join('\n'));
