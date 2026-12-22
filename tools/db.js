// tools/db.js — the visit count lives in PostgreSQL, not in the process
function visitCounter(pool) {
  return {
    // 23505 = another copy created the table first, so carry on.
    init: () => pool.query(
      'CREATE TABLE IF NOT EXISTS visits (id int PRIMARY KEY, n int NOT NULL)')
      .catch((err) => { if (err.code !== '23505') throw err; }),
    async hit() {
      const { rows } = await pool.query(
        'INSERT INTO visits (id, n) VALUES (1, 1) ' +
        'ON CONFLICT (id) DO UPDATE SET n = visits.n + 1 RETURNING n');
      return rows[0].n;
    },
    end: () => pool.end(),
  };
}

module.exports = { visitCounter };
