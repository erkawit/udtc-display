/**
 * ลงลายมือชื่อคำขอแบบ AWS Signature V4 (ใช้กับ Cloudflare R2 / S3) โดยไม่ต้องติดตั้งแพ็กเกจเพิ่ม
 */
'use strict';
const crypto = require('crypto');

const sha256 = d => crypto.createHash('sha256').update(d).digest('hex');
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = p => p.split('/').map(enc).join('/');
const amzDate = (d = new Date()) => d.toISOString().replace(/[:-]|\.\d{3}/g, '');

function signingKey(secret, date, region, service) {
  return hmac(hmac(hmac(hmac('AWS4' + secret, date), region), service), 'aws4_request');
}
function canonQuery(q) {
  return Object.keys(q).sort().map(k => `${enc(k)}=${enc(String(q[k]))}`).join('&');
}

/** หัวข้อสำหรับคำขอที่ลงลายมือชื่อแล้ว — คืน { url, headers } */
function signRequest({ method, host, path, query = {}, headers = {}, body = '', accessKey, secretKey, region = 'auto', service = 's3', now }) {
  const t = amzDate(now), date = t.slice(0, 8);
  const payloadHash = body === null ? 'UNSIGNED-PAYLOAD' : sha256(body);
  const h = { host, 'x-amz-date': t, 'x-amz-content-sha256': payloadHash };
  for (const k of Object.keys(headers)) h[k.toLowerCase()] = String(headers[k]).trim();
  const names = Object.keys(h).sort();
  const canon = [method, encPath(path), canonQuery(query), names.map(k => `${k}:${h[k]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', t, scope, sha256(canon)].join('\n');
  const sig = hmac(signingKey(secretKey, date, region, service), sts).toString('hex');
  h.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
  delete h.host;
  const qs = canonQuery(query);
  return { url: `https://${host}${encPath(path)}${qs ? '?' + qs : ''}`, headers: h };
}

/** ลิงก์ที่ลงลายมือชื่อไว้ล่วงหน้า (ให้เบราว์เซอร์ PUT ไฟล์ตรงไปยังที่เก็บ) */
function presignUrl({ method = 'PUT', host, path, expires = 900, accessKey, secretKey, region = 'auto', service = 's3', now }) {
  const t = amzDate(now), date = t.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const q = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${accessKey}/${scope}`, 'X-Amz-Date': t, 'X-Amz-Expires': expires, 'X-Amz-SignedHeaders': 'host' };
  const canon = [method, encPath(path), canonQuery(q), `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sts = ['AWS4-HMAC-SHA256', t, scope, sha256(canon)].join('\n');
  q['X-Amz-Signature'] = hmac(signingKey(secretKey, date, region, service), sts).toString('hex');
  return `https://${host}${encPath(path)}?${canonQuery(q)}`;
}

module.exports = { signRequest, presignUrl };
