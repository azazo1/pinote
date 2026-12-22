import { DatabaseSync } from "node:sqlite";
import { pack, unpack, restoreSnapshot, snapshot } from "./record.mjs";
import { decode, digest, encode, independent, merge } from "./versions.mjs";
import { migrateHistory } from "./history-migrations.mjs";

export const initialCursor = () => ({ origin: null, cursor: 0, chain: "" });
const SESSION_MS = 5 * 60_000;

export class History {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.cache = new Map();
    this.cacheUnits = 0;
    migrateHistory(this.db);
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
    for (const row of this.db.prepare(`SELECT hash,id,body,depth FROM versions
        WHERE sent=0 AND hidden=0 ORDER BY seq`).iterate()) {
      if (excluded.includes(row.id)) continue;
      const text = unpack(row);
      result.push({ hash: row.hash, body: text });
      bytes += Buffer.byteLength(text);
      if (result.length >= limit || bytes >= 256 * 1024) break;
    }
    return result;
  }

  // 读取队列和实际发送必须分开. 网络请求一旦可能发出, 重启也不能撤销冻结.
  prepareUpload(limit, excluded) {
    return this.atomic(() => {
      const objects = this.objects(limit, excluded);
      this.sealObjects(objects);
      return objects;
    });
  }

  sealObjects(objects) {
    const seal = this.db.prepare("DELETE FROM editable WHERE hash=?");
    for (const { hash } of objects) seal.run(hash);
  }

  seal(id) {
    this.db.prepare("DELETE FROM editable WHERE id=?").run(id);
  }

  object(hash) {
    const row = this.db.prepare("SELECT seq,body,id,hidden,sent,depth,basis,hash FROM versions WHERE hash=?").get(hash);
    if (!row) throw new Error("缺少历史版本");
    const body = unpack(row);
    return { ...row, body, hash, parents: JSON.parse(body)[1] };
  }

  // 只引用可独立解码的同分支祖先. 每 64 层保存相对该祖先的捷径, 不复制未改动的大段正文.
  basis(seq) {
    if (seq == null) return;
    const { hash } = this.db.prepare("SELECT hash FROM versions WHERE seq=?").get(seq);
    return this.object(hash);
  }

  read(hash) {
    // 正文完整替换时元数据仍可能依赖父版本.
    const path = [];
    const key = hash;
    let note;
    while (hash && !this.cache.has(hash)) {
      const obj = this.object(hash);
      if (obj.depth === 0 && obj.parents.length) {
        const data = this.db.prepare("SELECT snapshot FROM versions WHERE hash=?").get(hash).snapshot;
        if (data && (note = restoreSnapshot(hash, data, this.basis(obj.basis)))) break;
      }
      path.push(obj);
      hash = independent(obj.body) ? null : obj.parents[0];
    }
    note ??= this.cache.get(hash);
    while (path.length) {
      const obj = path.pop();
      note = decode(obj, note);
      this.remember(obj.hash, note);
    }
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

  insert(obj, sent, hidden = false, sessionStart = null) {
    const { hash, body } = obj;
    if (digest(body) !== hash) throw new Error("版本摘要不匹配");
    const known = this.db.prepare("SELECT id FROM versions WHERE hash=?").get(hash);
    if (known) {
      if (sent) {
        this.sealObjects([obj]);
        this.db.prepare("UPDATE versions SET sent=1 WHERE hash=?").run(hash);
      }
      return known.id;
    }
    const [id, parents, , , images] = JSON.parse(body);
    // 同一便签出现任何新版本时, 旧检查点可能成为祖先或分支, 不再可替换.
    this.seal(id);
    let depth = 0;
    let basis = null;
    for (const parent of parents) {
      const previous = this.object(parent);
      if (previous.id !== id || previous.hidden) throw new Error("父版本不匹配");
      if (parent === parents[0] && !independent(body)) {
        depth = (previous.depth ?? 63) + 1;
        basis = independent(previous.body) ? previous.seq : previous.basis;
      }
      this.db.prepare("UPDATE versions SET tip=0 WHERE hash=?").run(parent);
    }
    const note = decode(obj, parents.length ? this.read(parents[0]) : undefined);
    const seek = depth >= 64 ? snapshot(hash, note, this.basis(basis)) : null;
    this.db.prepare("INSERT INTO versions(hash,id,body,tip,sent,hidden,depth,basis,snapshot) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(hash, id, pack(body), Number(!hidden), Number(sent), Number(hidden), seek ? 0 : depth, basis, seek);
    this.remember(hash, note);
    const introduced = [];
    for (const image of images) {
      const name = `${image}.webp`;
      const added = this.db.prepare("INSERT OR IGNORE INTO attachments VALUES (?,?)").run(name, id);
      if (added.changes) introduced.push(name);
      if (!sent && !hidden) this.db.prepare("INSERT OR IGNORE INTO transfers VALUES (?,?)").run(name, id);
    }
    if (sessionStart !== null) {
      this.db.prepare("INSERT INTO editable VALUES(?,?,?,?)").run(id, hash, sessionStart, JSON.stringify(introduced));
    }
    return id;
  }

  // 仅在工作稿事务内调用. 一张便签最多有一个未发布的可替换叶子.
  checkpoint(note, deviceId) {
    if (!this.db.isTransaction) throw new Error("检查点必须和工作稿一起保存");
    const { id, head } = note;
    const parents = head ? [head] : [];
    const tips = this.tips(id);
    if (!note.dirty || note.modifiedBy !== deviceId || tips.length !== parents.length || tips[0] !== head) {
      return this.commit(note, parents);
    }
    const now = Date.now();
    const candidate = head && this.db.prepare(`SELECT started,new_images FROM editable JOIN versions USING(id,hash)
      WHERE id=? AND hash=? AND tip=1 AND hidden=0 AND sent=0`).get(id, head);
    const previous = candidate && this.read(head);
    const replace = candidate && now >= candidate.started && now - candidate.started < SESSION_MS
      && previous.modifiedBy === deviceId && previous.archivedAt === note.archivedAt;
    const base = replace ? this.object(head).parents : parents;
    const obj = encode(note, base, base.length ? this.read(base[0]) : undefined);
    if (obj.hash === head) return head;
    if (replace) {
      // 只移除该叶子首次引入的引用. 祖先和其他便签的图片保护保持不变.
      for (const name of JSON.parse(candidate.new_images)) {
        this.db.prepare("DELETE FROM transfers WHERE name=? AND id=?").run(name, id);
        this.db.prepare("DELETE FROM attachments WHERE name=? AND id=?").run(name, id);
      }
    }
    this.insert(obj, false, false, replace ? candidate.started : now);
    if (replace) {
      // 先插入再删除, 保持本机 revision 递增. 失败时由外层事务恢复旧检查点.
      const removed = this.db.prepare("DELETE FROM versions WHERE hash=? AND sent=0 AND hidden=0 AND tip=1").run(head);
      if (!removed.changes) throw new Error("检查点已冻结");
      if (this.cache.has(head)) {
        this.cacheUnits -= this.cache.get(head).markdown.length;
        this.cache.delete(head);
      }
    }
    return obj.hash;
  }

  commit(note, parents, hidden = false) {
    const obj = encode(note, parents, parents.length ? this.read(parents[0]) : undefined);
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
    this.db.exec(`DELETE FROM editable;
      UPDATE versions SET sent=0 WHERE hidden=0;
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
      const { title, modifiedAt, deleted } = this.read(hash);
      return { hash, id, seq, title, modifiedAt, deleted, hidden: Boolean(hidden),
        conflict: Boolean(tip && this.tips(id).length > 1) };
    });
    const { count, bytes } = this.db.prepare(`SELECT count(*) AS count,
      COALESCE(sum(length(body) + COALESCE(length(snapshot),0)),0) AS bytes FROM versions`).get();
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
