// 旧库中的 sent=0 可能只是丢了确认. 只允许新建的本机检查点进入可合并集合.
export function migrateHistory(db) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version > 2) throw new Error("请使用新版客户端打开便签历史");
  db.exec("PRAGMA synchronous=FULL");
  if (version === 2) return;
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS working (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS versions (
      seq INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL,
      tip INTEGER NOT NULL, sent INTEGER NOT NULL, hidden INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tips ON versions(id) WHERE tip=1;
    CREATE INDEX IF NOT EXISTS pending ON versions(seq) WHERE sent=0 AND hidden=0;
    CREATE TABLE IF NOT EXISTS attachments (name TEXT, id TEXT, PRIMARY KEY(name,id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS transfers (name TEXT, id TEXT, PRIMARY KEY(name,id)) WITHOUT ROWID;
    CREATE TABLE editable (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE REFERENCES versions(hash),
      started INTEGER NOT NULL, new_images TEXT NOT NULL
    ) WITHOUT ROWID;
    PRAGMA user_version=2;
    COMMIT;`);
}
