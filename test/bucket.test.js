// Stockage des interviews dans un bucket S3 : signature SigV4 (exemples de la documentation AWS), puis parcours complet contre un faux S3
// local qui vérifie chaque signature et gère Range (dépôt rangé dans le bucket, rendu ffmpeg lu dans le bucket, lecture par l'admin,
// vérification des fichiers, passage du volume au bucket, suppression). Parcours complet : Postgres via DATABASE_URL et ffmpeg (sinon ignoré).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { bucketConfig, deleteObject, headObject, listObjects, objectUrl, presignGet, putFile, sign } from '../src/storage/bucket.js';
import { startFakeS3 } from './helpers/fake-s3.js';

const AWS = { bucket: 'examplebucket', endpoint: 'https://s3.amazonaws.com', region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', pathStyle: false };
const DOC_DATE = new Date('2013-05-24T00:00:00Z');
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

test('signature : exemples de la documentation AWS (lien signé, GET avec Range)', () => {
  const url = new URL(presignGet(AWS, 'test.txt', { expiresS: 86400, date: DOC_DATE }));
  assert.equal(url.host, 'examplebucket.s3.amazonaws.com');
  assert.equal(url.searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  const { host, path: p } = objectUrl(AWS, 'test.txt');
  const s = sign(AWS, { method: 'GET', path: p, headers: { host, range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY, 'x-amz-date': '20130524T000000Z' }, payloadHash: EMPTY, date: DOC_DATE });
  assert.equal(s.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('configuration : variables S3_*, adresse virtual-hosted par défaut, path-style sur demande', () => {
  assert.equal(bucketConfig({}), null);
  assert.equal(bucketConfig({ S3_BUCKET: 'b', S3_ENDPOINT: 'https://t3.storageapi.dev' }), null, 'sans clés : pas de bucket');
  const cfg = bucketConfig({ S3_BUCKET: 'videos-x1', S3_ENDPOINT: 't3.storageapi.dev/', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' });
  assert.deepEqual([cfg.endpoint, cfg.region, cfg.pathStyle], ['https://t3.storageapi.dev', 'auto', false]);
  assert.equal(objectUrl(cfg, 'videos/a b.mp4').origin + objectUrl(cfg, 'videos/a b.mp4').path, 'https://videos-x1.t3.storageapi.dev/videos/a%20b.mp4');
  const ps = { ...cfg, pathStyle: true };
  assert.equal(objectUrl(ps, 'videos/x.mp4').origin + objectUrl(ps, 'videos/x.mp4').path, 'https://t3.storageapi.dev/videos-x1/videos/x.mp4');
});

// --- faux S3 local (test/helpers/fake-s3.js) ------------------------------------------------------------------------------------

let objects;
let log;
let KEYS;
let s3;
let s3cfg;
before(async () => {
  const fake = await startFakeS3();
  ({ objects, log } = fake);
  s3 = fake.server;
  s3cfg = fake.cfg;
  KEYS = fake.env;
});
after(() => s3?.close());

test('faux S3 : envoi, taille, liste, lien signé avec Range, suppression ; une mauvaise clé est refusée', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bucket-unit-'));
  try {
    const file = path.join(dir, 'f.bin');
    await fs.writeFile(file, Buffer.from('0123456789abcdef'));
    assert.equal(await putFile(s3cfg, 'videos/unit_test01.mp4', file), 16);
    assert.equal(await headObject(s3cfg, 'videos/unit_test01.mp4'), 16);
    assert.equal(await headObject(s3cfg, 'videos/absent_0001.mp4'), null);
    assert.deepEqual((await listObjects(s3cfg, 'videos/')).map((o) => [o.key, o.size, typeof o.modified]), [['videos/unit_test01.mp4', 16, 'number']]);
    const got = await fetch(presignGet(s3cfg, 'videos/unit_test01.mp4', { expiresS: 60 }), { headers: { range: 'bytes=4-7' } });
    assert.equal(got.status, 206);
    assert.equal(await got.text(), '4567');
    await assert.rejects(headObject({ ...s3cfg, secretAccessKey: 'wrong' }, 'videos/unit_test01.mp4'), /refusé \(403/);
    const expired = presignGet(s3cfg, 'videos/unit_test01.mp4', { expiresS: 1, date: new Date(Date.now() - 10_000) });
    assert.equal((await fetch(expired)).status, 403, 'lien expiré');
    await deleteObject(s3cfg, 'videos/unit_test01.mp4');
    await deleteObject(s3cfg, 'videos/unit_test01.mp4'); // twice: no error
    assert.equal(objects.size, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// --- parcours complet ------------------------------------------------------------------------------------------------------------

let hasFfmpeg = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  hasFfmpeg = false;
}
const full = Boolean(process.env.DATABASE_URL) && hasFfmpeg;
const YT = 'BKTtest_001';

test('parcours complet : la vidéo part dans le bucket, le studio, la voix et l’admin la lisent là, puis elle est supprimée', { skip: !full, timeout: 180_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bucket-e2e-'));
  Object.assign(process.env, KEYS, { STORAGE_DIR: path.join(dir, 'storage'), STUDIO_RENDERS_PER_HOUR: '100', ADMIN_PASSWORD: 'pw-test', SESSION_SECRET: 'x'.repeat(32), STUDIO_UNIQ: 'off' });
  const media = await import('../src/media.js');
  const db = await import('../src/db.js');
  const { checkVideoFiles } = await import('../src/video-files-check.js');
  const { moveVolumeToBucket } = await import('../src/storage/move.js');
  const studio = await import('../src/studio/render.js');
  const { createApp } = await import('../src/server.js');
  await db.initDb();
  const { pool } = db;
  await pool.query("DELETE FROM videos WHERE youtube_id LIKE 'BKTtest%'");
  // like video-files-check.test.js: no other interview announces a file, so the file check and the bucket sweep only see this test's
  await pool.query("UPDATE videos SET file_name = NULL, clips_enabled = FALSE WHERE file_name IS NOT NULL");
  const server = createApp().listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. a validated upload is stored in the bucket and leaves the volume
    const src = path.join(dir, 'src.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=d=8:s=640x360:r=25', '-f', 'lavfi', '-i', 'sine=f=440:d=8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', src]);
    const { size } = await fs.stat(src);
    await media.startUpload(YT, size);
    await media.appendChunk(YT, 0, await fs.readFile(src), size);
    const meta = await media.finishUpload(YT, size);
    assert.equal(meta.name, `${YT}.mp4`);
    assert.equal(objects.get(`videos/${YT}.mp4`)?.body.length, size, 'rangée dans le bucket');
    assert.equal(await fs.stat(media.videoFilePath(meta.name)).then(() => true, () => false), false, 'plus sur le volume');
    assert.ok(media.isRemote(await media.videoSource(meta.name)), 'lue par un lien signé');
    const { rows } = await pool.query(
      `INSERT INTO videos (youtube_id, title, channel, published_at, source, lang, duration_s, file_name, file_size, file_duration_s, file_width, file_height, file_has_audio, file_uploaded_at, clips_enabled)
       VALUES ($1, 'Interview bucket', 'Chaîne', '2026-11-01', 'manual', 'fr', 8, $2, $3, $4, 640, 360, TRUE, now() - interval '1 hour', TRUE) RETURNING id`,
      [YT, meta.name, size, meta.duration_s],
    );
    await db.withTransaction((c) => db.replaceSegments(c, rows[0].id, Array.from({ length: 8 }, (_, i) => ({ start_ms: i * 1000, duration_ms: 950, text: `Phrase ${i}.` }))));

    // 2. a clip is rendered by ffmpeg reading the interview in the bucket (only the parts it needs)
    log.length = 0;
    const r = await (await fetch(`${base}/api/studio/render`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ youtube_id: YT, extracts: [{ start_ms: 2000, end_ms: 5000 }], layout: { fit: 'blur', quality: 'fast' }, style: { preset: 'hormozi' }, music: null }) })).json();
    let s;
    for (let i = 0; i < 600; i++) {
      s = await (await fetch(`${base}/api/studio/render/${r.id}`)).json();
      if (s.status === 'done' || s.status === 'error') break;
      await new Promise((x) => setTimeout(x, 100));
    }
    assert.equal(s.status, 'done', s.error ?? '');
    assert.ok(Math.abs(Number(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', studio.getJob(r.id).out], { encoding: 'utf8' })).format.duration) - 3) < 0.2);
    assert.ok(log.some((l) => l.startsWith(`GET ${YT}.mp4`) || l.startsWith(`GET videos/${YT}.mp4`)), `lu dans le bucket : ${log.join(' | ')}`);

    // 3. the pauses of the voice are found from the bucket too
    const voice = await (await fetch(`${base}/api/studio/videos/${YT}/voice`)).json();
    assert.ok(Array.isArray(voice.silences) || voice.pending, JSON.stringify(voice));

    // 4. the admin player gets it from the site itself (its CSP only allows media from its own origin), streamed from the bucket with Range
    const login = await fetch(`${base}/api/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'pw-test' }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const adminFile = await fetch(`${base}/api/admin/videos/${rows[0].id}/file`, { headers: { Cookie: cookie, Range: 'bytes=0-99' }, redirect: 'manual' });
    assert.equal(adminFile.status, 206);
    assert.equal(adminFile.headers.get('content-range'), `bytes 0-99/${size}`);
    assert.equal(adminFile.headers.get('content-type'), 'video/mp4');
    assert.ok(Buffer.from(await adminFile.arrayBuffer()).equals((await fs.readFile(src)).subarray(0, 100)));
    const whole = await fetch(`${base}/api/admin/videos/${rows[0].id}/file`, { headers: { Cookie: cookie } });
    assert.equal(whole.status, 200);
    assert.equal(Buffer.from(await whole.arrayBuffer()).length, size);

    // 5. the file check sees it in the bucket; once gone from the bucket too, it is reported missing
    assert.deepEqual(await checkVideoFiles({ recheckMs: 0 }), { checked: 1, missing: 0, reset: 0, skipped: null });

    // 6. a file left on the volume (from before the bucket) is moved; an object no interview uses is removed after an hour
    const legacy = 'BKTtest_002.mp4';
    await fs.copyFile(src, media.videoFilePath(legacy));
    const old = new Date(Date.now() - 3600_000);
    await fs.utimes(media.videoFilePath(legacy), old, old);
    await pool.query(
      `INSERT INTO videos (youtube_id, title, channel, published_at, source, lang, duration_s, file_name, file_size, file_duration_s, file_width, file_height, file_has_audio, file_uploaded_at, clips_enabled)
       VALUES ('BKTtest_002', 'Ancienne', 'Chaîne', '2026-10-01', 'manual', 'fr', 8, $1, $2, 8, 640, 360, TRUE, now() - interval '1 day', TRUE)`,
      [legacy, size],
    );
    objects.set('videos/BKTorphan01.mp4', { body: Buffer.from('x'), modified: Date.now() - 2 * 3600_000 });
    objects.set('videos/BKTrecent01.mp4', { body: Buffer.from('x'), modified: Date.now() });
    const moved = await moveVolumeToBucket();
    assert.equal(moved.moved, 1);
    assert.ok(objects.has(`videos/${legacy}`));
    assert.equal(await fs.stat(media.videoFilePath(legacy)).then(() => true, () => false), false);
    assert.ok(!objects.has('videos/BKTorphan01.mp4'), 'objet orphelin effacé');
    assert.ok(objects.has('videos/BKTrecent01.mp4'), 'objet récent gardé (envoi peut-être en cours)');
    objects.delete('videos/BKTrecent01.mp4');

    // 7. deleting the interview file removes it from the bucket
    await media.removeVideoFiles(YT);
    assert.ok(!objects.has(`videos/${YT}.mp4`));
    const check = await checkVideoFiles({ recheckMs: 0 });
    assert.equal(check.reset, 1, JSON.stringify(check));
  } finally {
    server.close();
    await pool.query("DELETE FROM videos WHERE youtube_id LIKE 'BKTtest%'");
    await pool.end();
    for (const k of Object.keys(KEYS)) delete process.env[k];
    await fs.rm(dir, { recursive: true, force: true });
  }
});
