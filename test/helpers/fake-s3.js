// Faux S3 local pour les tests : vérifie chaque signature (en-têtes ou lien signé), gère Range, la liste v2 et Last-Modified.
import http from 'node:http';
import { bucketConfig, sign } from '../../src/storage/bucket.js';

export const KEYS = { S3_BUCKET: 'videos-test', S3_ACCESS_KEY_ID: 'AKTEST', S3_SECRET_ACCESS_KEY: 'secret/test+key', S3_REGION: 'auto', S3_PATH_STYLE: 'on' };

const amz = (a) => new Date(`${a.slice(0, 4)}-${a.slice(4, 6)}-${a.slice(6, 8)}T${a.slice(9, 11)}:${a.slice(11, 13)}:${a.slice(13, 15)}Z`);

/** Recomputes the signature of a received request with the same parameters: catches a header changed or dropped on the way. */
function verify(req, cfg, url, payloadHash) {
  const q = Object.fromEntries(url.searchParams);
  if (q['X-Amz-Signature']) {
    const { 'X-Amz-Signature': got, ...rest } = q;
    const date = amz(rest['X-Amz-Date']);
    if (Date.now() > date.getTime() + Number(rest['X-Amz-Expires']) * 1000) return false;
    return sign(cfg, { method: 'GET', path: url.pathname, query: rest, headers: { host: req.headers.host }, payloadHash: 'UNSIGNED-PAYLOAD', date }).signature === got;
  }
  const auth = /Credential=[^/]+\/(\d{8})\/[^,]+, SignedHeaders=([^,]+), Signature=([0-9a-f]+)/.exec(req.headers.authorization ?? '');
  if (!auth) return false;
  const headers = Object.fromEntries(auth[2].split(';').map((h) => [h, req.headers[h]]));
  if (Object.values(headers).some((v) => v == null)) return false;
  return sign(cfg, { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, payloadHash, date: amz(req.headers['x-amz-date']) }).signature === auth[3];
}

/**
 * Démarre le faux S3 : { server, objects (Map clé → { body, modified }), log, cfg, env }.
 * `env` : variables S3_* à mettre dans process.env pour que le site l'utilise.
 */
export async function startFakeS3() {
  const objects = new Map();
  const log = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, `http://${req.headers.host}`);
    const cfg = bucketConfig({ ...KEYS, S3_ENDPOINT: `http://${req.headers.host}` });
    const prefix = `/${KEYS.S3_BUCKET}`;
    const key = decodeURIComponent(url.pathname.slice(prefix.length + 1));
    log.push(`${req.method} ${key || '(liste)'}${req.headers.range ? ` ${req.headers.range}` : ''}`);
    if (!url.pathname.startsWith(prefix) || !verify(req, cfg, url, req.headers['x-amz-content-sha256'])) {
      res.writeHead(403, { 'Content-Type': 'application/xml' }).end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
      return;
    }
    if (req.method === 'PUT') {
      if (Number(req.headers['content-length']) !== body.length) return res.writeHead(400).end();
      objects.set(key, { body, modified: Date.now() });
      return res.writeHead(200).end();
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      return res.writeHead(204).end();
    }
    if (req.method === 'GET' && !key) {
      const items = [...objects].filter(([k]) => k.startsWith(url.searchParams.get('prefix') ?? ''));
      const xml = items.map(([k, o]) => `<Contents><Key>${k}</Key><LastModified>${new Date(o.modified).toISOString()}</LastModified><Size>${o.body.length}</Size></Contents>`).join('');
      return res.writeHead(200, { 'Content-Type': 'application/xml' }).end(`<ListBucketResult><IsTruncated>false</IsTruncated>${xml}</ListBucketResult>`);
    }
    const o = objects.get(key);
    if (!o) return res.writeHead(404).end();
    const total = o.body.length;
    const common = { 'Accept-Ranges': 'bytes', 'Content-Type': 'video/mp4', 'Last-Modified': new Date(o.modified).toUTCString() };
    const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (r) {
      const start = r[1] === '' ? total - Number(r[2]) : Number(r[1]);
      const end = r[1] !== '' && r[2] !== '' ? Math.min(Number(r[2]), total - 1) : total - 1;
      if (start >= total) return res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end();
      res.writeHead(206, { ...common, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${total}` });
      return res.end(req.method === 'HEAD' ? undefined : o.body.subarray(start, end + 1));
    }
    res.writeHead(200, { ...common, 'Content-Length': total });
    res.end(req.method === 'HEAD' ? undefined : o.body);
  });
  server.listen(0);
  await new Promise((r) => server.once('listening', r));
  const env = { ...KEYS, S3_ENDPOINT: `http://127.0.0.1:${server.address().port}` };
  return { server, objects, log, env, cfg: bucketConfig(env) };
}
