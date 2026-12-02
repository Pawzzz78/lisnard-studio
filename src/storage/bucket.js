/**
 * Bucket S3 (Railway Storage Buckets, ou tout stockage compatible S3) pour les fichiers des interviews : signature AWS SigV4 maison
 * (node:crypto, sans dépendance), requêtes PUT / HEAD / DELETE / LIST, et liens signés temporaires que ffmpeg et le navigateur lisent
 * directement (avec Range, donc seulement le passage utile).
 *
 * Variables : S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_REGION (défaut « auto »), S3_PATH_STYLE (on / off,
 * off par défaut : adresse virtual-hosted, https://<bucket>.<hôte>/<clé>). Sans S3_BUCKET, tout reste sur le volume comme avant.
 */
import crypto from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

export function bucketConfig(env = process.env) {
  const bucket = String(env.S3_BUCKET ?? '').trim();
  const endpoint = String(env.S3_ENDPOINT ?? '').trim().replace(/\/+$/, '');
  if (!bucket || !endpoint || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY) return null;
  return {
    bucket,
    endpoint: /^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`,
    region: String(env.S3_REGION ?? '').trim() || 'auto',
    accessKeyId: String(env.S3_ACCESS_KEY_ID).trim(),
    secretAccessKey: String(env.S3_SECRET_ACCESS_KEY).trim(),
    pathStyle: /^(on|true|1|oui|path)$/i.test(String(env.S3_PATH_STYLE ?? '')),
  };
}
export const bucketEnabled = () => bucketConfig() !== null;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
/** Encodage RFC 3986 exigé par SigV4 (le « / » d'une clé est gardé dans le chemin). */
const enc = (s, keepSlash = false) => {
  const out = encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? out.replace(/%2F/g, '/') : out;
};
const amzDate = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

/** Adresse d'un objet (ou du bucket si `key` est vide) : { url, host, path }. */
export function objectUrl(cfg, key = '') {
  const u = new URL(cfg.endpoint);
  const k = key ? `/${enc(key, true)}` : '/';
  if (cfg.pathStyle) return { host: u.host, path: `/${enc(cfg.bucket)}${key ? k : ''}`, origin: `${u.protocol}//${u.host}` };
  const host = `${cfg.bucket}.${u.host}`;
  return { host, path: k, origin: `${u.protocol}//${host}` };
}

const canonicalQuery = (q) =>
  Object.entries(q)
    .map(([k, v]) => [enc(k), enc(String(v))])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

function signingKey(cfg, day) {
  return hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, day), cfg.region), 's3'), 'aws4_request');
}

/**
 * Signature SigV4. `headers` : en minuscules, host compris. Renvoie { signature, signedHeaders, scope }.
 * Fonction pure (date fournie) : testée avec les exemples de la documentation AWS.
 */
export function sign(cfg, { method, path, query = {}, headers, payloadHash, date }) {
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);
  const scope = `${day}/${cfg.region}/s3/aws4_request`;
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const signedHeaders = names.join(';');
  const canonical = [method, path, canonicalQuery(query), names.map((h) => `${h}:${lower[h]}\n`).join(''), signedHeaders, payloadHash].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n');
  return { signature: crypto.createHmac('sha256', signingKey(cfg, day)).update(toSign).digest('hex'), signedHeaders, scope, stamp };
}

/** Lien GET signé, valable `expiresS` secondes (ffmpeg, navigateur). */
export function presignGet(cfg, key, { expiresS = 12 * 3600, date = new Date() } = {}) {
  const { host, path, origin } = objectUrl(cfg, key);
  const stamp = amzDate(date);
  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKeyId}/${stamp.slice(0, 8)}/${cfg.region}/s3/aws4_request`,
    'X-Amz-Date': stamp,
    'X-Amz-Expires': String(Math.max(1, Math.min(7 * 24 * 3600, Math.round(expiresS)))),
    'X-Amz-SignedHeaders': 'host',
  };
  const { signature } = sign(cfg, { method: 'GET', path, query, headers: { host }, payloadHash: 'UNSIGNED-PAYLOAD', date });
  return `${origin}${path}?${canonicalQuery({ ...query, 'X-Amz-Signature': signature })}`;
}

/** Requête signée (en-têtes). `body` : Buffer, chaîne ou flux (alors `size` obligatoire, contenu non signé). */
async function request(cfg, method, key, { query = {}, body = null, size = null, headers = {}, timeoutMs = 60_000, fetchImpl = fetch } = {}) {
  const { host, path, origin } = objectUrl(cfg, key);
  const streamed = body && typeof body.pipe === 'function';
  const payloadHash = body == null ? EMPTY_SHA256 : streamed ? 'UNSIGNED-PAYLOAD' : sha256(body);
  const date = new Date();
  const all = { ...headers, host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate(date) };
  if (body != null) all['content-length'] = String(streamed ? size : Buffer.byteLength(body));
  const { signature, signedHeaders, scope } = sign(cfg, { method, path, query, headers: all, payloadHash, date });
  const send = { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
  delete send.host;
  const qs = canonicalQuery(query);
  const res = await fetchImpl(`${origin}${path}${qs ? `?${qs}` : ''}`, {
    method,
    headers: send,
    body: body ?? undefined,
    ...(streamed ? { duplex: 'half' } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res;
}

async function check(res, what) {
  if (res.ok) return res;
  const text = await res.text().catch(() => '');
  const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
  throw Object.assign(new Error(`Bucket : ${what} refusé (${res.status}${code ? ` ${code}` : ''}).`), { status: res.status, code });
}

/** Envoie un fichier local (envoi d'un seul tenant, jusqu'à 5 Go). Renvoie la taille envoyée. */
export async function putFile(cfg, key, file, { contentType = 'application/octet-stream', fetchImpl } = {}) {
  const { size } = await fs.stat(file);
  // a fast link moves ~0.5 GB in well under a minute; allow a slow one 1 s per MB, at least 5 min
  const timeoutMs = Math.max(5 * 60_000, Math.round(size / 1e6) * 1000);
  const res = await request(cfg, 'PUT', key, { body: createReadStream(file), size, headers: { 'content-type': contentType }, timeoutMs, fetchImpl });
  await check(res, `envoi de ${key}`);
  return size;
}

/** Taille et date d'un objet { size, modified (ms) }, ou null s'il n'existe pas. */
export async function statObject(cfg, key, { fetchImpl } = {}) {
  const res = await request(cfg, 'HEAD', key, { fetchImpl });
  if (res.status === 404) return null;
  await check(res, `lecture de ${key}`);
  const modified = Date.parse(res.headers.get('last-modified') ?? '');
  return { size: Number(res.headers.get('content-length')), modified: Number.isFinite(modified) ? modified : null };
}

/** Taille d'un objet, ou null s'il n'existe pas. */
export async function headObject(cfg, key, opts) {
  return (await statObject(cfg, key, opts))?.size ?? null;
}

/** Supprime un objet (sans erreur s'il n'existe pas). */
export async function deleteObject(cfg, key, { fetchImpl } = {}) {
  const res = await request(cfg, 'DELETE', key, { fetchImpl });
  if (res.status === 404) return;
  await check(res, `suppression de ${key}`);
}

/** Liste des objets sous un préfixe : [{ key, size, modified (ms) }]. */
export async function listObjects(cfg, prefix, { fetchImpl } = {}) {
  const out = [];
  let token = null;
  do {
    const query = { 'list-type': '2', prefix, ...(token ? { 'continuation-token': token } : {}) };
    const res = await check(await request(cfg, 'GET', '', { query, fetchImpl }), 'liste des fichiers');
    const xml = await res.text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = /<Key>([^<]*)<\/Key>/.exec(m[1])?.[1];
      const modified = Date.parse(/<LastModified>([^<]+)<\/LastModified>/.exec(m[1])?.[1] ?? '');
      if (key) out.push({ key: unxml(key), size: Number(/<Size>(\d+)<\/Size>/.exec(m[1])?.[1] ?? 0), modified: Number.isFinite(modified) ? modified : null });
    }
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? unxml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '') || null : null;
  } while (token);
  return out;
}
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
