use std::{collections::HashSet, time::Duration};

use sqlx::{Sqlite, Transaction};
use tracing::{info, warn};

use crate::{Store, StoreError, store::unix_timestamp_millis};

const GRACE_MS: i64 = 7 * 24 * 60 * 60 * 1000;

// 与本地一样保守匹配附件路径, 不依赖说明, 宽度或其他 Markdown 标记是否完整.
pub(crate) fn references(markdown: &str) -> impl Iterator<Item = &str> {
    markdown.match_indices("images/").filter_map(|(offset, prefix)| {
        let tail = &markdown[offset + prefix.len()..];
        let digest = tail.get(..64)?;
        (tail[64..].starts_with(".webp") && digest.bytes().all(|b| b.is_ascii_hexdigit()))
            .then_some(digest)
    })
}

// 将本轮引用集合一次绑定给 SQLite, 避免逐图查询或超过参数个数限制.
pub(crate) async fn retain_images<'a>(
    tx: &mut Transaction<'_, Sqlite>,
    markdown: impl Iterator<Item = &'a str>,
) -> Result<String, StoreError> {
    let digests: HashSet<_> = markdown.flat_map(references).collect();
    let live = serde_json::to_string(&digests)?;
    if !digests.is_empty() {
        sqlx::query("DELETE FROM unreferenced_images WHERE digest IN (SELECT value FROM json_each(?))")
            .bind(&live)
            .execute(&mut **tx)
            .await?;
    }
    Ok(live)
}

impl Store {
    pub async fn clean_images(&self) -> Result<u64, StoreError> {
        let _writer = self.writer.lock().await;
        let mut tx = self.pool.begin().await?;
        let now = unix_timestamp_millis();
        let notes = sqlx::query_scalar::<_, String>("SELECT markdown FROM notes WHERE instr(markdown, 'images/') > 0 \
            UNION ALL SELECT 'images/' || digest || '.webp' FROM history_images")
            .fetch_all(&mut *tx)
            .await?;
        let live = retain_images(&mut tx, notes.iter().map(String::as_str)).await?;
        sqlx::query("INSERT OR IGNORE INTO unreferenced_images (digest, since) \
                     SELECT digest, ? FROM images WHERE data IS NOT NULL \
                     AND digest NOT IN (SELECT value FROM json_each(?))")
            .bind(now)
            .bind(live)
            .execute(&mut *tx)
            .await?;
        // 仅删除真实附件. 超额轮换留下的过期摘要必须继续返回 410.
        let result = sqlx::query("DELETE FROM images WHERE data IS NOT NULL AND digest IN \
                                  (SELECT digest FROM unreferenced_images WHERE since <= ?)")
            .bind(now - GRACE_MS)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        let removed = result.rows_affected();
        if removed > 0 {
            info!(removed, "已清理云端无引用图片");
        }
        Ok(removed)
    }

    pub async fn run_image_cleanup(self) {
        loop {
            if let Err(error) = self.clean_images().await {
                warn!(%error, "云端图片清理失败");
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    }
}
