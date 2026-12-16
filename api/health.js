// GET /api/health
// Diagnostik koneksi Supabase untuk project primbon.
// Penambahan baru: tidak mengubah /api/vip-sync yang sudah berjalan.
//
// Pemakaian:
//   GET /api/health                  -> cek env + baca tabel
//   GET /api/health?write=1          -> tambah uji INSERT ke user_feedbacks (opsional)

import { REQUIRED_ENV, missingEnv, normalizeSupabaseUrl, envDiagnostics, json } from './_lib/env.js';
import { supabaseBaseUrl, supabaseRest, supabaseHeaders } from './_lib/supabase.js';

const TABLES = ['vip_members', 'member_profiles', 'user_feedbacks'];

function hintForStatus(status, error) {
  const message = String(error || '');
  if (/Invalid path specified in request URL/i.test(message)) {
    return 'Path REST tidak valid. Biasanya SUPABASE_URL berisi "/rest/v1" atau garis miring berlebih. Gunakan https://<ref>.supabase.co saja.';
  }
  if (status === 401 || status === 403) {
    return 'Key ditolak. Pastikan memakai SERVICE ROLE KEY, bukan anon key.';
  }
  if (status === 404) {
    return 'Tabel tidak ditemukan. Jalankan migration SQL untuk membuat tabel.';
  }
  if (/does not exist/i.test(message) || /relation .* does not exist/i.test(message)) {
    return 'Relasi/tabel belum dibuat di schema public.';
  }
  return null;
}

async function probeTable(table) {
  try {
    const res = await supabaseRest(`${table}?select=*&limit=1`);
    if (res.ok) {
      return { table, status: res.status, ok: true, rows: Array.isArray(res.data) ? res.data.length : 0 };
    }
    return {
      table,
      status: res.status,
      ok: false,
      error: res.data && res.data.message ? res.data.message : res.data,
      hint: hintForStatus(res.status, res.data && res.data.message)
    };
  } catch (err) {
    return { table, status: 0, ok: false, error: err.message, hint: hintForStatus(0, err.message) };
  }
}

async function probeWrite() {
  try {
    const res = await supabaseRest('user_feedbacks', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: [
        {
          kategori: 'System Health Check',
          nama: 'Admin Diagnostics',
          pesan: `Ping /api/health ${new Date().toISOString()}`
        }
      ]
    });
    if (res.ok) {
      const id = Array.isArray(res.data) && res.data[0] ? res.data[0].id : null;
      return { ok: true, status: res.status, id };
    }
    return {
      ok: false,
      status: res.status,
      error: res.data && res.data.message ? res.data.message : res.data,
      hint: hintForStatus(res.status, res.data && res.data.message)
    };
  } catch (err) {
    return { ok: false, status: 0, error: err.message, hint: hintForStatus(0, err.message) };
  }
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return json(res, 405, { ok: false, error: 'method_not_allowed' });
  }

  const missing = missingEnv();
  const env = envDiagnostics();
  const url = process.env.SUPABASE_URL || '';
  const normalized = normalizeSupabaseUrl(url);
  const writeTest = String(req.query?.write || '') === '1';

  if (missing.length > 0) {
    return json(res, 200, {
      ok: true,
      configured: false,
      connected: false,
      mode: process.env.LICENSE_MODE || 'local',
      missing,
      required: REQUIRED_ENV,
      env,
      notes: 'Isi environment variable di Vercel, lalu Redeploy.'
    });
  }

  if (!/^https?:\/\//i.test(normalized)) {
    return json(res, 200, {
      ok: true,
      configured: true,
      connected: false,
      env,
      error: 'SUPABASE_URL tidak valid',
      hint: 'Harus berupa https://<project-ref>.supabase.co'
    });
  }

  const tables = [];
  for (const t of TABLES) {
    // eslint-disable-next-line no-await-in-loop
    tables.push(await probeTable(t));
  }

  const allTablesOk = tables.every((t) => t.ok);
  const write = writeTest ? await probeWrite() : null;
  const writeOk = write ? write.ok : null;

  const connected = allTablesOk && (write ? writeOk : true);
  const hints = [
    ...new Set(
      tables.filter((t) => t.hint).map((t) => t.hint).concat(write && write.hint ? [write.hint] : [])
    )
  ];

  let verdict = 'terhubung';
  if (!allTablesOk) verdict = 'env terpasang, tetapi tabel/izin bermasalah';
  else if (write && !writeOk) verdict = 'baca berhasil, tulis gagal';

  return json(res, 200, {
    ok: true,
    configured: true,
    connected,
    verdict,
    mode: process.env.LICENSE_MODE || 'local',
    supabase_host: normalized.replace(/^https?:\/\//i, ''),
    env,
    tables,
    write_test: write,
    hints,
    checked_at: new Date().toISOString()
  });
}
