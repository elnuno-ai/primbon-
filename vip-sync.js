// Simpan sebagai: api/vip-sync.js
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function hashPin(pin) {
  return crypto.createHash('sha256').update(String(pin)).digest('hex');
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
      const isLifetime = payload.planType === 'sekali_bayar';

      const { data: member, error } = await supabase
        .from('vip_members')
        .upsert({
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
        }, { onConflict: 'email' })
        .select()
        .single();

      if (error) throw error;

      // Buat profil utama otomatis
      await supabase.from('member_profiles').insert({
        owner_email: email,
        nama: payload.nama,
        relasi: 'Pribadi',
        birth_date: payload.birthDateStr,
        anchor_mode: payload.anchorMode || 'tilawah'
      });

      return res.status(200).json({ success: true, member });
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

      return res.status(200).json({ success: true, member, profiles: profiles || [] });
    }

    // 3. SIMPAN FEEDBACK PENGUNJUNG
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

