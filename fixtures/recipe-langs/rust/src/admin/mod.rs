use axum::{routing::get, Router};

use crate::users;

const PREFIX: &str = "/admin";

pub fn routes() -> Router {
    Router::new().nest(PREFIX, inner())
}

fn inner() -> Router {
    Router::new().route("/stats", get(stats)).nest("/members", users::router())
}

async fn stats() {}
