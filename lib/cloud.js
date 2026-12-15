/**
 * โหมดคลาวด์: Neon (ฐานข้อมูล) + Vercel Blob (ไฟล์ภาพ/วิดีโอ)
 *
 * เปิดใช้อัตโนมัติเมื่อมีตัวแปรแวดล้อม
 *   DATABASE_URL           → เก็บข้อมูลใน Neon (PostgreSQL) แทน data/db.json
 *   BLOB_READ_WRITE_TOKEN  → เก็บไฟล์อัปโหลดใน Vercel Blob แทนโฟลเดอร์ uploads/
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL
 *                          → เก็บไฟล์ใน Cloudflare R2 (มาก่อน Vercel Blob ถ้าตั้งไว้ครบ)
 * ถ้าไม่มี ระบบทำงานแบบเดิมบนเครื่องแม่ข่าย (ไม่ต้องติดตั้งแพ็กเกจใดๆ)
 *
 * ข้อมูลทั้งระบบเก็บเป็น JSON ก้อนเดียวในตาราง app_state (ข้อมูลระบบนี้เล็ก — ไม่กี่ร้อย KB)
 * พร้อมเลขเวอร์ชันกันการเขียนทับกันเมื่อแก้จากหลายเครื่องพร้อมกัน
 */
'use strict';

function cfg(CONFIG, envKey, cfgKey) {
  return String(process.env[envKey] || (CONFIG && CONFIG[cfgKey]) || '').trim();
}

function createCloud(CONFIG) {
  const DATABASE_URL = cfg(CONFIG, 'DATABASE_URL', 'databaseUrl') || cfg(CONFIG, 'POSTGRES_URL', 'postgresUrl');
  // ปกติชื่อ BLOB_READ_WRITE_TOKEN แต่ถ้าตอนเชื่อม Blob store ตั้ง prefix เอง ชื่อจะเป็น <PREFIX>_READ_WRITE_TOKEN
  const BLOB_TOKEN = cfg(CONFIG, 'BLOB_READ_WRITE_TOKEN', 'blobToken') || (() => {
    const k = Object.keys(process.env).find(k => /_READ_WRITE_TOKEN$/.test(k) && /^vercel_blob_rw_/.test(process.env[k] || ''));
    return k ? String(process.env[k]).trim() : '';
  })();
  const R2 = {
    account: cfg(CONFIG, 'R2_ACCOUNT_ID', 'r2AccountId'),
    key: cfg(CONFIG, 'R2_ACCESS_KEY_ID', 'r2AccessKeyId'),
    secret: cfg(CONFIG, 'R2_SECRET_ACCESS_KEY', 'r2SecretAccessKey'),
    bucket: cfg(CONFIG, 'R2_BUCKET', 'r2Bucket'),
    publicUrl: cfg(CONFIG, 'R2_PUBLIC_URL', 'r2PublicUrl').replace(/\/+$/, ''),
    endpoint: cfg(CONFIG, 'R2_ENDPOINT', 'r2Endpoint').replace(/^https?:\/\//, '').replace(/\/+$/, ''),
  };
  const R2_ON = !!(R2.key && R2.secret && R2.bucket && R2.publicUrl && (R2.account || R2.endpoint));
  const R2_HOST = R2.endpoint || `${R2.account}.r2.cloudflarestorage.com`;
  const cloud = {
    dbMode: DATABASE_URL ? 'neon' : 'file',
    storage: R2_ON ? 'r2' : BLOB_TOKEN ? 'blob' : 'disk',
    hasBlobToken: !!BLOB_TOKEN,
    onVercel: !!process.env.VERCEL,
  };

  /* ---------------- Neon ---------------- */
  let _sql = null;
  function sql() {
    if (_sql) return _sql;
    let neon;
    try { ({ neon } = require('@neondatabase/serverless')); }
    catch { throw new Error('ไม่พบแพ็กเกจ @neondatabase/serverless — รัน npm install ก่อน'); }
    _sql = neon(DATABASE_URL);
    return _sql;
  }
  const q = (text, params = []) => sql().query(text, params);
  let tableReady = false;
  async function ensureTable() {
    if (tableReady) return;
    await q(`CREATE TABLE IF NOT EXISTS app_state (
      id integer PRIMARY KEY,
      data jsonb NOT NULL,
      version integer NOT NULL DEFAULT 1,
      updated_at timestamptz NOT NULL DEFAULT now())`);
    await q(`CREATE TABLE IF NOT EXISTS app_backup (
      id serial PRIMARY KEY,
      note text,
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now())`);
    tableReady = true;
  }
  cloud.dbVersion = async () => {
    await ensureTable();
    const r = await q('SELECT version FROM app_state WHERE id = 1');
    return r[0] ? Number(r[0].version) : 0;
  };
  cloud.dbLoad = async () => {
    await ensureTable();
    const r = await q('SELECT data, version FROM app_state WHERE id = 1');
    if (!r[0]) return null;
    const data = typeof r[0].data === 'string' ? JSON.parse(r[0].data) : r[0].data;
    return { data, version: Number(r[0].version) };
  };
  /** บันทึกเมื่อเวอร์ชันตรงกันเท่านั้น — คืนเวอร์ชันใหม่ หรือ null ถ้ามีคนอื่นบันทึกไปก่อน */
  cloud.dbSave = async (data, version) => {
    await ensureTable();
    const json = JSON.stringify(data);
    if (!version) {
      const r = await q(`INSERT INTO app_state (id, data, version) VALUES (1, $1::jsonb, 1)
                         ON CONFLICT (id) DO NOTHING RETURNING version`, [json]);
      return r[0] ? Number(r[0].version) : null;
    }
    const r = await q(`UPDATE app_state SET data = $1::jsonb, version = version + 1, updated_at = now()
                       WHERE id = 1 AND version = $2 RETURNING version`, [json, version]);
    return r[0] ? Number(r[0].version) : null;
  };
  /** เขียนทับโดยไม่สนเวอร์ชัน (ใช้ตอนกู้คืน/ย้ายข้อมูล) */
  cloud.dbForceSave = async (data) => {
    await ensureTable();
    const r = await q(`INSERT INTO app_state (id, data, version) VALUES (1, $1::jsonb, 1)
                       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, version = app_state.version + 1, updated_at = now()
                       RETURNING version`, [JSON.stringify(data)]);
    return Number(r[0].version);
  };
  cloud.dbBackup = async (data, note) => {
    await ensureTable();
    await q('INSERT INTO app_backup (note, data) VALUES ($1, $2::jsonb)', [String(note || ''), JSON.stringify(data)]);
    // เก็บไว้ 20 ชุดล่าสุด
    await q("DELETE FROM app_backup WHERE note IS DISTINCT FROM 'auto-daily' AND id NOT IN (SELECT id FROM app_backup WHERE note IS DISTINCT FROM 'auto-daily' ORDER BY id DESC LIMIT 20)");
  };
  /* ---------- สำรองข้อมูลอัตโนมัติรายวัน: เก็บไว้ชุดเดียว เขียนทับชุดเดิมทุกครั้ง ---------- */
  cloud.dbAutoBackupSave = async (data) => {
    await ensureTable();
    const r = await q(`WITH del AS (DELETE FROM app_backup WHERE note = 'auto-daily')
                       INSERT INTO app_backup (note, data) VALUES ('auto-daily', $1::jsonb)
                       RETURNING created_at, octet_length(data::text) AS size`, [JSON.stringify(data)]);
    return { at: new Date(r[0].created_at).toISOString(), size: Number(r[0].size) };
  };
  cloud.dbAutoBackupInfo = async () => {
    await ensureTable();
    const r = await q(`SELECT created_at, octet_length(data::text) AS size FROM app_backup WHERE note = 'auto-daily' ORDER BY id DESC LIMIT 1`);
    return r[0] ? { at: new Date(r[0].created_at).toISOString(), size: Number(r[0].size) } : null;
  };
  cloud.dbAutoBackupLoad = async () => {
    await ensureTable();
    const r = await q(`SELECT data FROM app_backup WHERE note = 'auto-daily' ORDER BY id DESC LIMIT 1`);
    if (!r[0]) return null;
    return typeof r[0].data === 'string' ? JSON.parse(r[0].data) : r[0].data;
  };

  /* ---------------- Vercel Blob ---------------- */
  function blobLib() {
    try { return require('@vercel/blob'); }
    catch { throw new Error('ไม่พบแพ็กเกจ @vercel/blob — รัน npm install ก่อน'); }
  }
  cloud.blobPut = async (pathname, body, contentType) => {
    const { put } = blobLib();
    try {
      const r = await put(pathname, body, { access: 'public', contentType, token: BLOB_TOKEN, addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 31536000 });
      return r.url;
    } catch (e) {
      if (/private store|private access/i.test(e.message)) {
        const err = new Error('Blob store นี้ตั้งเป็น Private ภาพจะเปิดจากภายนอกไม่ได้ — สร้าง Blob store ใหม่แบบ Public แล้วใส่ BLOB_READ_WRITE_TOKEN ของ store ใหม่แทน จากนั้น Redeploy');
        err.status = 400; throw err;
      }
      if (/suspended|blocked/i.test(e.message)) {
        const err = new Error('Vercel Blob ถูกระงับชั่วคราวเพราะใช้งานเกินโควตาแผนฟรี (Hobby) — อัปโหลด/แสดงภาพไม่ได้จนกว่าโควตาจะรีเซ็ต หรืออัปเกรดเป็น Pro / ย้ายที่เก็บไฟล์');
        err.status = 503; throw err;
      }
      throw e;
    }
  };
  cloud.blobDel = async (url) => {
    const { del } = blobLib();
    await del(url, { token: BLOB_TOKEN });
  };
  /* ---------------- Cloudflare R2 (S3 API) ---------------- */
  const S3 = require('./s3sign');
  const r2Key = pathname => String(pathname).replace(/^\/+/, '');
  const r2Err = async (r, what) => {
    const t = await r.text().catch(() => '');
    const code = (t.match(/<Code>([^<]+)/) || [])[1] || ('HTTP ' + r.status);
    const e = new Error(`${what} ใน Cloudflare R2 ไม่สำเร็จ (${code}) — ตรวจค่า R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET`);
    e.status = 502; return e;
  };
  cloud.r2Put = async (pathname, body, contentType) => {
    const key = r2Key(pathname);
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const { url, headers } = S3.signRequest({ method: 'PUT', host: R2_HOST, path: `/${R2.bucket}/${key}`, body: buf, accessKey: R2.key, secretKey: R2.secret,
      headers: { 'content-type': contentType || 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' } });
    const r = await fetch(url, { method: 'PUT', headers, body: buf });
    if (!r.ok) throw await r2Err(r, 'อัปโหลดไฟล์');
    return `${R2.publicUrl}/${key}`;
  };
  cloud.r2Del = async (url) => {
    if (!cloud.isR2Url(url)) return;
    const key = decodeURIComponent(String(url).slice(R2.publicUrl.length + 1).split(/[?#]/)[0]);
    const { url: u, headers } = S3.signRequest({ method: 'DELETE', host: R2_HOST, path: `/${R2.bucket}/${key}`, body: '', accessKey: R2.key, secretKey: R2.secret });
    const r = await fetch(u, { method: 'DELETE', headers });
    if (!r.ok && r.status !== 404) throw await r2Err(r, 'ลบไฟล์');
  };
  /** ลิงก์ให้เบราว์เซอร์อัปโหลดไฟล์ใหญ่ตรงไป R2 (ต้องตั้ง CORS ของ bucket ให้รับ PUT) */
  cloud.r2Presign = (pathname, expires = 900) => {
    const key = r2Key(pathname);
    return { uploadUrl: S3.presignUrl({ method: 'PUT', host: R2_HOST, path: `/${R2.bucket}/${key}`, expires, accessKey: R2.key, secretKey: R2.secret }), url: `${R2.publicUrl}/${key}` };
  };
  cloud.isR2Url = u => !!(R2.publicUrl && String(u || '').startsWith(R2.publicUrl + '/'));
  cloud.r2PublicUrl = R2.publicUrl;
  /* ---------- ที่เก็บไฟล์ที่ใช้งานอยู่ (R2 ก่อน แล้วจึง Blob) ---------- */
  cloud.filePut = (pathname, body, contentType) => (R2_ON ? cloud.r2Put(pathname, body, contentType) : cloud.blobPut(pathname, body, contentType));
  cloud.fileDel = async (url) => {
    if (cloud.isR2Url(url)) { if (R2_ON) return cloud.r2Del(url); return; }
    if (cloud.isBlobUrl(url) && BLOB_TOKEN) return cloud.blobDel(url);
  };
  cloud.isCloudUrl = u => cloud.isR2Url(u) || cloud.isBlobUrl(u);
  cloud.isBlobUrl = u => /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\//i.test(String(u || ''));
  /** ขั้นตอนอัปโหลดตรงจากเบราว์เซอร์ (ไฟล์ใหญ่กว่า 4 MB) */
  cloud.handleClientUpload = async (req, body, { authorize, maxBytes, allowedContentTypes }) => {
    let handleUpload;
    try { ({ handleUpload } = require('@vercel/blob/client')); }
    catch { throw new Error('ไม่พบแพ็กเกจ @vercel/blob — รัน npm install ก่อน'); }
    return handleUpload({
      body, request: req, token: BLOB_TOKEN,
      onBeforeGenerateToken: async (pathname) => {
        authorize(pathname);
        return { allowedContentTypes, maximumSizeInBytes: maxBytes, addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 31536000 };
      },
      // เบราว์เซอร์จะแจ้งลงทะเบียนไฟล์เองหลังอัปโหลดเสร็จ จึงไม่ต้องทำอะไรตรงนี้
      onUploadCompleted: async () => {},
    });
  };

  return cloud;
}

module.exports = { createCloud };
