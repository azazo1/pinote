use std::{path::Path, time::Duration};

use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
};
use http_body_util::BodyExt;
use pinote_sync_server::{Store, build_router, model::SyncResponse};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tower::ServiceExt;

const TOKEN: &str = "integration-test-token";

async fn test_app(path: &Path) -> Router {
    let store = Store::open(path).await.expect("测试数据库应成功打开");
    build_router(store, TOKEN)
}

async fn send_sync(app: Router, token: &str, payload: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri("/v1/sync")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(payload.to_string()))
        .expect("测试请求应有效");
    let response = app.oneshot(request).await.expect("路由请求应成功");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("响应体应可读取")
        .to_bytes();
    let body = serde_json::from_slice(&bytes).expect("响应体应为 JSON");
    (status, body)
}

fn change(id: &str, title: &str, markdown: &str, base_revision: i64, modified_at: i64) -> Value {
    json!({
        "id": id,
        "title": title,
        "markdown": markdown,
        "color": "lemon",
        "groupName": "工作",
        "tags": ["重要", "本周"],
        "archivedAt": null,
        "baseRevision": base_revision,
        "createdAt": 500,
        "modifiedAt": modified_at,
        "modifiedBy": "device-a"
    })
}

fn request(changes: Vec<Value>, deletions: Vec<Value>) -> Value {
    json!({
        "deviceId": "device-a",
        "changes": changes,
        "deletions": deletions
    })
}

#[tokio::test]
async fn health_and_readiness_are_public_but_sync_requires_authentication() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let app = test_app(&directory.path().join("pinote.db")).await;

    for path in ["/healthz", "/readyz"] {
        let response = app
            .clone()
            .oneshot(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    let (status, _) = send_sync(app, "wrong-token", request(Vec::new(), Vec::new())).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn history_bootstrap_and_anchor_survive_replay_and_detect_rollback() {
    let directory = TempDir::new().unwrap();
    let path = directory.path().join("pinote.db");
    let app = test_app(&path).await;
    let legacy = request(vec![change("a", "迁移", "旧正文", 0, 1000)], vec![]);
    assert_eq!(send_sync(app.clone(), TOKEN, legacy.clone()).await.0, StatusCode::OK);
    async fn exchange(app: &Router, value: Value) -> (StatusCode, Value) {
        let req = Request::builder().method("POST").uri("/v2/sync")
            .header("authorization", format!("Bearer {TOKEN}"))
            .header("content-type", "application/json").body(Body::from(value.to_string())).unwrap();
        let response = app.clone().oneshot(req).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }
    let start = json!({"origin":null, "cursor":0, "chain":"", "objects":[]});
    let (status, page) = exchange(&app, start.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["cursor"], 1);
    let root = &page["objects"][0];
    let mut version: Value = serde_json::from_str(root["body"].as_str().unwrap()).unwrap();
    assert_eq!(version[3][2], "旧正文");
    assert_eq!(send_sync(app.clone(), TOKEN, legacy).await.0, StatusCode::UPGRADE_REQUIRED);
    let mut req = json!({"origin":page["origin"], "cursor":1, "chain":page["chain"], "objects":[]});
    let object = |value: &Value| {
        let body = value.to_string();
        json!({"hash":format!("{:x}", Sha256::digest(body.as_bytes())), "body":body})
    };
    version[1] = json!([root["hash"]]);
    for invalid in [json!([256]), json!([64]), json!([0,0]), json!([8,null]), json!([16,false]), json!([64,9007199254740992_i64])] {
        version[2] = invalid;
        req["objects"] = json!([object(&version)]);
        assert_eq!(exchange(&app, req.clone()).await.0, StatusCode::UNPROCESSABLE_ENTITY);
    }
    version[2] = json!([93,"","",[],null,1050]);
    version[3] = json!([0,2,"新"]);
    let update = object(&version);
    version[1] = json!(["missing"]);
    req["objects"] = json!([update, object(&version)]);
    assert_eq!(exchange(&app, req.clone()).await.0, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(exchange(&app, start.clone()).await.1, page);
    req["objects"] = json!([update]);
    let (_, ack) = exchange(&app, req.clone()).await;
    assert_eq!(ack["cursor"], 2);
    assert_eq!(ack["objects"][0]["body"], "");
    let restarted = test_app(&path).await;
    assert_eq!(exchange(&restarted, req.clone()).await.1, ack);
    assert_eq!(exchange(&restarted, start).await.1["objects"][1], update);
    // 同一实例的游标越界, 或相同游标但历史不同, 都不能接收写入.
    req["cursor"] = json!(3);
    assert_eq!(exchange(&restarted, req.clone()).await.0, StatusCode::CONFLICT);
    req["cursor"] = json!(2);
    assert_eq!(exchange(&restarted, req).await.0, StatusCode::CONFLICT);
}

#[tokio::test]
async fn large_versions_use_zstd_only_on_disk_and_reopen_as_json() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("pinote.db");
    let app = test_app(&file).await;
    let text = "便签😀\r\n".repeat(2048);
    let legacy = request(vec![change("a", "长文本", &text, 0, 1000), change("b", "短文本", "abc", 0, 1001)], vec![]);
    assert_eq!(send_sync(app.clone(), TOKEN, legacy).await.0, StatusCode::OK);
    let pull = |app: Router| async move {
        let req = Request::builder().method("POST").uri("/v2/sync")
            .header("authorization", format!("Bearer {TOKEN}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"origin":null,"cursor":0,"chain":"","objects":[]}).to_string())).unwrap();
        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], "application/json");
        assert!(!response.headers().contains_key("content-encoding"));
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice::<Value>(&bytes).unwrap()
    };
    let expected = pull(app).await;
    let db = sqlx::SqlitePool::connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(&file).read_only(true)).await.unwrap();
    let rows = sqlx::query_as::<_, (String, Vec<u8>)>("SELECT typeof(body), CAST(body AS BLOB) FROM history ORDER BY note_id")
        .fetch_all(&db).await.unwrap();
    assert_eq!(rows[0].0, "blob");
    assert!(rows[0].1.len() < text.len());
    assert_eq!(rows[1].0, "text");
    let body = zstd::bulk::decompress(&rows[0].1, 1024 * 1024).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()[3][2], text);
    assert_eq!(pull(test_app(&file).await).await, expected);
}

#[tokio::test]
async fn history_quota_never_evicts_a_confirmed_image() {
    let dir = TempDir::new().unwrap();
    let file = dir.path().join("pinote.db");
    let app = build_router(Store::open_with_image_quota(&file, 13).await.unwrap(), TOKEN);
    let init = Request::builder().method("POST").uri("/v2/sync")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .body(Body::from(json!({"origin":null,"cursor":0,"chain":"","objects":[]}).to_string())).unwrap();
    assert_eq!(app.clone().oneshot(init).await.unwrap().status(), StatusCode::OK);
    let image = |method: &str, byte: u8| {
        let data = [b"RIFFxxxxWEBP".as_slice(), &[byte]].concat();
        Request::builder().method(method).uri(format!("/v1/images/{:x}", Sha256::digest(&data)))
            .header("authorization", format!("Bearer {TOKEN}")).body(Body::from(data)).unwrap()
    };
    assert_eq!(app.clone().oneshot(image("PUT", 1)).await.unwrap().status(), StatusCode::CREATED);
    assert_eq!(app.oneshot(image("PUT", 2)).await.unwrap().status(), StatusCode::INSUFFICIENT_STORAGE);
    let restarted = build_router(Store::open_with_image_quota(&file, 0).await.unwrap(), TOKEN);
    assert_eq!(restarted.oneshot(image("GET", 1)).await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn image_rotation_keeps_upload_order_and_expiration_across_restarts() {
    let directory = TempDir::new().unwrap();
    let path = directory.path().join("pinote.db");
    let data = |id: u8| [b"RIFF\x05\0\0\0WEBP".as_slice(), &[id]].concat();
    let image = |method: &str, id: u8, body: Vec<u8>| {
        Request::builder()
            .method(method)
            .uri(format!("/v1/images/{:x}", Sha256::digest(data(id))))
            .header("authorization", format!("Bearer {TOKEN}"))
            .body(Body::from(body)).unwrap()
    };
    let app = build_router(Store::open_with_image_quota(&path, 26).await.unwrap(), TOKEN);
    let mut unauthorized = image("PUT", 1, data(1));
    unauthorized.headers_mut().remove("authorization");
    assert_eq!(app.clone().oneshot(unauthorized).await.unwrap().status(), StatusCode::UNAUTHORIZED);
    assert_eq!(app.clone().oneshot(image("PUT", 1, data(2))).await.unwrap().status(), StatusCode::UNPROCESSABLE_ENTITY);
    for id in [1, 2, 1, 3] {
        assert!(app.clone().oneshot(image("PUT", id, data(id))).await.unwrap().status().is_success());
    }
    for method in ["HEAD", "GET", "PUT"] {
        assert_eq!(app.clone().oneshot(image(method, 1, data(1))).await.unwrap().status(), StatusCode::GONE);
    }
    assert_eq!(app.clone().oneshot(image("HEAD", 4, vec![])).await.unwrap().status(), StatusCode::NOT_FOUND);
    assert_eq!(app.oneshot(image("HEAD", 2, vec![])).await.unwrap().status(), StatusCode::OK);
    let app = build_router(Store::open_with_image_quota(&path, 13).await.unwrap(), TOKEN);
    assert_eq!(app.clone().oneshot(image("GET", 2, vec![])).await.unwrap().status(), StatusCode::GONE);
    let response = app.oneshot(image("GET", 3, vec![])).await.unwrap();
    assert_eq!(response.into_body().collect().await.unwrap().to_bytes(), data(3));
}

#[tokio::test]
async fn image_library_rechecks_references_and_distinguishes_forced_removal() {
    let directory = TempDir::new().unwrap();
    let app = test_app(&directory.path().join("pinote.db")).await;
    let data = b"RIFFxxxxWEBPtest";
    let digest = format!("{:x}", Sha256::digest(data));
    let upload = || Request::builder().method("PUT").uri(format!("/v1/images/{digest}"))
        .header("authorization", format!("Bearer {TOKEN}"))
        .body(Body::from(data.as_slice())).unwrap();
    let library = |body: Option<Value>| {
        let app = app.clone();
        async move {
            let req = Request::builder().method(if body.is_some() { "POST" } else { "GET" })
                .uri("/v1/images").header("authorization", format!("Bearer {TOKEN}"))
                .header("content-type", "application/json")
                .body(Body::from(body.unwrap_or_default().to_string())).unwrap();
            let response = app.oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            serde_json::from_slice::<Value>(&response.into_body().collect().await.unwrap().to_bytes()).unwrap()
        }
    };
    assert_eq!(app.clone().oneshot(upload()).await.unwrap().status(), StatusCode::CREATED);
    let list = library(None).await;
    assert_eq!(list["images"][0]["size"], data.len());
    let mut item = json!({ "digest": digest, "sequence": list["images"][0]["sequence"], "noteIds": [], "force": false });
    assert_eq!(library(Some(json!([item]))).await, json!([digest]));
    assert_eq!(app.clone().oneshot(upload()).await.unwrap().status(), StatusCode::CREATED);
    assert_eq!(library(Some(json!([item]))).await, json!([]));
    item["sequence"] = library(None).await["images"][0]["sequence"].clone();
    let markdown = format!("![](images/{digest}.webp)").repeat(2);
    let note = change("a", "示例", &markdown, 0, 1000);
    assert_eq!(send_sync(app.clone(), TOKEN, request(vec![note], vec![])).await.0, StatusCode::OK);
    assert_eq!(library(None).await["images"][0]["notes"].as_array().unwrap().len(), 1);
    assert_eq!(library(Some(json!([item]))).await, json!([]));
    item["force"] = json!(true);
    assert_eq!(library(Some(json!([item]))).await, json!([]));
    item["noteIds"] = json!(["a"]);
    assert_eq!(library(Some(json!([item]))).await, json!([digest]));
    assert_eq!(app.clone().oneshot(upload()).await.unwrap().status(), StatusCode::GONE);
    assert!(library(None).await["images"][0]["size"].is_null());
}

#[tokio::test]
async fn cleanup_waits_for_the_last_reference_and_allows_reupload() {
    let directory = TempDir::new().unwrap();
    let path = directory.path().join("pinote.db");
    let store = Store::open(&path).await.unwrap();
    let app = build_router(store.clone(), TOKEN);
    let data = b"RIFFxxxxWEBPtest";
    let digest = format!("{:x}", Sha256::digest(data));
    let image = |method: &str| {
        Request::builder()
            .method(method)
            .uri(format!("/v1/images/{digest}"))
            .header("authorization", format!("Bearer {TOKEN}"))
            .body(Body::from(data.as_slice())).unwrap()
    };
    let markdown = format!("![图[1]|72](<images/{digest}.webp>)");
    let db = sqlx::SqlitePool::connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(&path)).await.unwrap();
    let age = || sqlx::query("UPDATE unreferenced_images SET since = 1").execute(&db);
    assert_eq!(app.clone().oneshot(image("PUT")).await.unwrap().status(), StatusCode::CREATED);
    assert_eq!(store.clean_images().await.unwrap(), 0);
    assert_eq!(age().await.unwrap().rows_affected(), 1);

    // 缺图菜单探测不能延长云端图片的保护期.
    let mut preview = image("HEAD");
    preview.headers_mut().insert("x-pinote-preview", "1".parse().unwrap());
    assert_eq!(app.clone().oneshot(preview).await.unwrap().status(), StatusCode::OK);
    assert_eq!(age().await.unwrap().rows_affected(), 1);

    // 重新上传前的探测与正文提交之间也需要保护.
    assert_eq!(app.clone().oneshot(image("HEAD")).await.unwrap().status(), StatusCode::OK);
    assert_eq!(store.clean_images().await.unwrap(), 0);
    let mut archived = change("b", "归档", &markdown, 0, 1000);
    archived["archivedAt"] = json!(1000);
    let (status, _) = send_sync(app.clone(), TOKEN, request(vec![change("a", "首张", &markdown, 0, 1000), archived], vec![])).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(age().await.unwrap().rows_affected(), 0);
    let delete_first = json!({ "id": "a", "baseRevision": 1, "deletedAt": 2000 });
    let (status, _) = send_sync(app.clone(), TOKEN, request(vec![], vec![delete_first])).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(store.clean_images().await.unwrap(), 0);
    assert_eq!(age().await.unwrap().rows_affected(), 0);

    let (status, _) = send_sync(app.clone(), TOKEN, request(vec![change("b", "归档", "", 2, 3000)], vec![])).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(store.clean_images().await.unwrap(), 0);
    assert_eq!(store.clean_images().await.unwrap(), 0);
    assert_eq!(age().await.unwrap().rows_affected(), 1);
    let restarted = Store::open(&path).await.unwrap();
    assert_eq!(restarted.clean_images().await.unwrap(), 1);
    assert_eq!(app.clone().oneshot(image("GET")).await.unwrap().status(), StatusCode::NOT_FOUND);
    assert_eq!(app.oneshot(image("PUT")).await.unwrap().status(), StatusCode::CREATED);
    assert_eq!(restarted.clean_images().await.unwrap(), 0);
}

#[tokio::test]
async fn server_sent_events_require_authentication_and_report_committed_revisions() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let app = test_app(&directory.path().join("pinote.db")).await;

    let unauthorized = app
        .clone()
        .oneshot(Request::builder().uri("/v1/events").body(Body::empty()).unwrap())
        .await
        .expect("事件流鉴权请求应成功");
    assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);

    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/v1/events")
                .header("authorization", format!("Bearer {TOKEN}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .expect("事件流请求应成功");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let mut body = response.into_body();
    let ready = tokio::time::timeout(Duration::from_secs(1), body.frame())
        .await
        .expect("事件流应及时建立")
        .expect("事件流应包含就绪事件")
        .expect("就绪事件应可读取");
    assert_eq!(ready.data_ref().unwrap(), "event: ready\n\n");

    send_sync(
        app,
        TOKEN,
        request(vec![change("note-1", "标题", "内容", 0, 1_000)], Vec::new()),
    )
    .await;
    let changed = tokio::time::timeout(Duration::from_secs(1), body.frame())
        .await
        .expect("提交后应及时发送事件")
        .expect("事件流应包含变更事件")
        .expect("变更事件应可读取");
    assert_eq!(changed.data_ref().unwrap(), "event: changed\ndata: 1\n\n");
}

#[tokio::test]
async fn revisions_update_and_stale_changes_create_an_idempotent_conflict_copy() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let app = test_app(&directory.path().join("pinote.db")).await;

    let mut initial = change("note-1", "标题", "初稿", 0, 1_000);
    initial["createdAt"] = json!(900);
    let (status, created) = send_sync(app.clone(), TOKEN, request(vec![initial], Vec::new())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(created["notes"][0]["revision"], 1);
    assert_eq!(created["notes"][0]["createdAt"], 900);
    assert_eq!(created["notes"][0]["groupName"], "工作");
    assert_eq!(created["notes"][0]["tags"], json!(["重要", "本周"]));

    let (_, updated) = send_sync(
        app.clone(),
        TOKEN,
        request(vec![change("note-1", "标题", "服务器版本", 1, 2_000)], Vec::new()),
    )
    .await;
    assert_eq!(updated["notes"][0]["revision"], 2);
    assert_eq!(updated["notes"][0]["createdAt"], 900);

    let stale_request = request(
        vec![change("note-1", "标题", "离线版本", 1, 3_000)],
        Vec::new(),
    );
    let (_, conflicted) = send_sync(app.clone(), TOKEN, stale_request.clone()).await;
    assert_eq!(conflicted["notes"].as_array().unwrap().len(), 2);
    assert_eq!(conflicted["conflicts"].as_array().unwrap().len(), 1);
    assert_eq!(conflicted["conflicts"][0]["revision"], 3);
    assert_eq!(conflicted["notes"][0]["markdown"], "服务器版本");
    assert_eq!(conflicted["conflicts"][0]["groupName"], "工作");
    assert_eq!(conflicted["conflicts"][0]["tags"], json!(["重要", "本周"]));

    let (_, retried) = send_sync(app, TOKEN, stale_request).await;
    assert_eq!(retried["notes"].as_array().unwrap().len(), 2);
    assert_eq!(retried["conflicts"].as_array().unwrap().len(), 1);
    assert_eq!(retried["conflicts"][0]["revision"], 3);
}

#[tokio::test]
async fn stale_deletion_preserves_newer_note_and_current_deletion_creates_tombstone() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let app = test_app(&directory.path().join("pinote.db")).await;
    send_sync(
        app.clone(),
        TOKEN,
        request(vec![change("note-1", "标题", "初稿", 0, 1_000)], Vec::new()),
    )
    .await;
    send_sync(
        app.clone(),
        TOKEN,
        request(vec![change("note-1", "标题", "新稿", 1, 2_000)], Vec::new()),
    )
    .await;

    let stale_delete = json!({ "id": "note-1", "baseRevision": 1, "deletedAt": 3_000 });
    let (_, preserved) = send_sync(
        app.clone(),
        TOKEN,
        request(Vec::new(), vec![stale_delete]),
    )
    .await;
    assert_eq!(preserved["notes"].as_array().unwrap().len(), 1);
    assert!(preserved["deleted"].as_array().unwrap().is_empty());

    let current_delete = json!({ "id": "note-1", "baseRevision": 2, "deletedAt": 4_000 });
    let (_, deleted) = send_sync(
        app,
        TOKEN,
        request(Vec::new(), vec![current_delete]),
    )
    .await;
    assert!(deleted["notes"].as_array().unwrap().is_empty());
    assert_eq!(deleted["deleted"][0]["revision"], 3);
}

#[tokio::test]
async fn migration_sets_one_creation_time_for_existing_notes() {
    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    sqlx::raw_sql(include_str!("../migrations/0001_initial.sql"))
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO notes (id, title, markdown, color, revision, modified_at, modified_by) \
         VALUES ('a', '', '', 'lemon', 1, 1000, 'a'), ('b', '', '', 'lemon', 2, 2000, 'b')",
    )
    .execute(&pool)
    .await
    .unwrap();

    let now = || std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as i64;
    let before = now();
    sqlx::raw_sql(include_str!("../migrations/0004_note_created_at.sql"))
        .execute(&pool)
        .await
        .unwrap();
    let after = now();
    let rows = sqlx::query_as::<_, (i64, i64)>(
        "SELECT created_at, modified_at FROM notes ORDER BY revision",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    let created_at = rows[0].0;
    assert!((before..=after).contains(&created_at));
    assert_eq!(rows, [(created_at, 1000), (created_at, 2000)]);
}

#[tokio::test]
async fn sqlite_data_and_migrations_survive_service_restart() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let database_path = directory.path().join("pinote.db");
    {
        let app = test_app(&database_path).await;
        let (status, _) = send_sync(
            app,
            TOKEN,
            request(vec![change("note-1", "重启测试", "保留内容", 0, 1_000)], Vec::new()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    let app = test_app(&database_path).await;
    let (_, snapshot) = send_sync(app, TOKEN, request(Vec::new(), Vec::new())).await;
    let parsed: SyncResponse = serde_json::from_value(snapshot).expect("响应协议应保持稳定");
    assert_eq!(parsed.notes.len(), 1);
    assert_eq!(parsed.notes[0].markdown, "保留内容");
    assert_eq!(parsed.notes[0].group_name, "工作");
    assert_eq!(parsed.notes[0].tags, vec!["重要", "本周"]);
}

#[tokio::test]
async fn invalid_payload_is_rejected_without_mutating_snapshot() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let app = test_app(&directory.path().join("pinote.db")).await;
    let invalid = json!({
        "deviceId": "device-a",
        "changes": [change("note-1", "标题", "内容", 0, 1_000), change("note-1", "标题", "重复", 0, 2_000)],
        "deletions": []
    });
    let (status, _) = send_sync(app.clone(), TOKEN, invalid).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);

    let mut missing = change("note-1", "标题", "内容", 0, 1_000);
    missing.as_object_mut().unwrap().remove("createdAt");
    let mut null = missing.clone();
    null["createdAt"] = Value::Null;
    for invalid in [missing, null] {
        let (status, _) = send_sync(app.clone(), TOKEN, request(vec![invalid], Vec::new())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    let (_, snapshot) = send_sync(app, TOKEN, request(Vec::new(), Vec::new())).await;
    assert!(snapshot["notes"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn note_metadata_updates_revision_and_participates_in_conflict_identity() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let app = test_app(&directory.path().join("pinote.db")).await;
    send_sync(
        app.clone(),
        TOKEN,
        request(vec![change("note-1", "标题", "内容", 0, 1_000)], Vec::new()),
    )
    .await;

    let mut updated = change("note-1", "标题", "内容", 1, 2_000);
    updated["groupName"] = json!("个人");
    updated["tags"] = json!(["稍后", "引号\"与\\路径"]);
    updated["archivedAt"] = json!(1_900);
    let (_, response) = send_sync(
        app.clone(),
        TOKEN,
        request(vec![updated], Vec::new()),
    )
    .await;
    assert_eq!(response["notes"][0]["revision"], 2);
    assert_eq!(response["notes"][0]["groupName"], "个人");
    assert_eq!(response["notes"][0]["archivedAt"], 1_900);
    assert_eq!(
        response["notes"][0]["tags"],
        json!(["稍后", "引号\"与\\路径"])
    );

    let mut stale_a = change("note-1", "标题", "内容", 1, 3_000);
    stale_a["groupName"] = json!("归档");
    stale_a["tags"] = json!(["甲"]);
    let mut stale_b = stale_a.clone();
    stale_b["tags"] = json!(["乙"]);
    let (_, first) = send_sync(
        app.clone(),
        TOKEN,
        request(vec![stale_a], Vec::new()),
    )
    .await;
    let (_, second) = send_sync(app, TOKEN, request(vec![stale_b], Vec::new())).await;
    assert_eq!(first["conflicts"].as_array().unwrap().len(), 1);
    assert_eq!(second["conflicts"].as_array().unwrap().len(), 1);
    assert_ne!(first["conflicts"][0]["id"], second["conflicts"][0]["id"]);
}

#[tokio::test]
async fn group_and_tag_limits_are_validated() {
    let directory = TempDir::new().expect("临时目录应创建成功");
    let app = test_app(&directory.path().join("pinote.db")).await;

    let mut invalid_group = change("note-1", "标题", "内容", 0, 1_000);
    invalid_group["groupName"] = json!("组".repeat(81));
    let (group_status, _) = send_sync(
        app.clone(),
        TOKEN,
        request(vec![invalid_group], Vec::new()),
    )
    .await;
    assert_eq!(group_status, StatusCode::UNPROCESSABLE_ENTITY);

    for (index, group_name) in [" Work ", "bad\nname", "bad\0name"].into_iter().enumerate() {
        let mut invalid_group = change(
            &format!("invalid-group-{index}"),
            "标题",
            "内容",
            0,
            1_100 + index as i64,
        );
        invalid_group["groupName"] = json!(group_name);
        let (status, _) = send_sync(
            app.clone(),
            TOKEN,
            request(vec![invalid_group], Vec::new()),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }

    let mut invalid_tags = change("note-2", "标题", "内容", 0, 2_000);
    invalid_tags["tags"] = json!((0..17).map(|index| format!("标签{index}")).collect::<Vec<_>>());
    let (tag_status, _) = send_sync(
        app.clone(),
        TOKEN,
        request(vec![invalid_tags], Vec::new()),
    )
    .await;
    assert_eq!(tag_status, StatusCode::UNPROCESSABLE_ENTITY);

    let mut invalid_tag_length = change("note-3", "标题", "内容", 0, 3_000);
    invalid_tag_length["tags"] = json!(["签".repeat(41)]);
    let (tag_length_status, _) = send_sync(
        app.clone(),
        TOKEN,
        request(vec![invalid_tag_length], Vec::new()),
    )
    .await;
    assert_eq!(tag_length_status, StatusCode::UNPROCESSABLE_ENTITY);

    for (index, tags) in [
        json!([""]),
        json!(["Rust", "rust"]),
        json!(["bad\nvalue"]),
        json!(["#Rust"]),
    ]
    .into_iter()
    .enumerate()
    {
        let mut invalid_tag = change(
            &format!("invalid-tag-{index}"),
            "标题",
            "内容",
            0,
            4_000 + index as i64,
        );
        invalid_tag["tags"] = tags;
        let (status, _) = send_sync(
            app.clone(),
            TOKEN,
            request(vec![invalid_tag], Vec::new()),
        )
        .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }
}
