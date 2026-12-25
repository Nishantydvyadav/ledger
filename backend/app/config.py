import json
import os
from pathlib import Path
import tempfile
from urllib.parse import quote, unquote

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


BASE_DIR = Path(__file__).resolve().parent.parent
IS_VERCEL = bool(os.environ.get("VERCEL") or os.environ.get("VERCEL_ENV"))
_TMP_DATA_DIR = Path(tempfile.gettempdir()) / "ledgerpulse_data"
_DEFAULT_DATA_DIR = _TMP_DATA_DIR if IS_VERCEL else (BASE_DIR / "data")


def _sanitize_postgres_url(url: str) -> str:
    """Normalize postgres scheme (+psycopg2 for SQLAlchemy 2.1+), encode special chars in passwords, and ensure SSL."""
    cleaned = url.strip()
    if cleaned.startswith("postgres://"):
        cleaned = "postgresql+psycopg2://" + cleaned[len("postgres://") :]
    elif cleaned.startswith("postgresql://"):
        cleaned = "postgresql+psycopg2://" + cleaned[len("postgresql://") :]
    if not cleaned.startswith("postgresql") or "://" not in cleaned:
        return cleaned

    scheme, rest = cleaned.split("://", 1)
    if "@" not in rest:
        return cleaned

    # rsplit on '@' handles unencoded '@' characters inside the password itself
    userinfo, host_and_path = rest.rsplit("@", 1)
    if ":" in userinfo:
        user, raw_pass = userinfo.split(":", 1)
        # Re-encode only if raw_pass contains reserved/unencoded URL chars (like @, #, +, ,, ?)
        if any(ch in raw_pass for ch in "@#+,?/: ") or unquote(raw_pass) == raw_pass:
            encoded_pass = quote(unquote(raw_pass), safe="")
        else:
            encoded_pass = raw_pass
        userinfo = f"{user}:{encoded_pass}"

    result = f"{scheme}://{userinfo}@{host_and_path}"
    if (
        ("supabase.co" in host_and_path or "supabase.com" in host_and_path or "neon.tech" in host_and_path)
        and "sslmode=" not in host_and_path
    ):
        sep = "&" if "?" in result else "?"
        result = f"{result}{sep}sslmode=require"
    return result


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(str(BASE_DIR / ".env"), str(BASE_DIR.parent / ".env"), ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "LedgerPulse"
    app_version: str = "1.0.0"
    is_vercel: bool = IS_VERCEL
    database_url: str = f"sqlite:///{(_DEFAULT_DATA_DIR / 'ledgerpulse.db').as_posix()}"
    upload_dir: Path = _DEFAULT_DATA_DIR / "uploads"
    cors_origins: str | list[str] = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:3000",
    ]

    # Optional LLM configuration (OpenAI or local Ollama compatible endpoint)
    openai_api_key: str | None = None
    openai_base_url: str | None = None
    openai_model: str = "gpt-4o-mini"

    # Authentication & JWT settings
    env: str = "development"
    frontend_url: str = "http://localhost:5173"
    expose_dev_reset_link: bool = True
    jwt_secret_key: str = "ledgerpulse-dev-jwt-secret-key-change-in-prod-2026"
    jwt_algorithm: str = "HS256"
    jwt_expire_minutes: int = 720

    # Optional SMTP email configuration for password resets
    smtp_host: str | None = None
    smtp_port: int = 587
    smtp_username: str | None = None
    smtp_user: str | None = None
    smtp_password: str | None = None
    smtp_from_email: str | None = None
    smtp_from: str = "noreply@ledgerpulse.local"
    smtp_from_name: str = "LedgerPulse Security"
    smtp_use_tls: bool = True

    @model_validator(mode="after")
    def _normalize_serverless_settings(self) -> "Settings":
        # Support Vercel Storage / Neon integration env vars when DATABASE_URL is not explicitly set
        default_sqlite = f"sqlite:///{(_DEFAULT_DATA_DIR / 'ledgerpulse.db').as_posix()}"
        if not (self.database_url or "").strip():
            self.database_url = default_sqlite

        if self.database_url == default_sqlite:
            for env_key in ("DATABASE_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "NEON_DATABASE_URL"):
                cand = (os.environ.get(env_key) or "").strip()
                if cand:
                    self.database_url = cand
                    break

        # Normalize postgres:// scheme, safely encode password characters, and ensure SSL on managed Postgres
        self.database_url = _sanitize_postgres_url(self.database_url)

        # Ensure writable paths on read-only Vercel serverless filesystem
        if self.is_vercel:
            tmp_posix = _TMP_DATA_DIR.as_posix()
            if self.database_url.startswith("sqlite:///") and tmp_posix not in self.database_url:
                self.database_url = f"sqlite:///{(_TMP_DATA_DIR / 'ledgerpulse.db').as_posix()}"
            if not str(self.upload_dir).startswith(str(_TMP_DATA_DIR)):
                self.upload_dir = _TMP_DATA_DIR / "uploads"
        return self

    @property
    def effective_cors_origins(self) -> list[str]:
        origins: list[str] = []
        raw = self.cors_origins
        if isinstance(raw, str):
            raw_str = raw.strip()
            if raw_str.startswith("["):
                try:
                    parsed = json.loads(raw_str)
                    if isinstance(parsed, list):
                        origins.extend(str(x).strip().rstrip("/") for x in parsed if str(x).strip())
                except Exception:
                    pass
            if not origins:
                origins.extend(x.strip().rstrip("/") for x in raw_str.split(",") if x.strip())
        else:
            origins.extend(str(x).strip().rstrip("/") for x in raw if str(x).strip())

        for extra in (
            self.frontend_url,
            "http://localhost:5173",
            "http://127.0.0.1:5173",
        ):
            clean = (extra or "").strip().rstrip("/")
            if clean and clean not in origins:
                origins.append(clean)
        return origins

    @property
    def is_https_cookie(self) -> bool:
        return self.is_vercel or self.frontend_url.strip().lower().startswith("https://")


settings = Settings()
settings.upload_dir.mkdir(parents=True, exist_ok=True)
if settings.database_url.startswith("sqlite:///"):
    db_file = settings.database_url.replace("sqlite:///", "", 1)
    if db_file and db_file != ":memory:":
        Path(db_file).parent.mkdir(parents=True, exist_ok=True)
