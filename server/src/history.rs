//! v2 只追加不可变便签版本. seq 仅用于分页, 不是判断编辑先后的依据.
use std::collections::BTreeSet;

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{Sqlite, Transaction};
use tracing::{error, info};
use uuid::Uuid;

use crate::{Store, image_cleanup::references};

const INVALID: StatusCode = StatusCode::UNPROCESSABLE_ENTITY;
const CHANGED: StatusCode = StatusCode::CONFLICT;
const PAGE: usize = 128;
const MAX_BODY: usize = 32 * 1024 * 1024;
type Tx<'a> = Transaction<'a, Sqlite>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Exchange {
    origin: Option<String>,
    cursor: i64,
    chain: String,
    objects: Vec<Object>,
}

#[derive(Deserialize, Serialize, sqlx::FromRow)]
pub struct Object {
    hash: String,
    body: String,
}

#[derive(Serialize)]
pub struct Page {
    origin: String,
    cursor: i64,
    chain: String,
    objects: Vec<Object>,
    more: bool,
}

// 完整数组的首项是标题, 子版本可以改用位掩码和有序变化值.
// 差量表示存活版本, 删除始终携带完整元数据. 各字段独立校验, 无需回放整个父链.
#[derive(Serialize, Deserialize)]
struct Meta(Vec<serde_json::Value>);

impl Meta {
    fn validate(&self, root: bool) -> Result<bool, StatusCode> {
        let values = &self.0;
        let (mask, changed, deleted) = match values.first() {
            Some(serde_json::Value::String(_)) if values.len() == 9 => {
                (255, &values[..8], values[8].as_bool().ok_or(INVALID)?)
            }
            Some(value) if !root => {
                let mask = value.as_u64().filter(|n| *n <= 255).ok_or(INVALID)?;
                (mask, &values[1..], false)
            }
            _ => return Err(INVALID),
        };
        if mask.count_ones() as usize != changed.len() {
            return Err(INVALID);
        }
        let fields = (0..8).filter(|i| mask & (1 << i) != 0);
        for (index, value) in fields.zip(changed) {
            let valid = match index {
                0 => value.as_str().is_some_and(|title| title.chars().count() <= 200),
                1 | 2 => value.is_string(),
                3 => value.as_array().is_some_and(|tags| {
                    tags.len() <= 16 && tags.iter().all(serde_json::Value::is_string)
                }),
                4 if value.is_null() => true,
                4..=6 => matches!(value.as_u64(), Some(1..=9_007_199_254_740_991)),
                7 => value.as_str().is_some_and(|device| !device.is_empty()),
                _ => false,
            };
            if !valid {
                return Err(INVALID);
            }
        }
        Ok(deleted)
    }
}

#[derive(Serialize, Deserialize)]
struct Version(
    String,
    Vec<String>,
    Meta,
    (usize, usize, String),
    Vec<String>,
);

fn digest(data: &str) -> String {
    format!("{:x}", Sha256::digest(data.as_bytes()))
}

fn failure(error: impl std::fmt::Display) -> StatusCode {
    error!(%error, "版本存储失败");
    StatusCode::INTERNAL_SERVER_ERROR
}

async fn append(tx: &mut Tx<'_>, obj: Object, chain: &mut String) -> Result<bool, StatusCode> {
    if digest(&obj.body) != obj.hash {
        return Err(INVALID);
    }
    let Version(id, parents, meta, (left, right, text), images) =
        serde_json::from_str(&obj.body).map_err(|_| INVALID)?;
    let deleted = meta.validate(parents.is_empty())?;
    if id.is_empty()
        || id.len() > 128
        || parents.len() > 2
        || images
            .iter()
            .any(|d| d.len() != 64 || !d.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err(INVALID);
    }
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM history WHERE hash=?)")
        .bind(&obj.hash)
        .fetch_one(&mut **tx)
        .await
        .map_err(failure)?
    {
        return Ok(false);
    }
    let mut base = 0;
    for (i, parent) in parents.iter().enumerate() {
        let units =
            sqlx::query_scalar::<_, i64>("SELECT units FROM history WHERE hash=? AND note_id=?")
                .bind(parent)
                .bind(&id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(failure)?
                .ok_or(INVALID)?;
        if i == 0 {
            base = units as usize;
        }
    }
    let kept = left.checked_add(right).ok_or(INVALID)?;
    let units = kept.saturating_add(text.encode_utf16().count());
    if kept > base || units > 2_000_000 || (deleted && units > 0) {
        return Err(INVALID);
    }
    *chain = digest(&format!("{chain}{}", obj.hash));
    // SQLite 使用 TEXT 保存原文, BLOB 保存 Zstd 帧. 摘要, 锚点与 HTTP 始终使用原始 JSON.
    let insert = sqlx::query("INSERT INTO history(hash,chain,note_id,units,body) VALUES(?,?,?,?,?)")
        .bind(obj.hash)
        .bind(&*chain)
        .bind(&id)
        .bind(units as i64);
    let insert = if obj.body.len() >= 4096
        && let Ok(packed) = zstd::bulk::compress(obj.body.as_bytes(), 3)
        && packed.len() < obj.body.len()
    {
        insert.bind(packed)
    } else {
        insert.bind(obj.body)
    };
    insert.execute(&mut **tx).await.map_err(failure)?;
    if !images.is_empty() {
        sqlx::query("INSERT OR IGNORE INTO history_images SELECT value, ? FROM json_each(?)")
            .bind(id)
            .bind(serde_json::to_string(&images).map_err(failure)?)
            .execute(&mut **tx)
            .await
            .map_err(failure)?;
    }
    Ok(true)
}

async fn bootstrap(tx: &mut Tx<'_>) -> Result<String, StatusCode> {
    let origin = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO history_origin VALUES (?)")
        .bind(&origin)
        .execute(&mut **tx)
        .await
        .map_err(failure)?;
    let mut chain = String::new();
    let rows = sqlx::query_as::<_, (String,String,String,String,String,String,Option<i64>,i64,i64,String)>(
        "SELECT id,title,markdown,color,group_name,tags_json,archived_at,created_at,modified_at,modified_by FROM notes ORDER BY revision")
        .fetch_all(&mut **tx).await.map_err(failure)?;
    for (id, title, text, color, group, tags, archive, created, modified, author) in rows {
        let images = references(&text)
            .map(str::to_owned)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let meta = Meta(vec![
            title.into(), color.into(), group.into(), serde_json::from_str(&tags).map_err(failure)?,
            archive.into(), created.into(), modified.into(), author.into(), false.into(),
        ]);
        add_root(
            tx,
            Version(id, vec![], meta, (0, 0, text), images),
            &mut chain,
        )
        .await?;
    }
    let deleted = sqlx::query_as::<_, (String, i64, String)>(
        "SELECT id,deleted_at,deleted_by FROM tombstones ORDER BY revision",
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(failure)?;
    for (id, at, by) in deleted {
        let meta = Meta(vec![
            "".into(), "".into(), "".into(), serde_json::json!([]), serde_json::Value::Null,
            at.into(), at.into(), by.into(), true.into(),
        ]);
        add_root(
            tx,
            Version(id, vec![], meta, (0, 0, String::new()), vec![]),
            &mut chain,
        )
        .await?;
    }
    info!(%origin, "已为旧快照建立版本根节点");
    Ok(origin)
}

async fn add_root(tx: &mut Tx<'_>, version: Version, chain: &mut String) -> Result<(), StatusCode> {
    let body = serde_json::to_string(&version).map_err(failure)?;
    append(
        tx,
        Object {
            hash: digest(&body),
            body,
        },
        chain,
    )
    .await?;
    Ok(())
}

impl Store {
    pub async fn exchange(&self, request: Exchange) -> Result<(Page, Option<i64>), StatusCode> {
        if request.objects.len() > PAGE
            || request.cursor < 0
            || (request.origin.is_none() && (request.cursor != 0 || !request.objects.is_empty()))
        {
            return Err(INVALID);
        }
        let _guard = self.writer.lock().await;
        let mut tx = self.pool.begin().await.map_err(failure)?;
        let origin = match sqlx::query_scalar::<_, String>("SELECT id FROM history_origin")
            .fetch_optional(&mut *tx)
            .await
            .map_err(failure)?
        {
            Some(id) => id,
            None if request.origin.is_some() => return Err(CHANGED),
            None => bootstrap(&mut tx).await?,
        };
        if request.origin.is_some_and(|id| id != origin) {
            return Err(CHANGED);
        }
        let anchor = if request.cursor == 0 {
            String::new()
        } else {
            sqlx::query_scalar("SELECT chain FROM history WHERE seq=?")
                .bind(request.cursor)
                .fetch_optional(&mut *tx)
                .await
                .map_err(failure)?
                .ok_or(CHANGED)?
        };
        if anchor != request.chain {
            return Err(CHANGED);
        }
        let mut chain =
            sqlx::query_scalar::<_, String>("SELECT chain FROM history ORDER BY seq DESC LIMIT 1")
                .fetch_optional(&mut *tx)
                .await
                .map_err(failure)?
                .unwrap_or_default();
        let mut changed = false;
        let mut submitted = BTreeSet::new();
        for obj in request.objects {
            submitted.insert(obj.hash.clone());
            changed |= append(&mut tx, obj, &mut chain).await?;
        }
        let last: i64 = sqlx::query_scalar("SELECT COALESCE(MAX(seq),0) FROM history")
            .fetch_one(&mut *tx)
            .await
            .map_err(failure)?;
        let mut page = Page {
            origin,
            cursor: request.cursor,
            chain: anchor,
            objects: vec![],
            more: false,
        };
        let mut bytes = 0;
        while page.cursor < last && page.objects.len() < PAGE && bytes < 256 * 1024 {
            let (hash, body, compressed, chain) = sqlx::query_as::<_, (String, Vec<u8>, bool, String)>(
                "SELECT hash, CAST(body AS BLOB), typeof(body)='blob', chain FROM history WHERE seq=?",
            )
            .bind(page.cursor + 1)
            .fetch_one(&mut *tx)
            .await
            .map_err(failure)?;
            // 本次上传的对象只回送摘要. 丢失确认后重拉仍可获得完整正文.
            let body = if submitted.contains(&hash) {
                String::new()
            } else {
                let raw = if compressed {
                    zstd::bulk::decompress(&body, MAX_BODY).map_err(failure)?
                } else {
                    body
                };
                let body = String::from_utf8(raw).map_err(failure)?;
                if digest(&body) != hash {
                    return Err(failure("历史对象摘要不匹配"));
                }
                body
            };
            bytes += body.len();
            page.objects.push(Object { hash, body });
            page.cursor += 1;
            page.chain = chain;
        }
        page.more = page.cursor < last;
        tx.commit().await.map_err(failure)?;
        Ok((page, changed.then_some(last)))
    }
}
