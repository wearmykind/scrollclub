// api/r2.js — Vercel serverless function (Node runtime).
//
// Fungsi 1 (action: 'presign'): browser minta "izin unggah sementara" ke sini, lalu mengunggah
//   gambar desain LANGSUNG ke Cloudflare R2. Kunci R2 tidak pernah dikirim ke browser.
// Fungsi 2 (action: 'migrate'): SEMENTARA — menyalin file lama dari Supabase Storage (bucket
//   "designs") ke R2, per batch kecil. Hanya Owner. Hapus bagian ini setelah migrasi selesai.
//
// WAJIB di-set di Vercel Project Settings > Environment Variables:
//   R2_ACCESS_KEY_ID        — dari Cloudflare R2 > Manage API Tokens (izin Object Read & Write, bucket wmk-designs)
//   R2_SECRET_ACCESS_KEY    — dari token yang sama (secret! jangan ditaruh di kode / dikirim ke klien)
//   SUPABASE_SERVICE_ROLE_KEY — sudah ada (dipakai api/create-user.js); di sini cuma dipakai action 'migrate'

import { createHmac, createHash, randomBytes } from 'node:crypto';

const SUPABASE_URL = 'https://eveaesxnuaynyjjwczmd.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImV2ZWFlc3hudWF5bnlqandjem1kIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc1NTUxNTQsImV4cCI6MjEwMzEzMTE1NH0.pxKxKAgvliR6axiYi52yl9awX8cWoyUFDcn9ZDTbt-E'; // kunci publik yang sama dengan di index.html
const R2_ACCOUNT_ID = '04ad05b30292b4c2602e8cffce812bb1';
const R2_BUCKET = 'wmk-designs';
const R2_HOST = `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
/* Alamat gambar yang disimpan di database: lewat domain Scroll Club sendiri (/img/...), diteruskan oleh
   vercel.json ke bucket R2. Alamat r2.dev langsung diblokir di beberapa jaringan Indonesia. */
const R2_PUBLIC_BASE = 'https://scrollclub.vercel.app/img';
const ALLOWED_EXT = new Set(['webp', 'png', 'jpg', 'jpeg', 'gif', 'avif']);
/* Asset Media: file asli foto, video & dokumen disimpan di awalan "assets/" */
const ASSET_EXT = new Set([...ALLOWED_EXT, 'mp4', 'mov', 'webm', 'm4v', 'pdf', 'xls', 'xlsx', 'csv', 'doc', 'docx', 'ppt', 'pptx', 'txt']);
const ASSET_KEY_RE = /^assets\/[0-9]{13}-[0-9a-f]{6}\.[a-z0-9]{2,5}$/;

export const config = { maxDuration: 30 };

/* ---------- AWS Signature V4 (query string / presigned URL), tanpa library ---------- */
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const sha256hex = (s) => createHash('sha256').update(s).digest('hex');

// Diekspor hanya supaya bisa diuji terhadap contoh resmi AWS.
export function signUrl({ method, host, path, accessKey, secret, region, expires = 300, date = new Date(), contentShaInQuery = false }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20261129T044500Z
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const canonicalUri = '/' + path.split('/').filter(Boolean).map(enc).join('/');
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  // Meniru library resmi AWS (S3RequestPresigner): hash isi ditaruh juga di query-string.
  if (contentShaInQuery) params['X-Amz-Content-Sha256'] = 'UNSIGNED-PAYLOAD';
  const canonicalQuery = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&');
  const canonicalRequest = [method, canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + secret, day), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function r2Url(method, key, expires = 300) {
  return signUrl({
    method,
    host: R2_HOST,
    path: `${R2_BUCKET}/${key}`,
    accessKey: process.env.R2_ACCESS_KEY_ID,
    secret: process.env.R2_SECRET_ACCESS_KEY,
    region: 'auto',
    expires,
    contentShaInQuery: true,
  });
}

/* ---------- Auth: pastikan yang memanggil user yang sedang login ---------- */
async function verifyUser(token) {
  if (!token) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
  });
  const j = await r.json().catch(() => null);
  return r.ok && j?.id ? j : null;
}

/* ---------- Handler ---------- */
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (!process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) {
    return res.status(500).json({ error: 'R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY belum di-set di Vercel Environment Variables' });
  }

  const body = req.body || {};
  const user = await verifyUser(body.callerToken);
  if (!user) return res.status(401).json({ error: 'Sesi tidak valid, coba login ulang' });

  try {
    /* --- 1) Izin unggah sementara untuk satu gambar baru --- */
    if (body.action === 'presign') {
      const ext = String(body.ext || 'webp').toLowerCase().replace(/[^a-z0-9]/g, '');
      const isAsset = body.prefix === 'assets';
      if (!(isAsset ? ASSET_EXT : ALLOWED_EXT).has(ext)) return res.status(400).json({ error: 'Format file tidak didukung' });
      const key = `${isAsset ? 'assets/' : ''}${Date.now()}-${randomBytes(3).toString('hex')}.${ext}`;
      return res.status(200).json({
        uploadUrl: r2Url('PUT', key, 300),
        publicUrl: `${R2_PUBLIC_BASE}/${key}`,
        key,
      });
    }

    /* --- 1b) Hapus file asli Asset Media (hanya kunci berawalan assets/) --- */
    if (body.action === 'delete') {
      const key = String(body.key || '');
      if (!ASSET_KEY_RE.test(key)) return res.status(400).json({ error: 'Kunci file tidak valid' });
      const del = await fetch(r2Url('DELETE', key, 60), { method: 'DELETE' });
      if (!del.ok && del.status !== 404) return res.status(502).json({ error: 'Hapus di R2 gagal: HTTP ' + del.status });
      return res.status(200).json({ ok: true });
    }

    /* --- 2) SEMENTARA: salin file lama Supabase -> R2 (per batch). Hanya Owner. --- */
    if (body.action === 'migrate') {
      const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!SERVICE_KEY) return res.status(500).json({ error: 'SUPABASE_SERVICE_ROLE_KEY belum di-set di Vercel' });

      const profRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=role`, {
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
      });
      const prof = await profRes.json().catch(() => null);
      if (!profRes.ok || prof?.[0]?.role !== 'owner') return res.status(403).json({ error: 'Hanya Owner yang boleh menjalankan migrasi' });

      const offset = Math.max(0, parseInt(body.offset, 10) || 0);
      const limit = Math.min(10, Math.max(1, parseInt(body.limit, 10) || 6));
      const listRes = await fetch(`${SUPABASE_URL}/storage/v1/object/list/designs`, {
        method: 'POST',
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefix: '', limit, offset, sortBy: { column: 'name', order: 'asc' } }),
      });
      const listed = await listRes.json().catch(() => null);
      if (!listRes.ok || !Array.isArray(listed)) return res.status(502).json({ error: 'Gagal membaca daftar file Supabase' });
      const names = listed.filter((o) => o.id).map((o) => o.name);

      const copyOne = async (name) => {
        const head = await fetch(r2Url('HEAD', name), { method: 'HEAD' });
        if (head.ok) return 'skip';
        if (head.status !== 404) throw new Error('cek R2: HTTP ' + head.status);
        const src = await fetch(`${SUPABASE_URL}/storage/v1/object/public/designs/${encodeURIComponent(name)}`);
        if (!src.ok) throw new Error('unduh Supabase: HTTP ' + src.status);
        const buf = Buffer.from(await src.arrayBuffer());
        const put = await fetch(r2Url('PUT', name), {
          method: 'PUT',
          headers: {
            'Content-Type': src.headers.get('content-type') || 'image/png',
            'Cache-Control': 'public, max-age=31536000, immutable',
          },
          body: buf,
        });
        if (!put.ok) throw new Error('unggah R2: HTTP ' + put.status);
        return 'ok';
      };

      let copied = 0, skipped = 0;
      const failed = [];
      let next = 0;
      const worker = async () => {
        while (next < names.length) {
          const name = names[next++];
          try {
            (await copyOne(name)) === 'ok' ? copied++ : skipped++;
          } catch (e) {
            failed.push({ name, error: e.message });
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);

      return res.status(200).json({ offset, got: names.length, copied, skipped, failed, done: names.length < limit });
    }

    return res.status(400).json({ error: 'action tidak dikenal' });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Terjadi kesalahan' });
  }
}
