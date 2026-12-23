use axum::{routing::get, routing::post, Router};

pub fn router() -> Router {
    Router::new()
        .route("/{id}", get(show).delete(remove))
        .route("/", post(create))
}

async fn show() {
    sqlx::query("SELECT * FROM users WHERE id = $1");
}

async fn remove() {
    sqlx::query(r#"DELETE FROM sessions WHERE user_id = $1"#);
}

async fn create() {
    sqlx::query("INSERT INTO users (id) VALUES ($1)");
}
