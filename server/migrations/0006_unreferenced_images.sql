-- 单独记录首次发现无引用的时间, 不为更新计时而重写大块图片数据.
CREATE TABLE unreferenced_images (
    digest TEXT PRIMARY KEY REFERENCES images(digest) ON DELETE CASCADE,
    since INTEGER NOT NULL
);
