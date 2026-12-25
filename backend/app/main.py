from __future__ import annotations

from contextlib import asynccontextmanager
import logging
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.auth_routes import auth_router
from app.api.client_routes import client_router
from app.api.routes import router
from app.config import settings
from app.models.db import init_db, session_maker
from app.services.auth import seed_demo_auth_accounts
from app.services.demo_generator import write_sample_data_files


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    with session_maker() as db:
        seed_demo_auth_accounts(db)
    sample_dir = Path(__file__).resolve().parent.parent.parent / "sample_data"
    try:
        if not (sample_dir / "transactions.csv").exists():
            write_sample_data_files(sample_dir)
    except OSError:
        # Read-only deployment filesystem (e.g., Vercel serverless): demo generator uses in-memory CSV bytes
        pass
    yield


app = FastAPI(
    title=settings.app_name,
    version=settings.app_version,
    description="Deterministic Computer-Assisted Audit Techniques (CAATs) & Three-Way Reconciliation Platform",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.effective_cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth_router)
app.include_router(client_router)
app.include_router(router)


@app.get("/")
async def root_status() -> dict[str, str]:
    return {"status": "ok", "service": f"{settings.app_name} API", "version": settings.app_version}


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    logging.getLogger("ledgerpulse").exception("Unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": f"Internal server error ({type(exc).__name__}): {exc}"},
    )
