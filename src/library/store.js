/**
 * Où vivent les vidéos de la bibliothèque (clips, versions sans écran de fin, versions uniques par personne) :
 *   - sans bucket : <STORAGE_DIR>/library/<nom> sur le volume, comme avant ;
 *   - avec le bucket S3 (S3_BUCKET) : library/<nom> dans le bucket. Un fichier encore sur le volume (d'avant le bucket, ou dont l'envoi a
 *     échoué) reste lu de là en priorité, puis la maintenance de la bibliothèque le range dans le bucket (migrateToBucket).
 * Les affiches et les visuels de fin (quelques Ko) restent sur le volume.
 *
 * Les noms sont relatifs au dossier de la bibliothèque (« <id>.mp4 », « variants/<…>.mp4 ») et toujours construits par le serveur.
 * Les vidéos sont servies par le serveur (flux lu dans le bucket, Range transmis) : même adresse, même nom de téléchargement, même
 * comptage des octets par connexion qu'avant, et pas de réglage CORS sur le bucket.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { storageDir } from '../media.js';
import { bucketConfig, deleteObject, listObjects, presignGet, putFile, statObject } from '../storage/bucket.js';

const NAME = /^(variants\/)?[A-Za-z0-9]{24}[A-Za-z0-9_.-]*\.mp4$/;
const dir = () => path.join(storageDir(), 'library');
const keyOf = (name) => `library/${name}`;
export const localPath = (name) => {
  if (!NAME.test(String(name))) throw new Error(`Nom de fichier de bibliothèque invalide : ${name}`);
  return path.join(dir(), name);
};
export const onBucket = () => bucketConfig() !== null;

const localStat = (name) =>
  fs.stat(localPath(name)).then((s) => (s.isFile() ? { size: s.size, modified: s.mtimeMs, local: true } : null), () => null);

/** { size, modified, local } du fichier, ou null s'il n'existe nulle part. Une panne du bucket est une erreur, pas une absence. */
export async function statFile(name) {
  const local = await localStat(name);
  if (local) return local;
  const cfg = bucketConfig();
  if (!cfg) return null;
  const st = await statObject(cfg, keyOf(name));
  return st && { ...st, local: false };
}

/**
 * Range un fichier local sous `name` : envoi au bucket (taille vérifiée), ou sur le volume sans bucket.
 * `move` : le fichier source disparaît (sinon il est gardé, par exemple le rendu que le studio sert encore une heure).
 */
export async function putFrom(name, file, { move = true } = {}) {
  const cfg = bucketConfig();
  if (!cfg) {
    const dest = localPath(name);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    if (move) await fs.rename(file, dest).catch(() => fs.copyFile(file, dest).then(() => fs.rm(file, { force: true })));
    else await fs.link(file, dest).catch(() => fs.copyFile(file, dest)); // a hard link keeps the file when the studio cleanup removes the render
    const now = new Date();
    await fs.utimes(dest, now, now); // la date du fichier fait foi pour l'épuration et la fraîcheur
    return;
  }
  const size = await putFile(cfg, keyOf(name), file, { contentType: 'video/mp4' });
  const st = await statObject(cfg, keyOf(name));
  if (st?.size !== size) throw new Error(`Bucket : taille de ${name} incorrecte après l'envoi.`);
  if (file !== localPath(name)) await fs.rm(localPath(name), { force: true }); // an older local copy would be read first
  if (move) await fs.rm(file, { force: true });
}

/** Supprime le fichier, sur le volume et dans le bucket (sans erreur s'il n'existe pas). */
export async function removeFile(name) {
  await fs.rm(localPath(name), { force: true });
  const cfg = bucketConfig();
  if (cfg) await deleteObject(cfg, keyOf(name)).catch((e) => console.warn(`Bibliothèque : ${e.message}`)); // the maintenance sweep retries
}

/**
 * Fichiers dont le nom commence par `prefix` (« variants/ », « variants/<id>_ », « » pour les fichiers du dossier principal seulement) :
 * [{ name, size, modified, local }], volume et bucket réunis (le fichier local l'emporte).
 */
export async function listFiles(prefix = '') {
  const inSub = prefix.includes('/');
  const sub = inSub ? prefix.slice(0, prefix.lastIndexOf('/') + 1) : '';
  const out = new Map();
  const cfg = bucketConfig();
  if (cfg) {
    for (const o of await listObjects(cfg, keyOf(prefix))) {
      const name = o.key.slice('library/'.length);
      if (!NAME.test(name) || (!inSub && name.includes('/'))) continue;
      out.set(name, { name, size: o.size, modified: o.modified ?? 0, local: false });
    }
  }
  for (const n of await fs.readdir(path.join(dir(), sub)).catch(() => [])) {
    const name = sub + n;
    if (!name.startsWith(prefix) || !NAME.test(name)) continue;
    const st = await localStat(name);
    if (st) out.set(name, { name, ...st });
  }
  return [...out.values()];
}

/** Entrée pour ffmpeg : chemin local, ou lien signé du bucket (12 h : une file d'attente peut retarder la lecture). */
export async function inputOf(name) {
  if (await localStat(name)) return localPath(name);
  const cfg = bucketConfig();
  return cfg ? presignGet(cfg, keyOf(name), { expiresS: 12 * 3600 }) : localPath(name);
}

/**
 * Envoie la vidéo au navigateur (lecture avec Range, ou téléchargement nommé `filename`). Renvoie false si le fichier n'existe pas
 * (l'appelant répond 404) ; true une fois la réponse partie.
 */
export async function serveFile(req, res, name, { download = false, filename = 'video.mp4', headers = {} } = {}) {
  if (await localStat(name)) {
    return new Promise((resolve) => {
      const done = (err) => {
        if (err && !res.headersSent) return resolve(false);
        resolve(true);
      };
      if (download) res.download(localPath(name), filename, { headers }, done);
      else res.sendFile(localPath(name), { acceptRanges: true, headers }, done);
    });
  }
  const cfg = bucketConfig();
  if (!cfg) return false;
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const up = await fetch(presignGet(cfg, keyOf(name), { expiresS: 600 }), {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: req.headers.range ? { range: req.headers.range } : {},
    signal: abort.signal,
  });
  if (up.status === 404) return false;
  if (!up.ok && up.status !== 416) throw new Error(`Bucket : lecture de ${name} refusée (${up.status}).`);
  res.status(up.status);
  for (const h of ['content-length', 'content-range', 'last-modified', 'etag']) if (up.headers.get(h)) res.setHeader(h, up.headers.get(h));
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

/**
 * Avec le bucket : range dans le bucket les vidéos encore sur le volume (d'avant le bucket, ou dont l'envoi a échoué), sauf celles
 * modifiées depuis moins de 10 minutes (préparation en cours). Renvoie le nombre de fichiers rangés.
 */
export async function migrateToBucket(now = Date.now()) {
  if (!onBucket()) return 0;
  let moved = 0;
  for (const sub of ['', 'variants/']) {
    for (const n of await fs.readdir(path.join(dir(), sub)).catch(() => [])) {
      const name = sub + n;
      if (!NAME.test(name) || /\.tmp\.mp4$/.test(name)) continue;
      const st = await localStat(name);
      if (!st || now - st.modified < 10 * 60_000) continue;
      try {
        await putFrom(name, localPath(name));
        await fs.rm(`${localPath(name)}.json`, { force: true }); // sidecar of a variant: only kept on the volume
        moved++;
      } catch (e) {
        console.warn(`Bibliothèque : ${name} gardé sur le volume (${e.message})`);
      }
    }
  }
  return moved;
}
