// scripts/backfill_backdrops.js
// Fills shows.backdrop_url using TMDB search by title (+ year when available)
// Usage: node scripts/backfill_backdrops.js [--limit=N]

const mysql = require('mysql2/promise');
const _fetch = (typeof fetch === 'function')
  ? fetch
  : (...args) => import('node-fetch').then(m => m.default(...args));

(async () => {
  const TMDB_API_KEY = process.env.TMDB_API_KEY || '8403e92e3b399acad13613d17db5b3db';
  const TMDB_IMG = 'https://image.tmdb.org/t/p/original';
  const limitArg = process.argv.find(a => a.startsWith('--limit='));
  const LIMIT = limitArg ? parseInt(limitArg.split('=')[1], 10) : 200;

  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASS || 'Nina',
    database: process.env.DB_NAME || 'Aangimation'
  });

  // Ensure column exists (MySQL 8+)
  try {
    // MySQL 8 supports IF NOT EXISTS; older versions throw ER_PARSE_ERROR
    await db.query("ALTER TABLE shows ADD COLUMN IF NOT EXISTS backdrop_url VARCHAR(255) NULL");
  } catch (e) {
    if (e && (e.code === 'ER_DUP_FIELDNAME' || e.errno === 1060)) {
      // column already exists
    } else {
      // fallback attempt without IF NOT EXISTS
      try {
        await db.query("ALTER TABLE shows ADD COLUMN backdrop_url VARCHAR(255) NULL");
      } catch (e2) {
        if (!(e2 && (e2.code === 'ER_DUP_FIELDNAME' || e2.errno === 1060))) {
          console.warn('ALTER TABLE warning:', e2.message);
        }
      }
    }
  }

  const [rows] = await db.query(
    `SELECT id, title, release_year FROM shows
     WHERE (backdrop_url IS NULL OR backdrop_url = '')
     ORDER BY id DESC
     LIMIT ?`, [LIMIT]
  );

  console.log(`Backfilling ${rows.length} shows with missing backdrop_url...`);

  let updated = 0, skipped = 0, failed = 0;
  for (const r of rows) {
    const q = new URLSearchParams({ api_key: TMDB_API_KEY, query: r.title, page: '1', include_adult: 'false' }).toString();
    const url = `https://api.themoviedb.org/3/search/tv?${q}`;
    try {
      const res = await _fetch(url);
      if (!res.ok) throw new Error(`TMDB ${res.status}`);
      const json = await res.json();
      const results = Array.isArray(json.results) ? json.results : [];
      // Prefer match by year if provided
      let pick = results[0] || null;
      if (r.release_year && results.length) {
        const yr = String(r.release_year);
        const m = results.find(it => (it.first_air_date || '').startsWith(yr));
        if (m) pick = m;
      }
      const back = pick && pick.backdrop_path ? (TMDB_IMG + pick.backdrop_path) : null;
      if (!back) { skipped++; continue; }
      await db.query('UPDATE shows SET backdrop_url = ? WHERE id = ? LIMIT 1', [back, r.id]);
      updated++;
      if (updated % 25 === 0) console.log(`... updated ${updated}`);
    } catch (e) {
      failed++;
      console.warn('Failed for id', r.id, r.title, e.message);
    }
  }

  console.log(`Done. updated=${updated} skipped=${skipped} failed=${failed}`);
  await db.end();
})().catch(e => { console.error(e); process.exit(1); });
