import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

function normalizeSupabaseUrl(raw) {
	if (!raw) return '';
	let url = String(raw).trim();
	url = url.replace(/\/+$/, '');
	url = url.replace(/\/rest\/v1$/i, '');
	url = url.replace(/\/+$/, '');
	return url;
}

function createSupabaseAdminClient() {
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
	const supabaseFetch = (input, init = {}) => {
		if (!/^sb_(secret|publishable)_/i.test(key)) return fetch(input, init);
		const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
		const auth = headers.get('authorization');
		if (auth && /^bearer\s+sb_/i.test(auth)) headers.delete('authorization');
		return fetch(input, { ...init, headers });
	};
	return createClient(
		normalizeSupabaseUrl(process.env.SUPABASE_URL || ''),
		key,
		{ global: { fetch: supabaseFetch } }
	);
}

const supabase = createSupabaseAdminClient();

const PAYMENT_TABLE_MIGRATION_ERROR = 'Tabel lynk_payments belum ada di Supabase. Jalankan migration SQL di docs/SETUP-SUPABASE-LYNK.md.';
const BULANAN_PERIOD_DAYS = 30;

function monthlyExpiryFrom(paidAtValue, currentExpiryValue) {
	const now = Date.now();
	const currentExpiry = currentExpiryValue ? new Date(currentExpiryValue).getTime() : NaN;
	const paidAt = paidAtValue ? new Date(paidAtValue).getTime() : now;
	const base = Number.isFinite(currentExpiry) && currentExpiry > now
		? currentExpiry
		: (Number.isFinite(paidAt) ? paidAt : now);
	return new Date(base + BULANAN_PERIOD_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

function sha256Hex(value) {
	return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function safeEqualHex(a, b) {
	const left = Buffer.from(String(a || ''), 'utf8');
	const right = Buffer.from(String(b || ''), 'utf8');
	return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseBody(body) {
	if (!body) return null;
	if (typeof body === 'string' || Buffer.isBuffer(body)) {
		try { return JSON.parse(String(body)); } catch (e) { return null; }
	}
	if (typeof body === 'object') return body;
	return null;
}

function buildAmountVariants(raw) {
	const variants = new Set();
	const rawString = String(raw === undefined || raw === null ? '' : raw).trim();
	if (!rawString) return [];
	variants.add(rawString);
	const cleaned = rawString.replace(/,/g, '');
	const num = Number(cleaned);
	if (Number.isFinite(num)) {
		variants.add(String(num));
		variants.add(num.toFixed(2));
		if (Number.isInteger(num)) variants.add(String(num));
	}
	return [...variants].filter(Boolean);
}

function buildSignatureAmountVariants(messageData) {
	const totals = messageData && messageData.totals ? messageData.totals : {};
	const sources = [totals.grandTotal, totals.customerPay, totals.totalPrice, messageData && messageData.amount];
	const variants = new Set();
	for (const source of sources) {
		for (const variant of buildAmountVariants(source)) variants.add(variant);
	}
	return [...variants];
}

function buildIdentityCandidates(email, phone) {
	const candidates = new Set();
	const add = (value) => {
		const v = String(value || '').trim().toLowerCase();
		if (v) candidates.add(v);
	};
	add(email);
	if (phone) {
		add(phone);
		const digits = String(phone).replace(/\D/g, '');
		if (digits) {
			add(digits);
			if (digits.startsWith('0')) {
				add('62' + digits.slice(1));
				add(digits.slice(1));
			} else if (digits.startsWith('62')) {
				add('0' + digits.slice(2));
				add(digits.slice(2));
			} else if (digits.startsWith('8')) {
				add('0' + digits);
				add('62' + digits);
			}
		}
	}
	return [...candidates];
}

function detectEntitlement(items, amountRaw) {
	const safeItems = Array.isArray(items) ? items : [];
	const titles = safeItems.map(item => `${item && item.title ? item.title : ''} ${item && item.name ? item.name : ''}`).join(' ').toLowerCase();

	if (/lifetime|sekali\s*bayar|selamanya/.test(titles)) return 'vip_lifetime';
	if (/sinergi/.test(titles) && !/\bvip\b|bulanan|monthly|langganan/.test(titles)) return 'sinergi';
	if (/bulanan|monthly|langganan|perpanjangan/.test(titles)) return 'vip_bulanan';
	if (/\b30\s*hari\b|\b1\s*bulan\b|member\s*vip|vip\s*member/.test(titles)) return 'vip_bulanan';

	const prices = safeItems
		.map(item => Number(String(item && item.price !== undefined ? item.price : '').replace(/[^\d.]/g, '')))
		.filter(num => Number.isFinite(num) && num > 0);
	if (prices.includes(149000)) return 'vip_lifetime';
	if (prices.includes(19000)) return 'sinergi';
	if (prices.includes(29000)) return 'vip_bulanan';

	const amount = Number(String(amountRaw === undefined || amountRaw === null ? '' : amountRaw).replace(/[^\d.]/g, ''));
	if (amount === 149000) return 'vip_lifetime';
	if (amount === 19000) return 'sinergi';
	if (amount === 29000) return 'vip_bulanan';
	return null;
}

function isMissingTableError(error) {
	if (!error) return false;
	const code = String(error.code || '');
	const message = String(error.message || '');
	return code === '42P01' || code === 'PGRST205' || (/lynk_payments/i.test(message) && /(does not exist|schema cache|relation)/i.test(message));
}

async function findVipMemberByIdentities(identifiers) {
	for (const identifier of identifiers) {
		const { data, error } = await supabase
			.from('vip_members')
			.select('*')
			.eq('email', identifier)
			.maybeSingle();
		if (error) throw error;
		if (data) return data;
	}
	return null;
}

async function applyEntitlementToMember(member, entitlement, paidAt) {
	const currentPlan = String(member.plan_type || 'bulanan').toLowerCase();
	let updates = {};
	if (entitlement === 'vip_lifetime') {
		updates = {
			plan_type: 'sekali_bayar',
			payment_status: 'active',
			has_sinergi_unlock: true,
			amount_paid: 149000,
			max_profiles: 5,
			plan_expires_at: null
		};
	} else if (entitlement === 'vip_bulanan') {
		updates = {
			plan_type: currentPlan === 'sekali_bayar' ? 'sekali_bayar' : 'bulanan',
			payment_status: 'active',
			amount_paid: 29000,
			max_profiles: currentPlan === 'sekali_bayar' ? 5 : 2,
			plan_expires_at: currentPlan === 'sekali_bayar'
				? member.plan_expires_at || null
				: monthlyExpiryFrom(paidAt, member.plan_expires_at)
		};
	} else if (entitlement === 'sinergi') {
		updates = { has_sinergi_unlock: true };
	}

	if (Object.keys(updates).length === 0) return false;
	let { error } = await supabase
		.from('vip_members')
		.update(updates)
		.eq('email', member.email);
	if (error && /plan_expires_at/i.test(String(error.message || '')) && Object.prototype.hasOwnProperty.call(updates, 'plan_expires_at')) {
		const fallbackUpdates = { ...updates };
		delete fallbackUpdates.plan_expires_at;
		const retry = await supabase
			.from('vip_members')
			.update(fallbackUpdates)
			.eq('email', member.email);
		error = retry.error;
	}
	if (error) throw error;
	return true;
}

export default async function handler(req, res) {
	if (req.method === 'OPTIONS') return res.status(200).end();
	if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

	const secret = process.env.LYNK_WEBHOOK_SECRET || process.env.LYNK_MERCHANT_KEY;
	if (!secret) {
		return res.status(500).json({ error: 'LYNK_WEBHOOK_SECRET belum diset di environment Vercel.' });
	}

	const body = parseBody(req.body);
	if (!body || typeof body !== 'object') {
		return res.status(400).json({ error: 'Body webhook tidak valid' });
	}

	if (body.event !== 'payment.received') {
		return res.status(200).json({ success: true, received: true, ignored: true, reason: 'Event tidak diproses' });
	}

	const data = body.data || {};
	const md = data.message_data || {};
	const messageId = String(data.message_id || md.message_id || '').trim();
	const refId = String(md.refId || md.ref_id || '').trim();
	const amountRaw = md.totals && md.totals.grandTotal !== undefined ? md.totals.grandTotal : md.amount;
	if (!messageId || !refId || amountRaw === undefined || amountRaw === null) {
		return res.status(400).json({ error: 'Payload webhook tidak lengkap' });
	}

	const headers = req.headers || {};
	const receivedSignature = String(headers['x-lynk-signature'] || headers['X-Lynk-Signature'] || '').trim().toLowerCase();
	if (!receivedSignature) {
		return res.status(401).json({ error: 'Header X-Lynk-Signature tidak ditemukan' });
	}

	const signatureVariants = buildSignatureAmountVariants(md).map(amountVariant => sha256Hex(amountVariant + refId + messageId + secret));
	if (!signatureVariants.some(candidate => safeEqualHex(candidate, receivedSignature))) {
		return res.status(401).json({ error: 'Signature X-Lynk-Signature tidak valid' });
	}

	if (String(data.message_action || '').toUpperCase() !== 'SUCCESS') {
		return res.status(200).json({ success: true, received: true, ignored: true, reason: 'Transaksi belum sukses' });
	}

	const customer = md.customer || {};
	const items = Array.isArray(md.items) ? md.items : [];
	const entitlement = detectEntitlement(items, amountRaw);
	const numericAmount = Number(String(amountRaw).replace(/[^\d.]/g, '')) || 0;
	const paymentRow = {
		message_id: messageId,
		ref_id: refId,
		event: body.event,
		customer_email: customer.email ? String(customer.email).trim().toLowerCase() : null,
		customer_phone: customer.phone ? String(customer.phone).replace(/\D/g, '') || null : null,
		customer_name: customer.name ? String(customer.name).trim() : null,
		amount: numericAmount,
		entitlement,
		raw_payload: body,
		received_at: new Date().toISOString()
	};

	try {
		const { error: logError } = await supabase
			.from('lynk_payments')
			.upsert(paymentRow, { onConflict: 'message_id' });
		if (logError) {
			if (isMissingTableError(logError)) return res.status(500).json({ error: PAYMENT_TABLE_MIGRATION_ERROR });
			throw logError;
		}

		if (!entitlement) {
			return res.status(200).json({ success: true, received: true, applied: false, reason: 'Produk tidak dikenali' });
		}

		const identifiers = buildIdentityCandidates(customer.email, customer.phone);
		const member = await findVipMemberByIdentities(identifiers);
		let applied = false;
		if (member) {
			applied = await applyEntitlementToMember(member, entitlement, md.createdAt);
			const { error: claimError } = await supabase
				.from('lynk_payments')
				.update({ applied_at: new Date().toISOString(), applied_email: member.email })
				.eq('message_id', messageId);
			if (claimError) throw claimError;
		}

		return res.status(200).json({
			success: true,
			received: true,
			entitlement,
			applied,
			appliedTo: applied && member ? member.email : null
		});
	} catch (err) {
		return res.status(500).json({ error: err.message });
	}
}
