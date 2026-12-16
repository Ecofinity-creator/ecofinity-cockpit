#!/usr/bin/env node
/**
 * Kopieert de volledige cockpit-databank van de oude databank (Neon) naar een nieuwe (Render).
 *
 * Gebruik (in de Shell van de backend op Render):
 *   node tools/copy-database.js            → kopieert DATABASE_URL  →  NEW_DATABASE_URL
 *   node tools/copy-database.js --force    → maakt de nieuwe databank eerst leeg (opnieuw proberen)
 *
 * Bron en doel kunnen ook expliciet: SOURCE_DATABASE_URL / TARGET_DATABASE_URL.
 * Er komen nooit wachtwoorden in de uitvoer.
 *
 * Werkwijze:
 *  1. schema.sql toepassen op de nieuwe databank (zelfde tabellen als bij een gewone opstart);
 *  2. foreign keys tijdelijk weghalen, zodat de volgorde van de tabellen niet uitmaakt;
 *  3. elke tabel in blokken kopiëren (alle waarden als tekst, dus json, arrays en datums blijven exact);
 *  4. foreign keys terugzetten, tellers (id-reeksen) bijzetten, aantallen per tabel vergelijken.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const FORCE = process.argv.includes('--force');
const SOURCE = process.env.SOURCE_DATABASE_URL || process.env.DATABASE_URL;
const TARGET = process.env.TARGET_DATABASE_URL || process.env.NEW_DATABASE_URL;
const FETCH = 1000;

// Alle kolommen als ruwe tekst ophalen: geen omzetting naar JS-objecten, dus niets kan onderweg veranderen.
const RAW = { getTypeParser: () => (v) => v };

const host = (url) => { try { return new URL(url).hostname; } catch { return '?'; } };
const q = (id) => '"' + String(id).replace(/"/g, '""') + '"';
const needsSsl = (url) => !/localhost|127\.0\.0\.1/.test(url) && !/sslmode=/.test(url) && /\./.test(host(url));

function client(url) {
  return new Client({ connectionString: url, types: RAW, ssl: needsSsl(url) ? { rejectUnauthorized: false } : undefined });
}

async function main() {
  if (!SOURCE || !TARGET) {
    console.error('Zet NEW_DATABASE_URL (Internal Database URL van de nieuwe Render-databank) in de Environment van de backend.');
    process.exit(1);
  }
  if (SOURCE === TARGET) { console.error('Bron en doel zijn dezelfde databank — gestopt.'); process.exit(1); }
  console.log(`Van  ${host(SOURCE)}\nNaar ${host(TARGET)}\n`);

  const src = client(SOURCE);
  const dst = client(TARGET);
  await src.connect();
  await dst.connect();

  // 1. Schema
  await dst.query(fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8'));
  console.log('✓ Schema aangemaakt in de nieuwe databank');

  const { rows: tRows } = await dst.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);
  const targetTables = tRows.map((r) => r.table_name);
  const { rows: sRows } = await src.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`);
  const sourceTables = new Set(sRows.map((r) => r.table_name));
  const onlyInSource = [...sourceTables].filter((t) => !targetTables.includes(t));
  if (onlyInSource.length) console.log('⚠ Tabellen enkel in de oude databank (niet gekopieerd):', onlyInSource.join(', '));

  // Doel moet leeg zijn
  let existing = 0;
  for (const t of targetTables) {
    const { rows } = await dst.query(`SELECT EXISTS (SELECT 1 FROM ${q(t)}) AS x`);
    if (rows[0].x === 't' || rows[0].x === true) existing++;
  }
  if (existing && !FORCE) {
    console.error(`De nieuwe databank bevat al gegevens in ${existing} tabel(len). Start opnieuw met --force om ze eerst leeg te maken.`);
    process.exit(1);
  }
  if (existing) {
    await dst.query(`TRUNCATE ${targetTables.map(q).join(', ')} CASCADE`);
    console.log('✓ Nieuwe databank leeggemaakt (--force)');
  }

  // 2. Foreign keys tijdelijk weg
  const { rows: fks } = await dst.query(
    `SELECT c.conrelid::regclass::text AS tbl, c.conname, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE c.contype = 'f' AND n.nspname = 'public'`);
  for (const fk of fks) await dst.query(`ALTER TABLE ${fk.tbl} DROP CONSTRAINT ${q(fk.conname)}`);

  // 3. Kopiëren
  const counts = [];
  for (const t of targetTables) {
    if (!sourceTables.has(t)) { counts.push([t, 0, 0]); continue; }
    const { rows: tc } = await dst.query(
      `SELECT column_name, is_generated, identity_generation FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [t]);
    const { rows: sc } = await src.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`, [t]);
    const srcCols = new Set(sc.map((r) => r.column_name));
    const cols = tc.filter((c) => c.is_generated !== 'ALWAYS' && srcCols.has(c.column_name)).map((c) => c.column_name);
    const overriding = tc.some((c) => c.identity_generation === 'ALWAYS') ? ' OVERRIDING SYSTEM VALUE' : '';
    if (!cols.length) { counts.push([t, 0, 0]); continue; }

    const colList = cols.map(q).join(', ');
    const perInsert = Math.max(1, Math.floor(60000 / cols.length));
    let copied = 0;
    await src.query('BEGIN READ ONLY');
    await src.query(`DECLARE cur NO SCROLL CURSOR FOR SELECT ${colList} FROM ${q(t)}`);
    await dst.query('BEGIN');
    try {
      for (;;) {
        const { rows } = await src.query(`FETCH ${FETCH} FROM cur`);
        if (!rows.length) break;
        for (let i = 0; i < rows.length; i += perInsert) {
          const chunk = rows.slice(i, i + perInsert);
          const params = [];
          const values = chunk.map((r) => '(' + cols.map((c) => { params.push(r[c]); return '$' + params.length; }).join(', ') + ')');
          await dst.query(`INSERT INTO ${q(t)} (${colList})${overriding} VALUES ${values.join(', ')}`, params);
        }
        copied += rows.length;
      }
      await dst.query('COMMIT');
    } catch (err) {
      await dst.query('ROLLBACK').catch(() => {});
      await src.query('ROLLBACK').catch(() => {});
      throw new Error(`Tabel ${t}: ${err.message}`);
    }
    await src.query('CLOSE cur');
    await src.query('COMMIT');
    const { rows: n } = await src.query(`SELECT count(*)::int AS n FROM ${q(t)}`);
    counts.push([t, Number(n[0].n), copied]);
    console.log(`  ${t.padEnd(28)} ${copied}`);
  }

  // 4. Foreign keys terug
  const loose = [];
  for (const fk of fks) {
    try {
      await dst.query(`ALTER TABLE ${fk.tbl} ADD CONSTRAINT ${q(fk.conname)} ${fk.def}`);
    } catch {
      // Oude databank bevatte al verwijzingen naar verdwenen rijen: zelfde toestand bewaren, niets weggooien.
      await dst.query(`ALTER TABLE ${fk.tbl} ADD CONSTRAINT ${q(fk.conname)} ${fk.def} NOT VALID`);
      loose.push(`${fk.tbl}.${fk.conname}`);
    }
  }
  console.log(`✓ ${fks.length} koppelingen tussen tabellen teruggezet`);
  if (loose.length) console.log('⚠ Al ongeldig in de oude databank (behouden zoals ze waren):', loose.join(', '));

  // Tellers (id-reeksen) bijzetten
  const { rows: seqs } = await dst.query(
    `SELECT table_name, column_name, pg_get_serial_sequence(quote_ident(table_name), column_name) AS seq
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (column_default LIKE 'nextval(%' OR is_identity = 'YES')`);
  for (const s of seqs) {
    if (!s.seq) continue;
    await dst.query(
      `SELECT setval($1, COALESCE((SELECT max(${q(s.column_name)}) FROM ${q(s.table_name)}), 0) + 1, false)`, [s.seq]);
  }
  console.log(`✓ ${seqs.length} id-tellers bijgezet`);

  // Controle
  const diff = counts.filter(([, a, b]) => a !== b);
  const total = counts.reduce((s, [, , b]) => s + b, 0);
  console.log(`\n${counts.length} tabellen, ${total} rijen gekopieerd.`);
  if (diff.length) {
    console.log('⚠ Aantallen verschillen (er kwam tijdens het kopiëren iets bij in de oude databank):');
    for (const [t, a, b] of diff) console.log(`  ${t}: oud ${a}, nieuw ${b}`);
    console.log('Start opnieuw met --force voor een verse kopie.');
  } else {
    console.log('✓ Alle aantallen kloppen. Zet nu DATABASE_URL op de nieuwe databank.');
  }

  await src.end();
  await dst.end();
}

main().catch((err) => {
  console.error('\n✗ Kopiëren mislukt:', err.message);
  process.exit(1);
});
