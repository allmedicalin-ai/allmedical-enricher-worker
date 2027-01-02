import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { neon } = require(path.join(process.cwd(), 'node_modules/@neondatabase/serverless'));

let dbUrl = process.env.DATABASE_URL || '';
if (!dbUrl && fs.existsSync('.env')) {
  const env = fs.readFileSync('.env', 'utf8').replace(/^\uFEFF/, '');
  const m = env.match(/^DATABASE_URL=(.+)$/m);
  if (m) dbUrl = m[1].trim().replace(/^["']|["']$/g, '');
}
if (!dbUrl) throw new Error('DATABASE_URL is required');
const sql = neon(dbUrl);

const args = process.argv.slice(2);
const getArg = (flag, fallback = null) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};

const filePath = getArg('--file', '/tmp/staged-real-updates.json');
const shardDir = path.resolve(getArg('--shard-dir', process.cwd()));
const medsDir = path.join(shardDir, 'meds');

if (!fs.existsSync(filePath)) {
  console.log('No staged DB updates file found — nothing to commit.');
  process.exit(0);
}

const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
if (!Array.isArray(raw) || raw.length === 0) {
  console.log('Staged DB updates list is empty — nothing to commit.');
  process.exit(0);
}

// Only commit rows whose compressed .webp file actually exists on disk in the deployed shard
const verified = [];
let skippedMissing = 0;
for (const entry of raw) {
  if (!entry?.id || !entry?.filename || !entry?.image_url) continue;
  const fullPath = path.join(medsDir, entry.filename);
  if (fs.existsSync(fullPath) && fs.statSync(fullPath).size > 0) {
    verified.push({
      id: String(entry.id),
      image_url: String(entry.image_url),
      cdn_shard: String(entry.cdn_shard || 'cdn3'),
    });
  } else {
    skippedMissing++;
  }
}

console.log(`Committing ${verified.length} verified REAL_VERIFIED rows (skipped ${skippedMissing} missing files)...`);

const BATCH = 500;
let committed = 0;
for (let i = 0; i < verified.length; i += BATCH) {
  const chunk = verified.slice(i, i + BATCH);
  await sql`
    UPDATE master_catalog AS m
    SET image_url = t.image_url,
        image_status = 'REAL_VERIFIED',
        image_source = 'REAL_VERIFIED',
        cdn_shard = t.cdn_shard,
        image_checked_at = NOW(),
        updated_at = NOW()
    FROM UNNEST(
      ${chunk.map((r) => r.id)}::text[],
      ${chunk.map((r) => r.image_url)}::text[],
      ${chunk.map((r) => r.cdn_shard)}::text[]
    ) AS t(id, image_url, cdn_shard)
    WHERE m.id = t.id
  `;
  committed += chunk.length;
}

console.log(`COMMIT_STAGED_DONE: committed=${committed} skipped_missing=${skippedMissing}`);
