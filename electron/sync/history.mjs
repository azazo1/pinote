import { DatabaseSync } from "node:sqlite";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { decode, digest, encode, merge } from "./versions.mjs";

export const initialCursor = () => ({ origin: null, cursor: 0, chain: "" });

export class History {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.cache = new Map();
    this.cacheUnits = 0;
    const version = this.db.prepare("PRAGMA user_version").get().user_version;
    if (version > 1) throw new Error("请使用新版客户端打开便签历史");
    this.db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS working (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS versions (
        seq INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL, id TEXT NOT NULL, body BLOB NOT NULL,
        tip INTEGER NOT NULL, sent INTEGER NOT NULL, hidden INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tips ON versions(id) WHERE tip=1;
      CREATE INDEX IF NOT EXISTS pending ON versions(seq) WHERE sent=0 AND hidden=0;
      CREATE TABLE IF NOT EXISTS attachments (name TEXT, id TEXT, PRIMARY KEY(name,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS transfers (name TEXT, id TEXT, PRIMARY KEY(name,id)) WITHOUT ROWID;
      PRAGMA user_version=1;`);
  }

  atomic(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.cache.clear();
      this.cacheUnits = 0;
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  load() {
    return this.db.prepare("SELECT data FROM working WHERE id=1").get()?.data;
  }

  save(state) {
    this.db.prepare(`INSERT INTO working VALUES (1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data
      WHERE working.data != excluded.data`).run(JSON.stringify(state));
  }

  objects(limit, excluded) {
    const result = [];
    let bytes = 0;
    for (const { hash, id, body } of this.db.prepare(`SELECT hash,id,body FROM versions
        WHERE sent=0 AND hidden=0 ORDER BY seq`).iterate()) {
      if (excluded.includes(id)) continue;
      const text = inflateRawSync(body).toString();
      result.push({ hash, body: text });
      bytes += Buffer.byteLength(text);
      if (result.length >= limit || bytes >= 256 * 1024) break;
    }
    return result;
  }

  object(hash) {
    const row = this.db.prepare("SELECT seq,body,id,hidden,sent FROM versions WHERE hash=?").get(hash);
    if (!row) throw new Error("缺少历史版本");
    const body = inflateRawSync(row.body).toString();
    if (digest(body) !== hash) throw new Error("版本摘要不匹配");
    return { ...row, body, hash, parents: JSON.parse(body)[1] };
  }

  read(hash) {
    // 迭代回放, 不依赖调用栈深度. 完整替换的版本不必再追溯祖先.
    const path = [];
    const key = hash;
    while (hash && !this.cache.has(hash)) {
      const obj = this.object(hash);
      path.push(obj);
      const [left, right] = JSON.parse(obj.body)[3];
      hash = left || right ? obj.parents[0] : null;
    }
    let note = this.cache.get(hash);
    while (path.length) note = decode(path.pop(), note?.markdown);
    this.remember(key, note);
    return { ...note, tags: [...note.tags] };
  }

  // 热版本只缓存到内存, 限制数量和正文总长度. 连续编辑不反复回放整条祖先链.
  remember(hash, note) {
    if (this.cache.has(hash)) return;
    this.cache.set(hash, note);
    this.cacheUnits += note.markdown.length;
    while (this.cache.size > 32 || this.cacheUnits > 4_000_000) {
      const [oldest, value] = this.cache.entries().next().value;
      this.cache.delete(oldest);
      this.cacheUnits -= value.markdown.length;
    }
  }

  insert(obj, sent, hidden = false) {
    const { hash, body } = obj;
    if (digest(body) !== hash) throw new Error("版本摘要不匹配");
    const known = this.db.prepare("SELECT id FROM versions WHERE hash=?").get(hash);
    if (known) {
      if (sent) this.db.prepare("UPDATE versions SET sent=1 WHERE hash=?").run(hash);
      return known.id;
    }
    const [id, parents, , , images] = JSON.parse(body);
    for (const parent of parents) {
      const previous = this.object(parent);
      if (previous.id !== id || previous.hidden) throw new Error("父版本不匹配");
      this.db.prepare("UPDATE versions SET tip=0 WHERE hash=?").run(parent);
    }
    const note = decode(obj, parents.length ? this.read(parents[0]).markdown : "");
    this.db.prepare("INSERT INTO versions(hash,id,body,tip,sent,hidden) VALUES(?,?,?,?,?,?)")
      .run(hash, id, deflateRawSync(body), Number(!hidden), Number(sent), Number(hidden));
    this.remember(hash, note);
    for (const image of images) {
      const name = `${image}.webp`;
      this.db.prepare("INSERT OR IGNORE INTO attachments VALUES (?,?)").run(name, id);
      if (!sent && !hidden) this.db.prepare("INSERT OR IGNORE INTO transfers VALUES (?,?)").run(name, id);
    }
    return id;
  }

  commit(note, parents, hidden = false) {
    const obj = encode(note, parents, parents.length ? this.read(parents[0]).markdown : "");
    this.insert(obj, false, hidden);
    return obj.hash;
  }

  tips(id) {
    return this.db.prepare("SELECT hash FROM versions WHERE id=? AND tip=1 ORDER BY hash").all(id).map((row) => row.hash);
  }

  // 多个最近共同祖先时放弃自动合并, 避免用错误基线消解冲突.
  ancestors(hash) {
    const seen = new Set([hash]);
    for (const h of seen) for (const parent of this.object(h).parents) seen.add(parent);
    return seen;
  }

  mergeTips(id) {
    const tips = this.tips(id);
    if (tips.length !== 2) return tips;
    const [left, right] = tips.map((h) => this.ancestors(h));
    const shared = [...left].filter((h) => right.has(h));
    const bases = new Set(shared);
    for (const h of shared) for (const parent of this.object(h).parents) bases.delete(parent);
    if (bases.size !== 1) return tips;
    const result = merge(this.read([...bases][0]), this.read(tips[0]), this.read(tips[1]));
    return result ? [this.commit(result, tips)] : tips;
  }

  images(publicOnly = false) {
    if (!publicOnly) return this.db.prepare("SELECT name,id FROM attachments").all();
    return this.db.prepare(`SELECT name,id FROM attachments WHERE EXISTS(
      SELECT 1 FROM versions WHERE versions.id=attachments.id AND tip=1)`).all();
  }

  resetRemote() {
    this.db.exec(`UPDATE versions SET sent=0 WHERE hidden=0;
      INSERT OR IGNORE INTO transfers SELECT name,id FROM attachments
      WHERE EXISTS(SELECT 1 FROM versions WHERE versions.id=attachments.id AND hidden=0)`);
  }

  uploads() {
    return this.db.prepare("SELECT name,id FROM transfers").all();
  }

  uploaded(name) {
    this.db.prepare("DELETE FROM transfers WHERE name=?").run(name);
  }

  list(offset) {
    const rows = this.db.prepare(`SELECT hash, tip, hidden, id, seq FROM versions
      ORDER BY seq DESC LIMIT 40 OFFSET ?`).all(offset);
    const entries = rows.map(({ hash, tip, hidden, id, seq }) => {
      const [, , [title, , , , , , modifiedAt, , deleted]] = JSON.parse(this.object(hash).body);
      return { hash, id, seq, title, modifiedAt, deleted, hidden: Boolean(hidden),
        conflict: Boolean(tip && this.tips(id).length > 1) };
    });
    const { count, bytes } = this.db.prepare(`SELECT count(*) AS count, COALESCE(sum(length(body)),0) AS bytes FROM versions`).get();
    return { count, bytes, entries };
  }

  accept(page, anchor) {
    if (!page?.origin || typeof page.origin !== "string" || (anchor.origin && page.origin !== anchor.origin)
        || !Array.isArray(page.objects) || page.cursor !== anchor.cursor + page.objects.length
        || typeof page.more !== "boolean" || (page.more && !page.objects.length)) throw new Error("版本分页无效");
    let chain = anchor.chain;
    for (const obj of page.objects) {
      this.insert(obj.body === "" ? this.object(obj.hash) : obj, true);
      chain = digest(chain + obj.hash);
    }
    if (page.chain !== chain) throw new Error("版本链不完整");
    return { origin: page.origin, cursor: page.cursor, chain };
  }
}
