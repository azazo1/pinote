-- 保留已过期的摘要, 避免离线设备重新上传旧图. 自增序号决定轮换顺序.
CREATE TABLE images (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    digest TEXT NOT NULL UNIQUE,
    data BLOB
);

CREATE INDEX live_images ON images(sequence) WHERE data IS NOT NULL;
