from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


BASE_DIR = Path(__file__).resolve().parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(str(BASE_DIR / ".env"), str(BASE_DIR.parent / ".env"), ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "LedgerPulse"
    app_version: str = "1.0.0"
    database_url: str = f"sqlite:///{(BASE_DIR / 'data' / 'ledgerpulse.db').as_posix()}"
    upload_dir: Path = BASE_DIR / "data" / "uploads"
    cors_origins: list[str] = ["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:3000"]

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


settings = Settings()
settings.upload_dir.mkdir(parents=True, exist_ok=True)
(BASE_DIR / "data").mkdir(parents=True, exist_ok=True)
