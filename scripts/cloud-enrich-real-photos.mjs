import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { neon } = require(path.join(process.cwd(), 'node_modules/@neondatabase/serverless'));
const sharp = require(path.join(process.cwd(), 'node_modules/sharp'));

// Read DATABASE_URL from env (GitHub Actions / cloud) or local .env fallback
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

const shardName = getArg('--shard-name', 'allmedical-cdn3');
const shardUrl = getArg('--shard-url', `https://${shardName}.pages.dev`).replace(/\/$/, '');
const shardDir = path.resolve(getArg('--shard-dir', path.join(process.cwd(), 'cdn-assets', 'cdn3')));
const medsDir = path.join(shardDir, 'meds');
const limit = Math.max(1, Number(getArg('--limit', '2000')));
const concurrency = Math.max(1, Math.min(10, Number(getArg('--concurrency', '4'))));
const maxMinutes = Math.max(1, Number(getArg('--max-minutes', '300')));
const maxShardFiles = Math.max(100, Number(getArg('--max-shard-files', '18500')));
const maxConsecutiveBlocks = Math.max(5, Number(getArg('--max-blocks', '25')));
const queryFilter = getArg('--query', null);
const deferDbFile = getArg('--defer-db-file', null);

fs.mkdirSync(medsDir, { recursive: true });
const headersPath = path.join(shardDir, '_headers');
if (!fs.existsSync(headersPath)) {
  fs.writeFileSync(
    headersPath,
    `/meds/*\n  Access-Control-Allow-Origin: *\n  Cache-Control: public, max-age=31536000, immutable\n`,
    'utf8'
  );
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PLACEHOLDER_RE = /(hx2gxivwmeoxxxsc1hix|placeholder|no[-_]?image|default[-_]?img|\.svg$)/i;
const NOISE_WORDS = new Set([
  'of', 'the', 'and', 'with', 'for', 'strip', 'bottle', 'pack', 'packet', 'box', 'jar',
  'tube', 'vial', 'ampoule', 'tablets', 'tablet', 'tab', 'tabs', 'capsules', 'capsule', 'cap', 'caps',
  'syrup', 'suspension', 'liquid', 'oral', 'solution', 'injection', 'inj', 'cream', 'gel', 'ointment',
  'drops', 'drop', 'spray', 'powder', 'sachet', 'lotion', 'soap', 'bar', 'roll', 'kit',
  'mg', 'ml', 'gm', 'gms', 'g', 'mcg', 'iu', 'ip', 'bp', 'usp', 'in', 'by', 'plus', 'extra',
  'sr', 'er', 'dt', 'md', 'xr', 'ds', 'pr', 'cr', 'mr', 'dr', 'pediatric', 'paediatric',
]);

function slugify(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'med';
}

function normalizeSynonyms(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\bpediatric\b/g, 'paediatric')
    .replace(/\bgms?\b/g, 'g')
    .replace(/(\d)(mg|ml|g|mcg|iu)\b/g, '$1 $2');
}

function tokenizeCore(str) {
  return normalizeSynonyms(str)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !NOISE_WORDS.has(t) && !/^\d+$/.test(t));
}

function extractStrengths(str) {
  const out = new Set();
  const re = /(\d+(?:\.\d+)?)\s*(mg|mcg|iu|%)/gi;
  let m;
  while ((m = re.exec(String(str || ''))) !== null) out.add(`${m[1]}${m[2].toLowerCase()}`);
  return out;
}

function isStrictMatch(targetName, candidateTitle) {
  const tFirst = normalizeSynonyms(targetName).replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/)[0] || '';
  const cFirst = normalizeSynonyms(candidateTitle).replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/)[0] || '';
  if (!tFirst || !cFirst) return false;
  const firstOk = tFirst.length <= 2
    ? cFirst === tFirst
    : (cFirst === tFirst || cFirst.startsWith(tFirst) || tFirst.startsWith(cFirst));
  if (!firstOk) return false;

  const tStrengths = extractStrengths(targetName);
  const cStrengths = extractStrengths(candidateTitle);
  if (tStrengths.size > 0 && cStrengths.size > 0) {
    for (const s of tStrengths) {
      if (!cStrengths.has(s)) {
        const num = s.match(/^\d+(?:\.\d+)?/)?.[0];
        if (num && !Array.from(cStrengths).some((cs) => cs.startsWith(num))) return false;
      }
    }
  }

  const tTokens = tokenizeCore(targetName);
  const cTokens = tokenizeCore(candidateTitle);
  if (tTokens.length === 0) return cFirst === tFirst;
  const cSet = new Set(cTokens);
  let matched = 0;
  for (const t of tTokens) {
    if (cSet.has(t) || cTokens.some((ct) => ct.length >= 4 && t.length >= 4 && (ct.startsWith(t) || t.startsWith(ct)))) {
      matched++;
    }
  }
  return matched / tTokens.length >= 0.65;
}

function isCleanPharmEasyImage(img) {
  if (!img || PLACEHOLDER_RE.test(img)) return false;
  if (/watermark(?!_?0)|-wm-/i.test(img) && !/non-watermark|productsnowatermark/i.test(img)) return false;
  return /cdn\d+\.pharmeasy\.in\/dam\/(productsnowatermark|products_otc|products)\//i.test(img);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJsonSafe(url, source) {
  const backoffs = [2000, 5000, 12000];
  let blockedReason = null;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*', 'Accept-Language': 'en-IN,en;q=0.9' },
        signal: AbortSignal.timeout(10000),
      });
      if (r.status === 429 || r.status === 502 || r.status === 503 || r.status === 504) {
        blockedReason = `${source}:HTTP_${r.status}`;
        await sleep(backoffs[i]);
        continue;
      }
      if (r.status === 403) return { data: null, blockedReason: `${source}:HTTP_403` };
      if (!r.ok) return { data: null, blockedReason: r.status >= 500 ? `${source}:HTTP_${r.status}` : null };
      const txt = await r.text();
      try {
        return { data: JSON.parse(txt), blockedReason: null };
      } catch {
        blockedReason = `${source}:NON_JSON`;
        await sleep(backoffs[i]);
      }
    } catch {
      blockedReason = `${source}:TIMEOUT`;
      await sleep(backoffs[i]);
    }
  }
  return { data: null, blockedReason };
}

function buildQueries(name) {
  const full = String(name || '').trim();
  const core = full
    .replace(/\(\s*\d+[^)]*\)/g, '')
    .replace(/\/\s*[\d.]+\s*(mg|ml|gm|gms|g|mcg|iu)?/gi, '')
    .replace(/\b(tablet|tablets|tab|tabs|capsule|capsules|cap|caps|syrup|suspension|injection|inj|cream|gel|ointment|drops|drop|sr|er|dt|md|xr|iv|im|oral)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return core && core.toLowerCase() !== full.toLowerCase() && core.length >= 3 ? [full, core] : [full];
}

async function searchRealPhoto(name) {
  let anyOk = false;
  let lastBlock = null;
  for (const query of buildQueries(name)) {
    const q = encodeURIComponent(query);

    const pe = await fetchJsonSafe(`https://pharmeasy.in/api/search/search/?intent_id=1&page=1&q=${q}`, 'pharmeasy');
    if (pe.blockedReason) lastBlock = pe.blockedReason;
    if (pe.data) {
      anyOk = true;
      for (const it of (pe.data?.data?.products || []).slice(0, 8)) {
        const title = String(it?.name || '').trim();
        let img = String(it?.image || it?.damImages?.[0]?.url || '').trim();
        if (!title || !isCleanPharmEasyImage(img)) continue;
        if (isStrictMatch(name, title)) {
          img = img.replace(/\?.*$/, '') + '?dim=400x400&f=jpg&q=85';
          return { hit: { url: img, source: 'pharmeasy.in', title }, blockedReason: null };
        }
      }
    }

    const mg = await fetchJsonSafe(`https://www.1mg.com/pwa-api/api/v4/search/all?q=${q}&city=Mumbai&types=sku&page_number=0&per_page=8`, '1mg');
    if (mg.blockedReason) lastBlock = mg.blockedReason;
    if (mg.data) {
      anyOk = true;
      for (const it of (mg.data?.data?.search_results || []).slice(0, 8)) {
        const title = String(it?.name || '').trim();
        let img = String(it?.image || '').trim();
        if (!title || !img || PLACEHOLDER_RE.test(img)) continue;
        if (isStrictMatch(name, title)) {
          img = img.replace(/\/l_watermark_\d+,w_\d+,h_\d+/, '');
          return { hit: { url: img, source: '1mg.com', title }, blockedReason: null };
        }
      }
    }
  }
  return { hit: null, blockedReason: !anyOk ? lastBlock : null };
}

async function downloadAndCompressWebp(srcUrl, outPath) {
  try {
    const r = await fetch(srcUrl, {
      headers: { 'User-Agent': UA, Referer: 'https://www.1mg.com/' },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return 0;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length < 1500 || buf.length > 6_000_000) return 0;
    const meta = await sharp(buf).metadata();
    if (!meta.width || !meta.height || meta.width < 100 || meta.height < 100) return 0;

    for (const dim of [360, 320, 280, 240]) {
      for (const q of [80, 70, 60, 50, 42, 34]) {
        const out = await sharp(buf)
          .resize(dim, dim, { fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
          .webp({ quality: q, effort: 5 })
          .toBuffer();
        if (out.length <= 10240) {
          fs.writeFileSync(outPath, out);
          return out.length;
        }
      }
    }
    return 0;
  } catch {
    return 0;
  }
}

function countShardFiles(dir = shardDir) {
  let count = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) count += countShardFiles(full);
      else if (entry.isFile()) count++;
    }
  } catch {}
  return count;
}

async function main() {
  const startedAt = Date.now();
  const deadline = startedAt + maxMinutes * 60 * 1000;
  let shardFiles = countShardFiles();

  const summary = {
    shard_name: shardName,
    shard_url: shardUrl,
    checked: 0,
    real_found: 0,
    not_found_marked: 0,
    deferred_blocked: 0,
    stopped_reason: 'completed',
    shard_total_files: shardFiles,
    shard_full: shardFiles >= maxShardFiles,
    upgraded_samples: [],
  };

  if (shardFiles >= maxShardFiles) {
    summary.stopped_reason = `shard_cap_reached:${shardFiles}/${maxShardFiles}`;
    summary.shard_full = true;
    console.log('SUMMARY_JSON=' + JSON.stringify(summary));
    return;
  }

  const stagedUpdates = [];
  const seenIds = new Set();
  const flushStaged = () => {
    if (!deferDbFile) return;
    fs.mkdirSync(path.dirname(path.resolve(deferDbFile)), { recursive: true });
    fs.writeFileSync(deferDbFile, JSON.stringify(stagedUpdates, null, 2), 'utf8');
  };

  let consecutiveBlocks = 0;
  let cursor = 0;

  while (summary.checked < limit && Date.now() < deadline && shardFiles < maxShardFiles) {
    const fetchCount = Math.min(50, limit - summary.checked);
    const excludeIds = Array.from(seenIds);
    const rows = queryFilter
      ? await sql`
          SELECT id, name, normalized_name, priority_rank
          FROM master_catalog
          WHERE image_source = 'EDGE_STUDIO' AND name ILIKE ${`%${queryFilter}%`}
            AND (${excludeIds.length} = 0 OR NOT (id = ANY(${excludeIds}::text[])))
          ORDER BY priority_rank DESC, id ASC
          LIMIT ${fetchCount}
        `
      : await sql`
          SELECT id, name, normalized_name, priority_rank
          FROM master_catalog
          WHERE image_source = 'EDGE_STUDIO'
            AND (${excludeIds.length} = 0 OR NOT (id = ANY(${excludeIds}::text[])))
          ORDER BY priority_rank DESC, id ASC
          LIMIT ${fetchCount}
        `;
    if (rows.length === 0) {
      summary.stopped_reason = 'queue_empty';
      break;
    }

    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
      while (idx < rows.length && Date.now() < deadline && shardFiles < maxShardFiles) {
        const row = rows[idx++];
        seenIds.add(String(row.id));
        const filename = `${slugify(row.name)}.webp`;
        const outPath = path.join(medsDir, filename);

        const { hit, blockedReason } = await searchRealPhoto(row.name);
        if (hit) {
          const bytes = await downloadAndCompressWebp(hit.url, outPath);
          if (bytes > 0) {
            const publicUrl = `${shardUrl}/meds/${filename}`;
            const shardKey = shardName.replace(/^allmedical-/, '');
            if (deferDbFile) {
              stagedUpdates.push({
                id: String(row.id),
                filename,
                image_url: publicUrl,
                cdn_shard: shardKey,
              });
            } else {
              await sql`
                UPDATE master_catalog
                SET image_url = ${publicUrl},
                    image_status = 'REAL_VERIFIED',
                    image_source = 'REAL_VERIFIED',
                    cdn_shard = ${shardKey},
                    image_checked_at = NOW(),
                    updated_at = NOW()
                WHERE id = ${row.id}
              `;
            }
            consecutiveBlocks = 0;
            summary.real_found++;
            shardFiles = countShardFiles();
            if (summary.upgraded_samples.length < 10) {
              summary.upgraded_samples.push({ name: row.name, url: publicUrl, bytes, source: hit.source });
            }
            console.log(`${deferDbFile ? 'STAGE ' : 'REAL  '} ${row.name} -> ${bytes} B (${hit.source})`);
            summary.checked++;
            continue;
          }
        }

        if (blockedReason) {
          consecutiveBlocks++;
          summary.deferred_blocked++;
          console.log(`DEFER  ${row.name} (${blockedReason})`);
          if (consecutiveBlocks >= maxConsecutiveBlocks) {
            summary.stopped_reason = `max_consecutive_blocks:${blockedReason}`;
            return;
          }
          await sleep(1500);
        } else {
          consecutiveBlocks = 0;
          await sql`
            UPDATE master_catalog
            SET image_source = 'EDGE_STUDIO_CHECKED',
                image_checked_at = NOW(),
                updated_at = NOW()
            WHERE id = ${row.id}
          `;
          summary.not_found_marked++;
          console.log(`CHECK  ${row.name} -> EDGE_STUDIO_CHECKED`);
        }
        summary.checked++;
      }
    });

    await Promise.all(workers);
    flushStaged();
    cursor += rows.length;
    if (consecutiveBlocks >= maxConsecutiveBlocks) break;
    if (queryFilter) break;
    await sleep(300);
  }

  flushStaged();
  summary.staged_for_db = deferDbFile ? stagedUpdates.length : 0;
  summary.shard_total_files = countShardFiles();
  summary.shard_full = summary.shard_total_files >= maxShardFiles;
  if (Date.now() >= deadline) summary.stopped_reason = 'max_minutes_reached';
  if (summary.shard_full) summary.stopped_reason = `shard_cap_reached:${summary.shard_total_files}/${maxShardFiles}`;
  console.log('SUMMARY_JSON=' + JSON.stringify(summary));
}

main().catch((err) => {
  console.error('FATAL:', err.message);
  process.exit(1);
});
