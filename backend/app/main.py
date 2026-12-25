from __future__ import annotations

from contextlib import asynccontextmanager
import logging
from pathlib import Path
import threading
from typing import Any

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.auth_routes import auth_router
from app.api.client_routes import client_router
from app.api.routes import router
from app.config import settings
from app.models.db import engine, init_db, session_maker
from app.services.demo_generator import write_sample_data_files
from app.services.seed import seed_database


_INIT_LOCK = threading.Lock()
_DB_READY = False
_DB_INIT_ERROR: str | None = None


def ensure_db_ready() -> tuple[bool, str | None]:
    global _DB_READY, _DB_INIT_ERROR
    if _DB_READY:
        return True, None
    with _INIT_LOCK:
        if _DB_READY:
            return True, None
        try:
            init_db()
            with session_maker() as db:
                seed_database(db, include_demo_audits=True)
            _DB_READY = True
            _DB_INIT_ERROR = None
        except Exception as exc:
            _DB_INIT_ERROR = f"{type(exc).__name__}: {exc}"
            logging.getLogger("ledgerpulse").exception("Database initialization failed")
        return _DB_READY, _DB_INIT_ERROR


@asynccontextmanager
async def lifespan(app: FastAPI):
    ensure_db_ready()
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


@app.middleware("http")
async def _ensure_initialized_middleware(request: Request, call_next):
    # Allow CORS preflight and health probes through without crashing on cold-start DB errors
    if request.method != "OPTIONS" and request.url.path not in {"/", "/api/v1/health"}:
        ok, err = ensure_db_ready()
        if not ok:
            return JSONResponse(
                status_code=503,
                content={"detail": f"Database connection unavailable: {err}"},
            )
    return await call_next(request)


app.include_router(auth_router)
app.include_router(client_router)
app.include_router(router)


@app.get("/")
async def root_status() -> dict[str, Any]:
    return {
        "status": "ok",
        "service": f"{settings.app_name} API",
        "version": settings.app_version,
        "database": engine.dialect.name,
        "db_ready": _DB_READY,
        "db_error": _DB_INIT_ERROR,
    }


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    logging.getLogger("ledgerpulse").exception("Unhandled error on %s %s", request.method, request.url.path)
    return JSONResponse(
        status_code=500,
        content={"detail": f"Internal server error ({type(exc).__name__}): {exc}"},
    )
