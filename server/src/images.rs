use axum::{
    Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use sha2::{Digest, Sha256};
use sqlx::{Sqlite, Transaction};
use tracing::{error, info};

use crate::Store;

pub(crate) fn routes() -> Router<Store> {
    Router::new()
        .route("/v1/images", get(crate::image_library::list).post(crate::image_library::remove))
        .route("/v1/images/{digest}", get(download).head(probe).put(upload))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
}

fn db_error(cause: sqlx::Error) -> StatusCode {
    error!(error = %cause, "图片存储失败");
    StatusCode::INTERNAL_SERVER_ERROR
}

// HEAD 不读取图片本身. 404 表示可上传, 410 表示已轮换, 不允许重新上传.
async fn probe(State(store): State<Store>, Path(digest): Path<String>, headers: HeaderMap) -> Result<StatusCode, StatusCode> {
    // 右键菜单只是检查可下载性, 不应重置无引用保护期.
    if headers.contains_key("x-pinote-preview") {
        return image_status(&store, &digest).await;
    }
    // 客户端先探测或上传附件, 随后才提交正文. 防止在这两个请求间回收旧副本.
    let _writer = store.writer.lock().await;
    reserve_image(&store, &digest).await
}

async fn reserve_image(store: &Store, digest: &str) -> Result<StatusCode, StatusCode> {
    sqlx::query("DELETE FROM unreferenced_images WHERE digest = ?")
        .bind(digest)
        .execute(&store.pool)
        .await
        .map_err(db_error)?;
    image_status(store, digest).await
}

async fn image_status(store: &Store, digest: &str) -> Result<StatusCode, StatusCode> {
    let live = sqlx::query_scalar::<_, bool>("SELECT data IS NOT NULL FROM images WHERE digest = ?")
        .bind(digest)
        .fetch_optional(&store.pool)
        .await
        .map_err(db_error)?;
    Ok(match live {
        None => StatusCode::NOT_FOUND,
        Some(false) => StatusCode::GONE,
        Some(true) => StatusCode::OK,
    })
}

async fn download(State(store): State<Store>, Path(digest): Path<String>) -> Result<Response, StatusCode> {
    let data = sqlx::query_scalar::<_, Option<Vec<u8>>>("SELECT data FROM images WHERE digest = ?")
        .bind(digest)
        .fetch_optional(&store.pool)
        .await
        .map_err(db_error)?
        .ok_or(StatusCode::NOT_FOUND)?
        .ok_or(StatusCode::GONE)?;
    Ok(([(header::CONTENT_TYPE, "application/octet-stream"), (header::CACHE_CONTROL, "no-store")], data).into_response())
}

async fn upload(
    State(store): State<Store>,
    Path(digest): Path<String>,
    data: Bytes,
) -> Result<StatusCode, StatusCode> {
    let supported = data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP");
    if !supported || digest != format!("{:x}", Sha256::digest(&data)) {
        return Err(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let _writer = store.writer.lock().await;
    let mut tx = store.pool.begin().await.map_err(db_error)?;
    // v2 满额时拒绝新写入, 不淘汰已经确认的附件, 也不把新图标记为永久过期.
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM history_origin)")
        .fetch_one(&mut *tx).await.map_err(db_error)? {
        let used: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(length(data)),0) FROM images WHERE digest != ?")
            .bind(&digest).fetch_one(&mut *tx).await.map_err(db_error)?;
        if used + data.len() as i64 > store.image_quota {
            return Err(StatusCode::INSUFFICIENT_STORAGE);
        }
    }
    // 单张超过整个限额时只记录过期状态, 不挤掉所有已有图片.
    let fits = data.len() as i64 <= store.image_quota;
    let result = sqlx::query("INSERT INTO images (digest, data, uploaded_at) VALUES (?, ?, ?) ON CONFLICT(digest) DO NOTHING")
        .bind(&digest)
        .bind(fits.then_some(data.as_ref()))
        .bind(crate::store::unix_timestamp_millis())
        .execute(&mut *tx).await.map_err(db_error)?;
    if result.rows_affected() == 0 {
        tx.rollback().await.map_err(db_error)?;
        return reserve_image(&store, &digest).await;
    }
    store.rotate_images(&mut tx).await.map_err(db_error)?;
    tx.commit().await.map_err(db_error)?;
    info!(bytes = data.len(), retained = fits, "图片上传完成");
    Ok(if fits { StatusCode::CREATED } else { StatusCode::GONE })
}

impl Store {
    pub(crate) async fn rotate_images(&self, tx: &mut Transaction<'_, Sqlite>) -> Result<(), sqlx::Error> {
        // SQLite 的 length(BLOB) 只读取长度. 按插入顺序保留能放下的最新连续区间.
        let result = sqlx::query(
            "WITH sizes AS (SELECT sequence, SUM(length(data)) OVER (ORDER BY sequence DESC) AS used \
             FROM images WHERE data IS NOT NULL AND NOT EXISTS(SELECT 1 FROM history_origin) \
             AND NOT EXISTS(SELECT 1 FROM notes WHERE instr(markdown, 'images/' || images.digest || '.webp') > 0)) \
             UPDATE images SET data = NULL WHERE sequence IN (SELECT sequence FROM sizes WHERE used > ?)",
        )
        .bind(self.image_quota)
        .execute(&mut **tx).await?;
        if result.rows_affected() > 0 {
            sqlx::query("DELETE FROM unreferenced_images WHERE digest IN (SELECT digest FROM images WHERE data IS NULL)")
                .execute(&mut **tx).await?;
            info!(expired = result.rows_affected(), "云端图片已轮换");
        }
        Ok(())
    }
}
