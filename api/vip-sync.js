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

function hashPin(pin) {
	return crypto.createHash('sha256').update(String(pin)).digest('hex');
}

function issueSyncToken(email) {
	const secret = process.env.JWT_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!secret) return null;
	return crypto
		.createHmac('sha256', secret)
		.update(`vip-sync-state:${String(email).toLowerCase()}`)
		.digest('hex');
}

function verifySyncToken(email, token) {
	const expected = issueSyncToken(email);
	if (!expected || !token) return false;
	const a = Buffer.from(String(token));
	const b = Buffer.from(expected);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sanitizeMember(member) {
	if (!member || typeof member !== 'object') return member;
	const { pin_hash, state_json, ...safe } = member;
	return safe;
}

function normalizeState(state) {
	if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
	if (!state.member || typeof state.member !== 'object' || Array.isArray(state.member)) return null;
	if (JSON.stringify(state).length > 512 * 1024) {
		const err = new Error('State VIP terlalu besar (maksimal 512 KB)');
		err.code = 'STATE_TOO_LARGE';
		throw err;
	}
	return state;
}

function isMissingStateColumn(error) {
	return Boolean(error && /state_json/i.test(String(error.message || '')));
}

const STATE_COLUMN_MIGRATION_ERROR = 'Kolom state_json belum ada di tabel vip_members. Jalankan migration SQL di docs/SETUP-SUPABASE-LYNK.md.';
const PAYMENT_TABLE_MIGRATION_ERROR = 'Tabel lynk_payments belum ada di Supabase. Jalankan migration SQL di docs/SETUP-SUPABASE-LYNK.md.';
const BULANAN_PERIOD_DAYS = 30;

function monthlyExpiryFrom(paidAtValue) {
	const paidAt = paidAtValue ? new Date(paidAtValue).getTime() : Date.now();
	const base = Number.isFinite(paidAt) ? paidAt : Date.now();
	return new Date(base + BULANAN_PERIOD_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

function isMissingPaymentTable(error) {
	if (!error) return false;
	const code = String(error.code || '');
	const message = String(error.message || '');
	return code === '42P01' || code === 'PGRST205' || (/lynk_payments/i.test(message) && /(does not exist|schema cache|relation)/i.test(message));
}

function buildIdentityCandidates(identifier) {
	const raw = String(identifier || '').trim().toLowerCase();
	const candidates = new Set();
	if (!raw) return [];
	candidates.add(raw);
	if (raw.includes('@')) return [...candidates];
	const digits = raw.replace(/\D/g, '');
	if (digits) {
		candidates.add(digits);
		if (digits.startsWith('0')) {
			candidates.add('62' + digits.slice(1));
			candidates.add(digits.slice(1));
		} else if (digits.startsWith('62')) {
			candidates.add('0' + digits.slice(2));
			candidates.add(digits.slice(2));
		} else if (digits.startsWith('8')) {
			candidates.add('0' + digits);
			candidates.add('62' + digits);
		}
	}
	return [...candidates];
}

async function findLynkPaymentClaims(identifier, options = {}) {
	const lenient = options.lenient !== false;
	const candidates = buildIdentityCandidates(identifier);
	if (candidates.length === 0) return [];
	try {
		const emailCandidates = candidates.filter(value => value.includes('@'));
		const phoneCandidates = candidates.filter(value => !value.includes('@'));
		const rows = [];
		if (emailCandidates.length > 0) {
			const { data, error } = await supabase
				.from('lynk_payments')
				.select('*')
				.in('customer_email', emailCandidates)
				.order('received_at', { ascending: false })
				.limit(20);
			if (error) throw error;
			if (Array.isArray(data)) rows.push(...data);
		}
		if (phoneCandidates.length > 0) {
			const { data, error } = await supabase
				.from('lynk_payments')
				.select('*')
				.in('customer_phone', phoneCandidates)
				.order('received_at', { ascending: false })
				.limit(20);
			if (error) throw error;
			if (Array.isArray(data)) rows.push(...data);
		}
		const seen = new Set();
		return rows
			.filter(row => {
				if (!row || !row.message_id || seen.has(row.message_id)) return false;
				seen.add(row.message_id);
				return true;
			})
			.sort((a, b) => new Date(b.received_at || 0).getTime() - new Date(a.received_at || 0).getTime());
	} catch (err) {
		if (lenient) return [];
		throw err;
	}
}

async function findVipMemberByIdentifier(identifier) {
	for (const candidate of buildIdentityCandidates(identifier)) {
		const { data, error } = await supabase
			.from('vip_members')
			.select('*')
			.eq('email', candidate)
			.maybeSingle();
		if (error) throw error;
		if (data) return data;
	}
	return null;
}

async function markPaymentClaimsApplied(claimIds, email) {
	const ids = (claimIds || []).filter(Boolean);
	if (ids.length === 0) return;
	try {
		await supabase
			.from('lynk_payments')
			.update({ applied_at: new Date().toISOString(), applied_email: email })
			.in('message_id', ids);
	} catch (e) {}
}

export default async function handler(req, res) {
	// Izinkan akses dari domain produksi primbon-two.vercel.app
	res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
	res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
	res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

	if (req.method === 'OPTIONS') return res.status(200).end();
	if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

	const { action, payload } = req.body || {};

	try {
		// 1. REGISTRASI MEMBER VIP BARU
		if (action === 'register') {
			const email = String(payload.email || '').trim().toLowerCase();
			const requestedPlanType = payload.planType === 'sekali_bayar' ? 'sekali_bayar' : 'bulanan';

			const claims = await findLynkPaymentClaims(email);
			const vipClaims = claims.filter(claim => claim.entitlement === 'vip_lifetime' || claim.entitlement === 'vip_bulanan');
			const sinergiClaims = claims.filter(claim => claim.entitlement === 'sinergi');
			const vipClaim = vipClaims[0] || null;
			const isPaidActive = Boolean(vipClaim);

			let planType = requestedPlanType;
			let amountPaid = 0;
			let hasSinergi = sinergiClaims.length > 0;
			let maxProfiles = requestedPlanType === 'sekali_bayar' ? 5 : 2;
			let paymentStatus = 'pending';
			let planExpiresAt = null;

			if (vipClaim) {
				paymentStatus = 'active';
				if (vipClaim.entitlement === 'vip_lifetime') {
					planType = 'sekali_bayar';
					amountPaid = 149000;
					hasSinergi = true;
					maxProfiles = 5;
					planExpiresAt = null;
				} else {
					planType = 'bulanan';
					amountPaid = 29000;
					maxProfiles = 2;
					planExpiresAt = monthlyExpiryFrom(vipClaim.received_at);
				}
			}

			const insertRow = {
				email,
				customer_name: payload.nama,
				pin_hash: hashPin(payload.pin),
				birth_date: payload.birthDateStr,
				anchor_mode: payload.anchorMode || 'tilawah',
				plan_type: planType,
				max_profiles: maxProfiles,
				has_sinergi_unlock: hasSinergi,
				amount_paid: amountPaid,
				payment_status: paymentStatus,
				plan_expires_at: planExpiresAt
			};
			let { data: member, error } = await supabase
				.from('vip_members')
				.insert(insertRow)
				.select()
				.single();

			if (error && /plan_expires_at/i.test(String(error.message || ''))) {
				const fallbackRow = { ...insertRow };
				delete fallbackRow.plan_expires_at;
				const retry = await supabase
					.from('vip_members')
					.insert(fallbackRow)
					.select()
					.single();
				member = retry.data;
				error = retry.error;
			}

			if (error) {
				if (error.code === '23505' || /duplicate key/i.test(String(error.message || ''))) {
					return res.status(409).json({ error: 'Email sudah terdaftar. Silakan login dengan PIN Anda.' });
				}
				throw error;
			}

			// Buat profil utama otomatis
			await supabase.from('member_profiles').insert({
				owner_email: email,
				nama: payload.nama,
				relasi: 'Pribadi',
				birth_date: payload.birthDateStr,
				anchor_mode: payload.anchorMode || 'tilawah'
			});

			if (vipClaims.length > 0 || sinergiClaims.length > 0) {
				const claimIds = [];
				if (vipClaim) claimIds.push(vipClaim.message_id);
				if (sinergiClaims.length > 0) claimIds.push(sinergiClaims[0].message_id);
				await markPaymentClaimsApplied(claimIds, email);
			}

			return res.status(200).json({
				success: true,
				member: sanitizeMember(member),
				state: null,
				syncToken: isPaidActive ? issueSyncToken(email) : null,
				paymentRequired: !isPaidActive,
				planType
			});
		}

		// 2. LOGIN MEMBER VIP
		if (action === 'login') {
			const email = String(payload.email || '').trim().toLowerCase();
			const { data: member, error } = await supabase
				.from('vip_members')
				.select('*')
				.eq('email', email)
				.eq('pin_hash', hashPin(payload.pin))
				.single();

			if (error || !member) {
				return res.status(401).json({ error: 'Email atau PIN tidak cocok' });
			}

			let activeMember = member;
			const rawPaymentStatus = String(member.payment_status || 'active').trim().toLowerCase();
			const paymentIsActive = ['active', 'lunas', 'paid', 'settled', 'success'].includes(rawPaymentStatus);
			if (!paymentIsActive) {
				const pendingClaims = await findLynkPaymentClaims(email);
				const vipClaim = pendingClaims.find(claim => claim.entitlement === 'vip_lifetime' || claim.entitlement === 'vip_bulanan');
				if (vipClaim) {
					const sinergiClaim = pendingClaims.find(claim => claim.entitlement === 'sinergi');
					const previousPlan = String(member.plan_type || 'bulanan').toLowerCase();
					const updates = vipClaim.entitlement === 'vip_lifetime'
						? { plan_type: 'sekali_bayar', payment_status: 'active', has_sinergi_unlock: true, amount_paid: 149000, max_profiles: 5, plan_expires_at: null }
						: {
							plan_type: previousPlan === 'sekali_bayar' ? 'sekali_bayar' : 'bulanan',
							payment_status: 'active',
							amount_paid: 29000,
							max_profiles: previousPlan === 'sekali_bayar' ? 5 : 2,
							plan_expires_at: previousPlan === 'sekali_bayar' ? member.plan_expires_at || null : monthlyExpiryFrom(vipClaim.received_at)
						};
					if (sinergiClaim) updates.has_sinergi_unlock = true;
					let updateAttempt = await supabase
						.from('vip_members')
						.update(updates)
						.eq('email', email)
						.select('*')
						.single();
					if (updateAttempt.error && /plan_expires_at/i.test(String(updateAttempt.error.message || '')) && Object.prototype.hasOwnProperty.call(updates, 'plan_expires_at')) {
						const fallbackUpdates = { ...updates };
						delete fallbackUpdates.plan_expires_at;
						updateAttempt = await supabase
							.from('vip_members')
							.update(fallbackUpdates)
							.eq('email', email)
							.select('*')
							.single();
					}
					const updatedMember = updateAttempt.data;
					const updateError = updateAttempt.error;
					if (updateError) throw updateError;
					if (updatedMember) activeMember = updatedMember;
					await markPaymentClaimsApplied([vipClaim.message_id, sinergiClaim ? sinergiClaim.message_id : null], email);
				} else {
					return res.status(403).json({
						error: 'Pembayaran belum diterima. Selesaikan pembayaran di Lynk.id lalu login kembali.',
						code: 'PAYMENT_PENDING',
						planType: member.plan_type || 'bulanan'
					});
				}
			}

			const planTypeNow = String(activeMember.plan_type || '').toLowerCase();
			const expiryTime = activeMember.plan_expires_at ? new Date(activeMember.plan_expires_at).getTime() : NaN;
			if (planTypeNow === 'bulanan' && Number.isFinite(expiryTime) && expiryTime <= Date.now()) {
				const expiredLabel = new Date(expiryTime).toLocaleDateString('id-ID', {
					day: '2-digit',
					month: 'long',
					year: 'numeric',
					timeZone: 'Asia/Jakarta'
				});
				return res.status(403).json({
					error: `Langganan bulanan sudah berakhir pada ${expiredLabel}. Silakan perpanjang 30 hari.`,
					code: 'SUBSCRIPTION_EXPIRED',
					planType: 'bulanan',
					expiredAt: activeMember.plan_expires_at
				});
			}

			const { data: profiles } = await supabase
				.from('member_profiles')
				.select('*')
				.eq('owner_email', email);

			const state = activeMember.state_json && typeof activeMember.state_json === 'object' && activeMember.state_json.member
				? activeMember.state_json
				: null;

			return res.status(200).json({
				success: true,
				member: sanitizeMember(activeMember),
				profiles: profiles || [],
				state,
				syncToken: issueSyncToken(email)
			});
		}

		// 3. SINKRONISASI STATE VIP KE SUPABASE
		if (action === 'save-state') {
			const email = String(payload && payload.email || '').trim().toLowerCase();
			if (!email || !verifySyncToken(email, payload && payload.token)) {
				return res.status(401).json({ error: 'Token sinkronisasi tidak valid. Silakan login ulang.' });
			}

			let state;
			try {
				state = normalizeState(payload.state);
			} catch (err) {
				if (err.code === 'STATE_TOO_LARGE') return res.status(413).json({ error: err.message });
				throw err;
			}
			if (!state) return res.status(400).json({ error: 'State VIP tidak valid' });

			const { data: updated, error } = await supabase
				.from('vip_members')
				.update({ state_json: state })
				.eq('email', email)
				.select('email')
				.maybeSingle();

			if (error) {
				if (isMissingStateColumn(error)) return res.status(500).json({ error: STATE_COLUMN_MIGRATION_ERROR });
				throw error;
			}
			if (!updated) return res.status(404).json({ error: 'Akun VIP tidak ditemukan' });

			return res.status(200).json({ success: true, savedAt: new Date().toISOString() });
		}

		// 4. AMBIL STATE VIP DARI SUPABASE
		if (action === 'load-state') {
			const email = String(payload && payload.email || '').trim().toLowerCase();
			if (!email || !verifySyncToken(email, payload && payload.token)) {
				return res.status(401).json({ error: 'Token sinkronisasi tidak valid. Silakan login ulang.' });
			}

			const { data, error } = await supabase
				.from('vip_members')
				.select('state_json')
				.eq('email', email)
				.maybeSingle();

			if (error) {
				if (isMissingStateColumn(error)) return res.status(500).json({ error: STATE_COLUMN_MIGRATION_ERROR });
				throw error;
			}
			if (!data) return res.status(404).json({ error: 'Akun VIP tidak ditemukan' });

			return res.status(200).json({
				success: true,
				state: data.state_json && typeof data.state_json === 'object' && data.state_json.member ? data.state_json : null
			});
		}

		// 5. CEK PEMBAYARAN SINERGI (PAY-PER-UNLOCK)
		if (action === 'check-sinergi') {
			const identifier = String(payload && payload.email || '').trim();
			if (!identifier) {
				return res.status(400).json({ error: 'Email/No. WhatsApp pembeli wajib diisi.' });
			}

			let claims;
			try {
				claims = await findLynkPaymentClaims(identifier, { lenient: false });
			} catch (err) {
				if (isMissingPaymentTable(err)) return res.status(500).json({ error: PAYMENT_TABLE_MIGRATION_ERROR });
				throw err;
			}

			const sinergiClaims = claims.filter(claim => claim && claim.entitlement === 'sinergi');
			const unlocked = sinergiClaims.length > 0;
			if (unlocked) {
				const member = await findVipMemberByIdentifier(identifier);
				if (member) {
					const { error } = await supabase
						.from('vip_members')
						.update({ has_sinergi_unlock: true })
						.eq('email', member.email);
					if (error) throw error;
					const unappliedIds = sinergiClaims.filter(claim => !claim.applied_at).map(claim => claim.message_id);
					if (unappliedIds.length > 0) await markPaymentClaimsApplied(unappliedIds, member.email);
				}
			}

			return res.status(200).json({ success: true, unlocked });
		}

		// 6. SIMPAN FEEDBACK PENGUNJUNG
		if (action === 'feedback') {
			const { error } = await supabase.from('user_feedbacks').insert({
				kategori: payload.kategori,
				nama: payload.nama || 'Pengunjung Anonim',
				pesan: payload.pesan
			});
			if (error) throw error;
			return res.status(200).json({ success: true });
		}

		return res.status(400).json({ error: 'Action tidak dikenali' });
	} catch (err) {
		return res.status(500).json({ error: err.message });
	}
}
