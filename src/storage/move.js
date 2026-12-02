/**
 * Passage du volume au bucket : les fichiers d'interviews encore sur le volume (déposés avant le bucket, ou dont l'envoi a échoué)
 * y sont rangés, puis supprimés du volume ; les objets du bucket qu'aucune interview n'utilise plus (suppression qui a échoué) sont
 * effacés. Au démarrage (1 minute après) puis toutes les 6 heures, seulement si le bucket est configuré.
 *
 * Prudence : un fichier modifié depuis moins de 10 minutes est laissé (dépôt ou téléchargement en cours) ; un objet n'est effacé que
 * s'il a plus d'une heure, et jamais si la base n'annonce aucun fichier alors que le bucket en contient (base vide ou mal branchée).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pool } from '../db.js';
import { bucketKey, storageDir, storeInBucket } from '../media.js';
import { bucketConfig, deleteObject, listObjects } from './bucket.js';

const NAME = /^[A-Za-z0-9_-]{11}\.(mp4|mkv|webm)$/;
const FRESH_MS = 10 * 60 * 1000;
const ORPHAN_MS = 60 * 60 * 1000;

let running = null;

/** Un passage. Renvoie { moved, failed, orphans, skipped }. `now`, `cfg` : pour les tests. */
export function moveVolumeToBucket({ now = Date.now(), cfg = bucketConfig() } = {}) {
  if (!cfg) return Promise.resolve({ moved: 0, failed: 0, orphans: 0, skipped: 'bucket non configuré' });
  running ??= pass(now, cfg).finally(() => (running = null));
  return running;
}

async function pass(now, cfg) {
  const out = { moved: 0, failed: 0, orphans: 0, skipped: null };
  const dir = path.join(storageDir(), 'videos');
  for (const name of await fs.readdir(dir).catch(() => [])) {
    if (!NAME.test(name)) continue;
    const st = await fs.stat(path.join(dir, name)).catch(() => null);
    if (!st?.isFile() || now - st.mtimeMs < FRESH_MS) continue;
    try {
      await storeInBucket(name, { cfg });
      out.moved++;
    } catch (e) {
      out.failed++;
      console.warn(`${name} gardé sur le volume : ${e.message}`);
    }
  }
  const { rows } = await pool.query('SELECT file_name FROM videos WHERE file_name IS NOT NULL');
  const used = new Set(rows.map((r) => bucketKey(r.file_name)));
  const objects = (await listObjects(cfg, 'videos/')).filter((o) => NAME.test(o.key.slice('videos/'.length)));
  if (!used.size && objects.length) {
    out.skipped = 'la base n’annonce aucun fichier : le bucket n’est pas nettoyé';
    return out;
  }
  for (const o of objects) {
    if (used.has(o.key) || o.modified == null || now - o.modified < ORPHAN_MS) continue;
    await deleteObject(cfg, o.key);
    out.orphans++;
  }
  return out;
}

export function startBucketMove() {
  if (!bucketConfig()) return;
  const tick = () =>
    moveVolumeToBucket()
      .then((r) => (r.moved || r.failed || r.orphans) && console.log(`Bucket : ${r.moved} fichier(s) rangé(s), ${r.failed} échec(s), ${r.orphans} objet(s) orphelin(s) effacé(s).`))
      .catch((e) => console.error(`Bucket : ${e.message}`));
  setTimeout(tick, 60_000).unref();
  setInterval(tick, 6 * 3600_000).unref();
}
