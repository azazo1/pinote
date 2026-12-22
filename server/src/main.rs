use std::{net::SocketAddr, path::PathBuf};

use clap::Parser;
use pinote_sync_server::{Store, build_router, prepare_server_files};
use tracing::{info, warn};
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(name = "pinote-sync-server", version, about = "Pinote 自托管同步服务")]
struct Cli {
    #[arg(long, env = "PINOTE_HOST", default_value = "127.0.0.1")]
    host: std::net::IpAddr,
    #[arg(long, env = "PINOTE_PORT", default_value_t = 8787)]
    port: u16,
    #[arg(long, env = "PINOTE_DATA_DIR", default_value = "./data")]
    data_dir: PathBuf,
    #[arg(long, env = "PINOTE_TOKEN_FILE")]
    token_file: Option<PathBuf>,
    /// 云端图片总容量 (MiB), 0 表示不保留图片. 单张最大 16 MiB.
    #[arg(long, env = "PINOTE_IMAGE_QUOTA_MIB", default_value_t = 1024)]
    image_quota_mib: u32,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    init_tracing();

    let files = prepare_server_files(&cli.data_dir, cli.token_file.as_deref()).await?;
    if files.token_created {
        info!(token_file = %files.token_file.display(), "已生成新的访问令牌文件");
    }

    let database_path = cli.data_dir.join("pinote.db");
    let store = Store::open_with_image_quota(&database_path, i64::from(cli.image_quota_mib) * 1024 * 1024).await?;
    let cleanup = tokio::spawn(store.clone().run_image_cleanup());
    let app = build_router(store, &files.token);
    let address = SocketAddr::new(cli.host, cli.port);
    let listener = tokio::net::TcpListener::bind(address).await?;
    info!(%address, data_dir = %cli.data_dir.display(), image_quota_mib = cli.image_quota_mib, "Pinote 同步服务已启动");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    cleanup.abort();
    info!("Pinote 同步服务已停止");
    Ok(())
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(true)
        .init();
}

#[cfg(unix)]
async fn shutdown_signal() {
    use tokio::signal::unix::{SignalKind, signal};

    let interrupt = async {
        if let Err(cause) = tokio::signal::ctrl_c().await {
            warn!(error = %cause, "无法监听中断信号");
        }
    };
    let terminate = async {
        match signal(SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(cause) => warn!(error = %cause, "无法监听终止信号"),
        }
    };
    tokio::select! {
        () = interrupt => {},
        () = terminate => {},
    }
}

#[cfg(not(unix))]
async fn shutdown_signal() {
    if let Err(cause) = tokio::signal::ctrl_c().await {
        warn!(error = %cause, "无法监听中断信号");
    }
}
