// ops/readiness/backup-six-stores.mjs — TENGASELL-BACKEND-READINESS-01 §3 —
// consistent backup of ALL SIX authoritative SQLite stores plus receipt.
//
//   1. prisma platform store   staging/db/platform.db   (Next.js app)
//   2. TrailBase records depot staging/traildepot/      (file-level: the
//      depot directory is the store — SQLite files + config + migrations)
//   3. finance.db   4. comms.db   5. trust.db   6. govern.db
//
// The four bun:sqlite services are snapshotted with VACUUM INTO — a
// consistent, transactional copy that does not stop or lock out the
// running services. The depot is copied after a WAL checkpoint on its
// main database. Every artifact is hashed (SHA-256) into the receipt.
//
// Non-destructive: backups land in /home/z/tgs-integ/backups/<stamp>/ and
// no live store is ever opened for writing.
//
//   node ops/readiness/backup-six-stores.mjs  (node:sqlite reader)
import { createHash } from "node:crypto";
import { mkdirSync, copyFileSync, readdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import sqlite3 from "node:sqlite";

const STACK = "/home/z/tgs-integ";
const STAMP = process.argv[2] ?? new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = `${STACK}/backups/${STAMP}`;
mkdirSync(OUT, { recursive: true });

const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** VACUUM INTO a consistent snapshot of a live SQLite store. */
function snapshot(dbPath, outPath) {
  const db = new sqlite3.DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${outPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

const receipt = { stamp: STAMP, stores: [] };
function record(name, kind, path, extra = {}) {
  const st = statSync(path);
  const entry = { name, kind, path, bytes: st.size, sha256: sha256(path), ...extra };
  receipt.stores.push(entry);
  console.log(`  ${name.padEnd(10)} ${kind.padEnd(14)} ${(st.size / 1024).toFixed(1).padStart(9)} KiB  ${entry.sha256.slice(0, 16)}…`);
  return entry;
}

console.log(`backup-six-stores → ${OUT}`);

// 1-4. the four service stores (VACUUM INTO — consistent, services stay up)
for (const [name, db] of [
  ["finance", `${STACK}/staging/db/finance.db`],
  ["comms", `${STACK}/staging/db/comms.db`],
  ["trust", `${STACK}/staging/db/trust.db`],
  ["govern", `${STACK}/staging/db/govern.db`],
]) {
  const dest = `${OUT}/${name}.db`;
  snapshot(db, dest);
  record(name, "sqlite-vacuum", dest);
}

// 5. the prisma platform store (VACUUM INTO as well — it is plain SQLite)
{
  const dest = `${OUT}/platform.db`;
  snapshot(`${STACK}/staging/db/platform.db`, dest);
  record("platform", "sqlite-vacuum", dest);
}

// 6. the TrailBase records depot — file-level copy (SQLite files + config
// + migrations). A checkpoint first so the WAL is folded into the main db.
{
  const depot = `${STACK}/staging/traildepot`;
  // find the depot's SQLite database file(s)
  const files = readdirSync(depot).filter((f) => f.endsWith(".db") || f.endsWith(".sqlite3"));
  for (const f of files) {
    const db = new sqlite3.DatabaseSync(`${depot}/${f}`, { readOnly: true });
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } finally { db.close(); }
  }
  const destDir = `${OUT}/traildepot`;
  mkdirSync(destDir, { recursive: true });
  const copied = [];
  const walk = (dir, prefix = "") => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const from = `${dir}/${e.name}`;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) { mkdirSync(`${destDir}/${rel}`, { recursive: true }); walk(from, rel); }
      else { copyFileSync(from, `${destDir}/${rel}`); copied.push(rel); }
    }
  };
  walk(depot);
  const total = copied.reduce((n, f) => n + statSync(`${destDir}/${f}`).size, 0);
  const manifestHash = createHash("sha256")
    .update(copied.map((f) => `${f}:${sha256(`${destDir}/${f}`)}\n`).join(""))
    .digest("hex");
  writeFileSync(`${destDir}/BACKUP-MANIFEST.txt`, copied.map((f) => `${f} ${sha256(`${destDir}/${f}`)}`).join("\n") + "\n");
  receipt.stores.push({
    name: "trailbase", kind: "file-copy", path: destDir, files: copied.length, bytes: total,
    sha256: manifestHash,
  });
  console.log(`  trailbase   file-copy      ${(total / 1024).toFixed(1).padStart(9)} KiB  ${manifestHash.slice(0, 16)}… (${copied.length} files)`);
}

writeFileSync(`${OUT}/BACKUP-RECEIPT.json`, JSON.stringify(receipt, null, 2));
console.log(`\nreceipt: ${OUT}/BACKUP-RECEIPT.json — ${receipt.stores.length} stores`);
process.exit(0);
