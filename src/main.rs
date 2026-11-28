//! Quadlet Manager: web UI for analysing and editing podman Quadlet `.container` dependencies.
//!
//! Environment:
//! - `QM_QUADLET_DIR`: directory holding the `.container` files (default `/etc/containers/systemd`)
//! - `QM_LISTEN`: listen address (default `127.0.0.1:8600`)

mod quadlet;
mod store;
mod unitfile;
mod web;

use std::env;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use tokio::net::TcpListener;
use tokio::signal::unix::{SignalKind, signal};

use crate::store::Store;

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let dir = PathBuf::from(env_or("QM_QUADLET_DIR", "/etc/containers/systemd"));
    let listen = env_or("QM_LISTEN", "127.0.0.1:8600");

    if !dir.is_dir() {
        eprintln!(
            "warning: QM_QUADLET_DIR is not a directory: {}",
            dir.display()
        );
    }
    let listener = match TcpListener::bind(&listen).await {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("error: cannot listen on {listen}: {error}");
            return ExitCode::FAILURE;
        }
    };
    eprintln!(
        "Quadlet Manager on http://{listen} (dir: {})",
        dir.display()
    );

    let app = web::router(Arc::new(Store::new(dir)));
    match axum::serve(listener, app)
        .with_graceful_shutdown(shutdown())
        .await
    {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

fn env_or(key: &str, default: &str) -> String {
    env::var(key)
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| default.to_owned())
}

async fn shutdown() {
    let mut terminate = signal(SignalKind::terminate()).expect("install SIGTERM handler");
    tokio::select! {
        _ = terminate.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}
