mod admin;
mod users;

use axum::{routing::get, Router};

fn app() -> Router {
    Router::new().nest("/api", api()).merge(admin::routes())
}

fn api() -> Router {
    Router::new()
        .nest("/users", users::router())
        .route("/health", get(health))
}

async fn health() -> &'static str {
    "ok"
}

#[get("/version")]
async fn version() -> &'static str {
    "1"
}

fn main() {
    bus.on("server.start", health);
}
