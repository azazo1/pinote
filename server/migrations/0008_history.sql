-- 首次 v2 握手在写锁中导入旧快照, 从此不再接受旧客户端的快照写入.
CREATE TABLE history_origin (id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE history (
    seq INTEGER PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    chain TEXT NOT NULL,
    note_id TEXT NOT NULL,
    units INTEGER NOT NULL,
    body TEXT NOT NULL
);
CREATE TABLE history_images (
    digest TEXT NOT NULL,
    note_id TEXT NOT NULL,
    PRIMARY KEY (digest, note_id)
) WITHOUT ROWID;
