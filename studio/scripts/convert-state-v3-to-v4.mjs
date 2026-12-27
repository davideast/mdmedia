// One-time upgrade for Studio data written before Pyric alpha.47, which refuses to open it.
// Stop Studio and back up .pyric/state/hosted first, then run from studio/:
//   node scripts/convert-state-v3-to-v4.mjs .
// Pyric state format 3 -> 4: moves meta.services.rtdb into rtdb:* records. All other rows stay byte-identical.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
const studio = resolve(process.argv[2]);
const file = join(studio, '.pyric/state/hosted/state.sqlite');
if (!existsSync(file)) throw new Error(`No database at ${file}`);
const { serializeRtdbServiceToRecords, decodeImportBundle } = await import(pathToFileURL(join(studio, 'node_modules/pyric/dist/sandbox/internal/index.js')));
const { bundleRecords } = await import(pathToFileURL(join(studio, 'node_modules/pyric/dist/sandbox/index.js')));
const db = new DatabaseSync(file);
const digest = () => {
  const h = createHash('sha256');
  for (const r of db.prepare("SELECT namespace,id,payload FROM records WHERE NOT (namespace='hosted' AND (id='meta' OR id LIKE 'rtdb:%')) ORDER BY namespace,id").all()) h.update(JSON.stringify([r.namespace, r.id, r.payload]));
  for (const r of db.prepare('SELECT * FROM storage_objects ORDER BY bucket,path').all()) h.update(JSON.stringify(r));
  return h.digest('hex');
};
db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
try {
  const before = digest();
  const meta = JSON.parse(db.prepare("SELECT payload FROM records WHERE namespace='hosted' AND id='meta'").get().payload);
  if (meta.version !== 3) throw new Error(`Expected format 3, found ${meta.version}; nothing changed.`);
  const { rtdb, ...services } = meta.services;
  if (rtdb !== undefined) {
    const records = serializeRtdbServiceToRecords(rtdb);
    if (records === null) throw new Error('Realtime Database state is malformed; nothing changed.');
    const insert = db.prepare("INSERT INTO records (namespace,id,payload) VALUES ('hosted',?,?)");
    for (const [id, record] of records) insert.run(id, JSON.stringify(record));
  }
  db.prepare("UPDATE records SET payload=? WHERE namespace='hosted' AND id='meta'").run(JSON.stringify({ ...meta, version: 4, services }));
  if (digest() !== before) throw new Error('Another row changed.');
  const all = new Map(db.prepare("SELECT id,payload FROM records WHERE namespace='hosted'").all().map(r => [r.id, JSON.parse(r.payload)]));
  const snapshot = decodeImportBundle(bundleRecords(all));
  const stored = [...all].reduce((n, [, r]) => n + Object.keys(r.docs ?? {}).length, 0);
  const decoded = Object.keys(snapshot.firestore).length;
  if (stored !== decoded) throw new Error(`Decoded ${decoded} of ${stored} documents.`);
  db.exec('COMMIT');
  console.log(JSON.stringify({ converted: true, documents: decoded, services: Object.keys(snapshot.services), untouchedRowsSha: before }));
} catch (error) { db.exec('ROLLBACK'); throw error; } finally { db.close(); }
