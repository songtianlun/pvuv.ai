import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Database } from "./database";
import { ensureEventColumns, eventsIndexDDL } from "../shared/events";

function stripLeadingComments(sql: string): string {
  let s = sql.trimStart();
  while (true) {
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl === -1 ? "" : s.slice(nl + 1).trimStart();
    } else if (s.startsWith("/*")) {
      const close = s.indexOf("*/");
      s = close === -1 ? "" : s.slice(close + 2).trimStart();
    } else {
      return s;
    }
  }
}

function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i + 2);
      const end = nl === -1 ? sql.length : nl + 1;
      cur += sql.slice(i, end);
      i = end;
    } else if (ch === "/" && next === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close === -1 ? sql.length : close + 2;
      cur += sql.slice(i, end);
      i = end;
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      cur += sql.slice(i, j);
      i = j;
    } else if (ch === ";") {
      if (stripLeadingComments(cur)) out.push(cur.trim());
      cur = "";
      i++;
    } else {
      cur += ch;
      i++;
    }
  }
  if (stripLeadingComments(cur)) out.push(cur.trim());
  return out;
}

/** Return the monthly event partition targeted by a partition-maintenance DDL
 *  statement (ALTER TABLE / CREATE INDEX), or null for any other statement. */
function partitionMaintenanceTarget(stmt: string): string | null {
  const head = stripLeadingComments(stmt);
  const alter = head.match(/^ALTER\s+TABLE\s+"?(events_\d{6})"?\b/i);
  if (alter) return alter[1];
  const index = head.match(
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|\S+)\s+ON\s+"?(events_\d{6})"?\b/i,
  );
  if (index) return index[1];
  return null;
}

export async function migrate(db: Database) {
  await db.transaction(async () => {
    await db.exec(`CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
   CREATE TABLE IF NOT EXISTS pvuv_migration_checksums(name TEXT PRIMARY KEY,checksum TEXT NOT NULL);`);
    for (const name of (await readdir("migrations"))
      .filter((n) => n.endsWith(".sql"))
      .sort()) {
      const sql = await readFile(`migrations/${name}`, "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      const prior = await db
        .prepare("SELECT name FROM d1_migrations WHERE name=?")
        .bind(name)
        .first();
      if (prior) {
        const verified = await db
          .prepare("SELECT checksum FROM pvuv_migration_checksums WHERE name=?")
          .bind(name)
          .first<{ checksum: string }>();
        if (verified && verified.checksum !== hash)
          throw new Error(`Migration checksum changed: ${name}`);
        continue;
      }
      // Retention legitimately drops old monthly partitions (e.g. events_202607).
      // Skip ALTER TABLE / CREATE INDEX statements for partitions that no longer
      // exist; every retained partition is repaired below via ensureEventColumns.
      for (const stmt of splitStatements(sql)) {
        const partition = partitionMaintenanceTarget(stmt);
        if (partition) {
          const exists = await db
            .prepare(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            )
            .bind(partition)
            .first();
          if (!exists) {
            console.log(
              `migrate: skipped ${name} statement for dropped partition ${partition}`,
            );
            continue;
          }
        }
        await db.exec(stmt);
      }
      await db
        .prepare("INSERT INTO d1_migrations(name) VALUES(?)")
        .bind(name)
        .run();
      await db
        .prepare(
          "INSERT INTO pvuv_migration_checksums(name,checksum) VALUES(?,?)",
        )
        .bind(name, hash)
        .run();
    }
    const partitions = (
      await db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table'",
      )
    ).filter(({ name }) => /^events_\d{6}$/.test(name));
    for (const { name } of partitions) {
      const suffix = name.slice(7);
      await ensureEventColumns(db.asD1(), suffix);
      for (const indexSql of eventsIndexDDL(suffix)) await db.exec(indexSql);
    }
    await db.exec(`CREATE TABLE IF NOT EXISTS pvuv_kv(namespace TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,expires_at INTEGER,PRIMARY KEY(namespace,key));
   CREATE INDEX IF NOT EXISTS pvuv_kv_expiry ON pvuv_kv(expires_at);
   CREATE TABLE IF NOT EXISTS pvuv_queue(id INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL,created_at INTEGER NOT NULL,dead_at INTEGER,last_error TEXT);
   CREATE INDEX IF NOT EXISTS pvuv_queue_ready ON pvuv_queue(dead_at,available_at,id);
   CREATE TABLE IF NOT EXISTS pvuv_jobs(name TEXT PRIMARY KEY,last_run INTEGER NOT NULL);
  `);
    // D1 exports contain canonical directory/block evidence but no KV dump.
    const directory = await db
      .prepare("SELECT value FROM instance_settings WHERE key='bot_directory'")
      .first<{ value: string }>();
    if (directory)
      await db
        .prepare(
          "INSERT OR IGNORE INTO pvuv_kv(namespace,key,value) VALUES('site-config','botdir:v1',?)",
        )
        .bind(directory.value)
        .run();
    const clusters = await db
      .prepare(
        "SELECT * FROM cluster_flags WHERE action='block' AND expires_at>?",
      )
      .bind(Date.now())
      .all<Record<string, any>>();
    for (const c of clusters.results) {
      const e = JSON.parse(c.evidence);
      const key = e.fp ? `bl:fp:${e.fp}` : e.ip24 ? `bl:ip24:${e.ip24}` : null;
      if (key)
        await db
          .prepare(
            "INSERT OR IGNORE INTO pvuv_kv(namespace,key,value,expires_at) VALUES('blocklist',?,?,?)",
          )
          .bind(
            key,
            JSON.stringify({
              cluster: c.cluster_id,
              members: c.member_count,
              at: c.created_at,
            }),
            c.expires_at,
          )
          .run();
    }
  });
}
