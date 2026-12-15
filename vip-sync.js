import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { normalizeSupabaseUrl } from './_lib/env.js';

const supabase = createClient(
	normalizeSupabaseUrl(process.env.SUPABASE_URL || ''),
	process.env.SUPABASE_SERVICE_ROLE_KEY
);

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

const STATE_COLUMN_MIGRATION_ERROR = 'Kolom state_json belum ada di tabel vip_members. Jalankan migration SQL di docs/SYNC-VIP-SUPABASE.md.';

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
			const isLifetime = payload.planType === 'sekali_bayar';

			const { data: member, error } = await supabase
				.from('vip_members')
				.insert({
					email,
					customer_name: payload.nama,
					pin_hash: hashPin(payload.pin),
					birth_date: payload.birthDateStr,
					anchor_mode: payload.anchorMode || 'tilawah',
					plan_type: payload.planType || 'bulanan',
					max_profiles: isLifetime ? 5 : 2,
					has_sinergi_unlock: isLifetime,
					amount_paid: isLifetime ? 149000 : 29000,
					payment_status: 'active'
				})
				.select()
				.single();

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

			return res.status(200).json({
				success: true,
				member: sanitizeMember(member),
				state: null,
				syncToken: issueSyncToken(email)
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

			const { data: profiles } = await supabase
				.from('member_profiles')
				.select('*')
				.eq('owner_email', email);

			const state = member.state_json && typeof member.state_json === 'object' && member.state_json.member
				? member.state_json
				: null;

			return res.status(200).json({
				success: true,
				member: sanitizeMember(member),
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

		// 5. SIMPAN FEEDBACK PENGUNJUNG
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
