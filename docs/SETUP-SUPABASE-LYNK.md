# Setup Supabase, Sync VIP & Pembayaran Lynk.id

## 1. Migration SQL Supabase (wajib)

Jalankan di Supabase → SQL Editor:

```sql
-- State VIP + kolom sinkronisasi + masa aktif bulanan
alter table public.vip_members
  add column if not exists state_json jsonb not null default '{}'::jsonb;
alter table public.vip_members
  add column if not exists plan_expires_at timestamptz;

-- Opsional: beri masa aktif 30 hari untuk akun bulanan aktif lama yang belum punya expiry
-- update public.vip_members
-- set plan_expires_at = now() + interval '30 days'
-- where plan_type = 'bulanan' and payment_status = 'active' and plan_expires_at is null;

-- Log pembayaran Lynk + klaim pembayaran sebelum akun dibuat
create table if not exists public.lynk_payments (
  message_id text primary key,
  ref_id text,
  event text,
  customer_email text,
  customer_phone text,
  customer_name text,
  amount bigint,
  entitlement text,          -- 'vip_bulanan' | 'vip_lifetime' | 'sinergi' | null
  raw_payload jsonb,
  received_at timestamptz not null default now(),
  applied_at timestamptz,
  applied_email text
);

create index if not exists lynk_payments_email_idx on public.lynk_payments (lower(customer_email));
create index if not exists lynk_payments_phone_idx on public.lynk_payments (customer_phone);

alter table public.lynk_payments enable row level security;
```

Tidak perlu policy RLS: endpoint Vercel memakai `SUPABASE_SERVICE_ROLE_KEY`.

## 2. Environment Variables Vercel

```
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service_role secret key>
LYNK_WEBHOOK_SECRET=<merchant key / webhook secret dari dashboard Lynk.id>
JWT_SECRET=<opsional; fallback ke service role key>
ALLOWED_ORIGIN=https://primbon-two.vercel.app
```

`SUPABASE_URL` harus basis URL saja (tanpa `/rest/v1` dan tanpa slash di akhir). Kode juga menormalkan URL otomatis.

`SUPABASE_SERVICE_ROLE_KEY` bisa memakai **secret key baru** (`sb_secret_...`) maupun legacy `service_role` JWT (`eyJ...`). Kode sudah menangani keduanya (secret key baru hanya dikirim lewat header `apikey`, bukan `Authorization: Bearer`).

Jika `/api/health` masih menampilkan `permission denied for table ...`, pastikan grant tabel untuk `service_role` di Supabase:

```sql
grant usage on schema public to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;
```

## 3. Struktur file

```
index.html
package.json
api/health.js
api/vip-sync.js
api/lynk-webhook.js
api/_lib/env.js
api/_lib/supabase.js
docs/SETUP-SUPABASE-LYNK.md
tests/health.test.mjs
tests/health.connected.test.mjs
```

Semua file `api/` harus ada di root repo sejajar dengan `index.html`. Tidak ada build step (`npm run build` tidak diperlukan); Framework Preset Vercel `Other`, Build Command dikosongkan.

## 4. Endpoint & webhook

- `GET /api/health` → cek env + koneksi 4 tabel (`vip_members`, `member_profiles`, `user_feedbacks`, `lynk_payments`).
- `POST /api/vip-sync` action:
  - `register`, `login`, `save-state`, `load-state`, `check-sinergi`, `feedback`.
- `POST /api/lynk-webhook`:
  - Daftarkan URL `https://<domain-produksi>/api/lynk-webhook` di dashboard Lynk.id.
  - Merchant key muncul setelah webhook URL disimpan → simpan ke `LYNK_WEBHOOK_SECRET`.
  - Verifikasi `X-Lynk-Signature = sha256(grandTotal + refId + message_id + merchantKey)` (timing-safe).
  - Event `payment.received` dengan `message_action = SUCCESS`.
  - Deteksi produk: 29.000 → `vip_bulanan`, 149.000 → `vip_lifetime`, 19.000 → `sinergi`.
  - Mencocokkan akun berdasarkan email atau nomor WA (`08...`/`628...`), menyimpan pembayaran di `lynk_payments` (idempotent per `message_id`), dan menerapkan klaim saat register bila user bayar lebih dulu.

Link checkout Lynk:

| Paket | Harga | Link |
|---|---|---|
| Bulanan | Rp 29.000 | https://lynk.id/dgtaliz/qv1wvoj5yjqk/checkout |
| Lifetime | Rp 149.000 | https://lynk.id/dgtaliz/elnml1ln49l4/checkout |
| Sinergi | Rp 19.000 | https://lynk.id/dgtaliz/5dlednrnxx8r/checkout |

## 5. Alur pembayaran

1. Register di aplikasi → akun dibuat dengan status `pending` → link checkout Lynk terbuka sesuai paket.
2. Setelah bayar, webhook mengubah `payment_status` menjadi `active` (dan `has_sinergi_unlock` untuk lifetime/sinergi).
   - **Bulanan:** mengisi `plan_expires_at = waktu bayar + 30 hari`; pembayaran berikutnya memperpanjang 30 hari dari expiry yang masih aktif (atau dari waktu bayar jika sudah lewat).
   - **Lifetime:** `plan_expires_at = null`, `has_sinergi_unlock = true`.
3. User login dengan email/WA + PIN → akun aktif; jika bayar lebih dulu baru daftar, klaim di `lynk_payments` otomatis diterapkan.
   - Jika `plan_type = 'bulanan'` dan `plan_expires_at` sudah lewat, login ditolak dengan kode `SUBSCRIPTION_EXPIRED` dan user diarahkan memperpanjang lewat tombol **Perpanjang Langganan Bulanan (Rp 29.000)** / **Perpanjang 30 Hari**.
   - Akun bulanan lama tanpa `plan_expires_at` tetap bisa login (dianggap tanpa expiry sampai diperpanjang).
4. Sinergi Rp 19.000: isi email/WA di modal 4 Dimensi → bayar → klik **Cek Akses**.
   - Produk Lynk yang terdeteksi: judul mengandung `bulanan/monthly/langganan/perpanjangan/member vip` (Rp 29.000), `lifetime/sekali bayar` (Rp 149.000), atau `sinergi` (Rp 19.000).

## 6. Sync state VIP

- Local-first: perubahan disimpan di `localStorage` lalu di-debounce ±1,2 detik ke `save-state`.
- Token sinkronisasi HMAC dikembalikan saat `register`/`login` yang aktif (tidak menyimpan PIN di client).
- Saat login/buka aplikasi, `load-state` memulihkan check-in, goal, misi, notes, lingkar keluarga, dan personality.
- Akun demo/lokal tanpa token tetap berjalan lokal.

## 7. Deploy checklist

- Push semua file di atas ke GitHub branch yang terhubung ke Vercel (bukan hanya `index.html`).
- Pastikan Vercel → Deployments memakai commit terbaru dan Root Directory = root repo.
- Cek `GET https://<domain>/api/health` → `connected: true`, `tables` semuanya `ok: true`.
- Daftarkan webhook URL di Lynk.id lalu simpan merchant key ke env Vercel.
