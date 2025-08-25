// scripts/backfill_genres.js
const mysql = require('mysql2/promise');

(async () => {
  const db = await mysql.createConnection({
    host: '127.0.0.1',
    user: 'root',
    password: 'Nina',
    database: 'Aangimation'
  });

  const [rows] = await db.query('SELECT id, genres FROM shows WHERE genres IS NOT NULL AND genres <> ""');
  for (const row of rows) {
    const showId = row.id;
    const parts = row.genres.split(',').map(s => s.trim()).filter(Boolean);
    for (const name of parts) {
      try {
        await db.query('INSERT IGNORE INTO genres (name) VALUES (?)', [name]);
        const [[g]] = await db.query('SELECT id FROM genres WHERE name = ?', [name]);
        await db.query('INSERT IGNORE INTO show_genres (show_id, genre_id) VALUES (?, ?)', [showId, g.id]);
      } catch (e) {
        console.error('Failed mapping', { showId, name }, e.message);
      }
    }
  }

  console.log('Backfill complete.');
  await db.end();
})();