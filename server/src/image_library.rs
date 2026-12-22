use std::collections::{HashMap, HashSet};

use axum::{Json, extract::State, http::StatusCode};
use serde::{Deserialize, Serialize};
use sqlx::{Sqlite, Transaction};
use tracing::{error, info};

use crate::{Store, image_cleanup::references};

#[derive(Serialize, Clone)]
struct Source {
    id: String,
    title: String,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Entry {
    digest: String,
    sequence: i64,
    size: Option<i64>,
    uploaded_at: Option<i64>,
    since: Option<i64>,
    #[sqlx(skip)]
    notes: Vec<Source>,
}

#[derive(Serialize)]
pub(crate) struct Inventory {
    quota: i64,
    images: Vec<Entry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Removal {
    digest: String,
    sequence: i64,
    note_ids: Vec<String>,
    force: bool,
}

fn db_error(cause: sqlx::Error) -> StatusCode {
    error!(%cause, "读取或清理云端附件失败");
    StatusCode::INTERNAL_SERVER_ERROR
}

// 与定期清理使用相同的保守匹配. 同一便签重复插图只计一次.
async fn sources(tx: &mut Transaction<'_, Sqlite>) -> Result<HashMap<String, Vec<Source>>, StatusCode> {
    let rows = sqlx::query_as::<_, (String, String, String)>(
        "SELECT id, title, markdown FROM notes WHERE instr(markdown, 'images/') > 0 AND NOT EXISTS(SELECT 1 FROM history_origin) \
         UNION ALL SELECT note_id, '历史版本', 'images/' || digest || '.webp' FROM history_images",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(db_error)?;
    let mut result = HashMap::<String, Vec<Source>>::new();
    for (id, title, markdown) in rows {
        let note = Source { id, title };
        for digest in references(&markdown).collect::<HashSet<_>>() {
            result.entry(digest.to_owned()).or_default().push(note.clone());
        }
    }
    Ok(result)
}

pub(crate) async fn list(State(store): State<Store>) -> Result<Json<Inventory>, StatusCode> {
    let mut tx = store.pool.begin().await.map_err(db_error)?;
    let mut notes = sources(&mut tx).await?;
    // length(BLOB) 不载入原图. 已过期的摘要也返回, 供持有本地副本的设备识别.
    let mut images = sqlx::query_as::<_, Entry>(
        "SELECT digest, sequence, length(data) AS size, uploaded_at, since FROM images \
         LEFT JOIN unreferenced_images USING (digest)",
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(db_error)?;
    tx.commit().await.map_err(db_error)?;
    for image in &mut images {
        image.notes = notes.remove(&image.digest).unwrap_or_default();
    }
    Ok(Json(Inventory { quota: store.image_quota, images }))
}

pub(crate) async fn remove(
    State(store): State<Store>,
    Json(items): Json<Vec<Removal>>,
) -> Result<Json<Vec<String>>, StatusCode> {
    if items.is_empty() || items.len() > 512 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let _writer = store.writer.lock().await;
    let mut tx = store.pool.begin().await.map_err(db_error)?;
    let notes = sources(&mut tx).await?;
    let mut removed = Vec::new();
    let mut forced = 0;
    for item in items {
        // 锁内复核, 即使强删也不能波及用户确认后新增的引用或重传的同名附件.
        let current = notes.get(&item.digest).map(Vec::as_slice).unwrap_or_default();
        if !current.is_empty() && !item.force
            || current.len() != item.note_ids.len()
            || current.iter().any(|note| !item.note_ids.contains(&note.id))
        {
            continue;
        }
        let statement = if item.force {
            // 与超额轮换一样保留 410, 避免离线设备再次上传强删的图片.
            "UPDATE images SET data = NULL WHERE digest = ? AND sequence = ? AND data IS NOT NULL"
        } else {
            "DELETE FROM images WHERE digest = ? AND sequence = ? AND data IS NOT NULL"
        };
        let result = sqlx::query(statement)
            .bind(&item.digest)
            .bind(item.sequence)
            .execute(&mut *tx)
            .await
            .map_err(db_error)?;
        if result.rows_affected() == 0 {
            continue;
        }
        if item.force {
            sqlx::query("DELETE FROM unreferenced_images WHERE digest = ?")
                .bind(&item.digest)
                .execute(&mut *tx)
                .await
                .map_err(db_error)?;
            forced += 1;
        }
        removed.push(item.digest);
    }
    tx.commit().await.map_err(db_error)?;
    info!(removed = removed.len(), forced, "手动清理云端图片完成");
    Ok(Json(removed))
}
