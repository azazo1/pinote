ALTER TABLE notes ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;

UPDATE notes SET created_at = CAST(unixepoch('subsec') * 1000 AS INTEGER);
