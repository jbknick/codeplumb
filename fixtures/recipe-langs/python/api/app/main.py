from fastapi import FastAPI

from app.routers import users
from .health import router as health_router

app = FastAPI()
app.include_router(users.router, prefix="/api")
app.include_router(health_router)
