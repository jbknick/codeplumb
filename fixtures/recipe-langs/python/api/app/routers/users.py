from fastapi import APIRouter

router = APIRouter(prefix="/users")


@router.get("/{user_id}")
def get_user(user_id):
    """Read one user."""
    return db.execute("SELECT * FROM users WHERE id = 1")


@router.api_route("/", methods=["POST", "PUT"])
def save_user(table):
    db.execute("INSERT INTO users (name) VALUES (?)")
    db.execute(f"DELETE FROM {table} WHERE id = 1")
    bus.subscribe("user.saved", on_saved)


def on_saved(event):
    return event


@unknown.get("/never")
def never():
    return None
