// Bibliothèque rangée dans le bucket S3 (faux S3 local, test/helpers/fake-s3.js) : publication, lecture avec Range, téléchargement nommé,
// version sans écran de fin, versions uniques par personne, passage des anciens fichiers du volume au bucket, épuration et archivage.
// Nécessite Postgres via DATABASE_URL et ffmpeg (sinon ignoré).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startFakeS3 } from './helpers/fake-s3.js';

let hasFfmpeg = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  hasFfmpeg = false;
}
const enabled = Boolean(process.env.DATABASE_URL) && hasFfmpeg;
const YT = 'LBKtest_001';
const DURATION = 8;

let s3;
let pool;
let server;
let base;
let dir;
let studio;
let lib;

const browser = () => {
  const jar = new Map();
  const call = async (method, p, body, headers = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + p, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const [k, ...v] = kv.split('=');
      jar.set(k, v.join('='));
    }
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()), headers: res.headers };
  };
  return { call };
};

async function renderAs(b, extra = {}) {
  const r = await b.call('POST', '/api/studio/render', { youtube_id: YT, extracts: [{ start_ms: 500, end_ms: 3500 }], layout: { fit: 'blur', quality: 'fast' }, style: { preset: 'hormozi' }, ...extra });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const t0 = Date.now();
  for (;;) {
    const s = await b.call('GET', `/api/studio/render/${r.body.id}`);
    if (s.body.status === 'done') return r.body.id;
    if (['error', 'cancelled'].includes(s.body.status) || Date.now() - t0 > 60_000) throw new Error(JSON.stringify(s.body));
    await new Promise((x) => setTimeout(x, 150));
  }
}

async function variantReady(b, id) {
  const start = await b.call('POST', `/api/library/clips/${id}/variant`);
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const t0 = Date.now();
  for (;;) {
    const st = await b.call('GET', `/api/library/clips/${id}/variant`);
    if (st.body.state === 'ready') return;
    if (['error', 'skipped', 'disabled'].includes(st.body.state) || Date.now() - t0 > 120_000) throw new Error(`Variante : ${JSON.stringify(st.body)}`);
    await new Promise((x) => setTimeout(x, 250));
  }
}

const seconds = async (buf) => {
  const f = path.join(dir, `probe-${Date.now()}-${Math.random()}.mp4`);
  await fs.writeFile(f, buf);
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }));
};
const exists = (f) => fs.stat(f).then(() => true, () => false);

before(async () => {
  if (!enabled) return;
  s3 = await startFakeS3();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'library-bucket-'));
  Object.assign(process.env, s3.env, { STORAGE_DIR: path.join(dir, 'storage'), STUDIO_RENDERS_PER_HOUR: '100', SESSION_SECRET: 'z'.repeat(32), STUDIO_UNIQ: 'off' });
  await fs.mkdir(path.join(process.env.STORAGE_DIR, 'videos'), { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=duration=${DURATION}:size=640x360:rate=25`, '-f', 'lavfi', '-i', `sine=frequency=330:duration=${DURATION}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(process.env.STORAGE_DIR, 'videos', `${YT}.mp4`)]);
  const db = await import('../src/db.js');
  pool = db.pool;
  await db.initDb();
  await pool.query('DELETE FROM videos WHERE youtube_id = $1', [YT]);
  const { rows } = await pool.query(
    `INSERT INTO videos (youtube_id, title, channel, published_at, source, lang, duration_s, file_name, file_size, file_duration_s, file_width, file_height, file_has_audio, file_uploaded_at, clips_enabled)
     VALUES ($1, 'Interview bibliothèque bucket', 'Chaîne', '2025-03-01', 'manual', 'fr', $2::int, $3, 1000, $2::real, 640, 360, TRUE, now(), TRUE) RETURNING id`,
    [YT, DURATION, `${YT}.mp4`],
  );
  await db.withTransaction((c) => db.replaceSegments(c, rows[0].id, Array.from({ length: 8 }, (_, i) => ({ start_ms: i * 1000, duration_ms: 950, text: `Ligne ${i}.` }))));
  studio = await import('../src/studio/render.js');
  lib = await import('../src/library/library.js');
  const { createApp } = await import('../src/server.js');
  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (!enabled) return;
  await pool.query('DELETE FROM library_clips WHERE youtube_id = $1', [YT]);
  await pool.query('DELETE FROM videos WHERE youtube_id = $1', [YT]);
  server.close();
  s3.server.close();
  await pool.end();
  for (const k of Object.keys(s3.env)) delete process.env[k];
  await fs.rm(dir, { recursive: true, force: true });
});

test('bibliothèque dans le bucket : publication, lecture, téléchargements, versions uniques, migration, épuration et archivage', { skip: !enabled, timeout: 300_000 }, async () => {
  assert.equal(lib.libraryConfig().maxMb, 20_000, 'budget par défaut plus large avec le bucket');
  const libDir = path.join(process.env.STORAGE_DIR, 'library');

  // 1. publishing sends the video to the bucket; the poster stays on the volume; the studio keeps its render
  const alice = browser();
  const job = await renderAs(alice, { end_card: { on: true, source: true, text: 'Partage', dur: 2 } });
  const pub = await alice.call('POST', '/api/library/clips', { job_id: job });
  assert.equal(pub.status, 201, JSON.stringify(pub.body));
  const id = pub.body.id;
  const key = `library/${id}.mp4`;
  const render = await fs.readFile(studio.getJob(job).out);
  assert.ok(s3.objects.get(key)?.body.equals(render), 'la vidéo est dans le bucket');
  assert.equal(await exists(path.join(libDir, `${id}.mp4`)), false, 'pas de copie sur le volume');
  assert.ok(await exists(path.join(libDir, `${id}.jpg`)), 'affiche sur le volume');
  assert.equal(pub.body.has_poster, true);

  // 2. playback streams from the bucket, Range passed on; the download keeps its name
  const viewer = browser();
  const full = await viewer.call('GET', `/api/library/clips/${id}/file`);
  assert.equal(full.status, 200);
  assert.ok(full.body.equals(render));
  const part = await viewer.call('GET', `/api/library/clips/${id}/file`, null, { Range: 'bytes=10-109' });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 10-109/${render.length}`);
  assert.ok(part.body.equals(render.subarray(10, 110)));
  const dl = await viewer.call('GET', `/api/library/clips/${id}/file?use=download`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition') ?? '', /attachment; filename="studio-lisnard-[0-9a-f]{8}\.mp4"/);
  assert.ok(dl.body.equals(render), 'pas encore de version unique : l’original');

  // 3. without the end card: cut from the bucket, stored in the bucket, reused
  const noEnd = await viewer.call('GET', `/api/library/clips/${id}/file?use=download&end=0`);
  assert.equal(noEnd.status, 200);
  assert.match(noEnd.headers.get('content-disposition') ?? '', /-sans-fin\.mp4/);
  assert.ok(Math.abs((await seconds(noEnd.body)) - 3) < 0.3);
  assert.ok(s3.objects.has(`library/${id}.noend.mp4`));
  assert.equal(await exists(path.join(libDir, `${id}.noend.mp4`)), false);

  // 4. a unique copy per person: encoded from the bucket, stored in the bucket, served on download
  const bob = browser();
  await variantReady(bob, id);
  const variants = [...s3.objects.keys()].filter((k) => k.startsWith(`library/variants/${id}_`));
  assert.equal(variants.length, 1, JSON.stringify([...s3.objects.keys()]));
  assert.deepEqual((await fs.readdir(path.join(libDir, 'variants')).catch(() => [])).filter((n) => n.endsWith('.mp4')), [], 'rien sur le volume');
  const mine = await bob.call('GET', `/api/library/clips/${id}/file?use=download`);
  assert.ok(mine.body.equals(s3.objects.get(variants[0]).body), 'la version unique de la personne');
  assert.ok(!mine.body.equals(render));

  // 5. a video still on the volume (from before the bucket) is read from there, then moved; an unused object is removed
  const legacy = path.join(libDir, `${id}.mp4`);
  await fs.writeFile(legacy, s3.objects.get(key).body);
  s3.objects.delete(key);
  assert.equal((await viewer.call('GET', `/api/library/clips/${id}/file`)).status, 200, 'lu sur le volume en attendant');
  const old = new Date(Date.now() - 3600_000);
  await fs.utimes(legacy, old, old);
  s3.objects.set('library/abcdefabcdefabcdefabcdef.mp4', { body: Buffer.from('x'), modified: Date.now() - 2 * 3600_000 });
  await lib.libraryMaintenance();
  assert.ok(s3.objects.get(key)?.body.equals(render), 'rangé dans le bucket');
  assert.equal(await exists(legacy), false, 'et retiré du volume');
  assert.ok(!s3.objects.has('library/abcdefabcdefabcdefabcdef.mp4'), 'objet sans clip effacé');
  assert.ok(s3.objects.has(`library/${id}.noend.mp4`) && s3.objects.has(variants[0]), 'les fichiers du clip actif restent');

  // 6. once archived, its videos leave the bucket (the poster stays for the card)
  await lib.libraryMaintenance(Date.now() + 31 * 86400_000);
  assert.deepEqual([...s3.objects.keys()].filter((k) => k.includes(id)), []);
  assert.ok(await exists(path.join(libDir, `${id}.jpg`)));
  assert.equal((await viewer.call('GET', `/api/library/clips/${id}/file`)).status, 410);
});
