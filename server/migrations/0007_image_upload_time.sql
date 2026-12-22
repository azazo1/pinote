-- 历史附件没有可靠的上传时间, 保留空值.
ALTER TABLE images ADD COLUMN uploaded_at INTEGER;
