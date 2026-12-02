// Sends a bucket object to the browser through the server (signed link read here, Range passed on): the page keeps loading media from
// its own origin (the CSP allows `media-src 'self'` only), and the bucket needs no CORS setting.
import { Readable } from 'node:stream';

/**
 * Relaie `url` (lien signé du bucket) vers `res`. `headers` : en-têtes ajoutés (Cache-Control, Content-Type) ; `download` : téléchargement
 * nommé `filename`. Renvoie false si l'objet n'existe pas (l'appelant répond 404), true une fois la réponse partie.
 */
export async function proxyObject(req, res, url, { headers = {}, download = false, filename = 'video.mp4' } = {}) {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const up = await fetch(url, {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: req.headers.range ? { range: req.headers.range } : {},
    signal: abort.signal,
  });
  if (up.status === 404) return false;
  if (!up.ok && up.status !== 416) throw new Error(`Bucket : lecture refusée (${up.status}).`);
  res.status(up.status);
  for (const h of ['content-type', 'content-length', 'content-range', 'last-modified', 'etag']) if (up.headers.get(h)) res.setHeader(h, up.headers.get(h));
  res.setHeader('Accept-Ranges', 'bytes');
  res.set(headers);
  if (download) res.attachment(filename);
  if (req.method === 'HEAD' || !up.body || up.status === 416) {
    res.end();
    return true;
  }
  await new Promise((resolve) => {
    const body = Readable.fromWeb(up.body);
    body.on('error', () => res.destroy());
    res.on('close', resolve);
    body.pipe(res);
  });
  return true;
}
