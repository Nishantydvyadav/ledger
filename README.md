# LedgerPulse — AI-Powered CAATs, Audit Reconciliation & Governance Platform

> *"LedgerPulse turns 100% of the ledger into an explainable population of audit exceptions, so auditors spend less time searching and more time exercising professional judgment."*

LedgerPulse is a full-stack Computer-Assisted Audit Techniques (CAATs), Three-Way Reconciliation, and Audit Governance workspace built with **FastAPI**, **DuckDB**, **SQLAlchemy**, **scikit-learn**, and **React 18 + TypeScript + Tailwind CSS**. Every analytical flag is deterministic, reproducible, and cryptographically traceable via SHA-256 checksums.

---

## Tech Stack

- **Frontend (`frontend/`)**: React 18, TypeScript, Vite, Tailwind CSS, TanStack Table + Virtualizer, Recharts, Lucide Icons.
- **Backend (`backend/`)**: FastAPI, Pydantic v2, SQLAlchemy 2.0 + SQLite (or PostgreSQL), DuckDB (vectorized OLAP engine), Polars & Pandas, scikit-learn (`IsolationForest`), ReportLab (PDF), OpenPyXL (formula-driven Excel), PyJWT, Passlib/bcrypt, PyOTP + QRCode.
- **AI Layer (Optional)**: OpenAI / Ollama compatible endpoint (`OPENAI_API_KEY` / `OPENAI_BASE_URL`) with deterministic template and keyword fallbacks when running offline.

---

## Core Modules & Capabilities

### 1. Ingestion, Integrity & Data Preparation
- **Multi-File Source Ingestion**: Upload multiple `CSV`, `XLSX`, or `JSON` files per category (`Ledger / Invoices`, `Purchase Orders`, `GRNs`, `Vendor Master`, `Employee Master`) with immediate **SHA-256** hashing, encoding/date/null-PK diagnostics, file preview, replacement, and download.
- **Auto-Mapping & Power Query Prep**: Confidence-scored canonical column mapping, non-destructive step pipeline (`TRIM`, `UPPERCASE`, `LOWERCASE`, `REMOVE_DUPLICATES`, `FILL_DOWN`, `REPLACE_VALUE`, `CHANGE_TYPE`, `DROP_COLUMN`, `RENAME_COLUMN`, `SPLIT_COLUMN`), calculated SQL formula columns, and cross-sheet `LEFT`/`INNER`/`RIGHT`/`FULL OUTER` joins.
- **IDEA-Style Control Totals & Field Statistics**: Cached control totals (record count, net/abs/debit/credit totals) and per-column statistics with clickable anomaly badges.

### 2. DuckDB Vectorized CAATs & Three-Way Matching
- **Core & IDEA 10 CAAT Rules**: Duplicate Invoices (`+40`), Fuzzy Vendor/Invoice Duplicates (`levenshtein` / `jaro_winkler_similarity`, `+25`), 48h Split Transactions (`+30`), Weekend (`+15`) & Off-Hours (`+3`) Postings, High-Value Outliers (`P99`, `+20`) & Round Numbers, Benford's Law 1st-Digit & First-Two-Digit Spike Analysis, Sequence Gap Detection, Amount Stratification, Date Aging, and Relative Size Factor (`RSF`).
- **Journal Entry Testing**: `RARE_ACCOUNT_PAIR` (`+20`, rare debit/credit account pairings) and `PERIOD_END_CUTOFF` (`+15`, manual/high-value postings around fiscal period-end) with timeline visualization.
- **Three-Way Matching (PO · GRN · Invoice)**: Deterministic checks across Vendor consistency, PO reference, Quantity received vs. billed, and Unit Price tolerance (`+30`).
- **Explainable Risk Scoring & What-If Simulator**: Additive `0–100` composite risk score (`High 60–100`, `Medium 30–59`, `Low 0–29`) plus real-time threshold simulation sliders.

### 3. AI, ML & Fraud Analytics
- **Ask Your Ledger**: Natural-language-to-DuckDB `SELECT` translator sharing only table name and column schema (never raw rows), protected by strict single-statement SQL validation (`LIMIT 500`) and a deterministic keyword fallback.
- **AI Management Letter Drafter**: Aggregates High-Risk exceptions and 3-way match failures into an editable **Observation / Risk Impact / Root Cause / Recommendation** (ISA 265) report with PDF export.
- **ML Anomaly Radar**: Unsupervised `IsolationForest` outlier detection over amount, log amount, cyclical day/hour, days-to-due/period-end, and vendor frequency, stored separately from deterministic CAAT scores with feature-contribution z-scores and scatter visualization.
- **Vendor Master Cross-Check & Network Graph**: Detects shared Bank Accounts, Tax IDs/GSTINs, Phones, Emails, Addresses, and Vendor–Employee overlaps with an interactive SVG relationship graph.
- **Year-over-Year (YoY) Multi-Period Comparison**: DuckDB `FULL OUTER JOIN` across periods classifying `SPIKE`, `DROP`, `NEW_VENDOR`, `MISSING_RECURRING`, and `STABLE`.

### 4. Governance, RBAC & Collaboration
- **Dual-Role Auth, 1-to-Many Client Provisioning & 2FA**: Separate **Auditor** and **Client** portals, Auditor-managed client accounts scoped strictly by `owner_id` / `audit_access`, SMTP forgot/reset password flow, and optional **TOTP 2FA** with QR setup.
- **Maker–Checker Sign-Off & Locking**: Sequential `Prepared` → `Reviewed` → `Partner Approved & Locked` workflow enforcing `HTTP 423 Locked` read-only protection once finalized.
- **PBC Document Request Tracker**: Auditor-published evidence checklists with Client upload/note submissions and Verify/Reject review feedback.
- **ISA 320 Materiality Calculator**: Real-time Overall, Performance, and Clearly Trivial thresholds with automatic badges across Executive Analytics and the Investigation table.
- **Notifications Center & Working Paper Exports**: In-app notification bell, branded PDF Working Paper, formula-driven 6-tab Excel Workbook, and one-click structured **ZIP Working Paper Bundle**.

---

## Local Setup & Running

### 1. Backend Setup (FastAPI + DuckDB)
```powershell
python -m venv backend\.venv
backend\.venv\Scripts\python.exe -m pip install -r backend\requirements-dev.txt
```

Optional environment configuration: copy `backend\.env.example` to `backend\.env` to configure `DATABASE_URL` (PostgreSQL recommended in production, SQLite fallback locally), `JWT_SECRET_KEY`, `OPENAI_API_KEY`, or SMTP settings for password reset emails.

Initialize & seed the database explicitly (optional — also runs automatically on first boot):
```powershell
Set-Location backend
.\.venv\Scripts\python.exe -m app.seed
```

Start the backend server:
```powershell
backend\.venv\Scripts\uvicorn.exe app.main:app --app-dir backend --reload --host 127.0.0.1 --port 8000
```

### 2. Frontend Setup (React + Vite)
```powershell
Set-Location frontend
npm install
npm run dev -- --host 127.0.0.1 --port 5173
```

Open **`http://localhost:5173`** in your browser.

### Demo Accounts & Seeded Data
- **Auditor Portal**: `auditor@ledgerpulse.local` / `Auditor@123` (or register a new Auditor account on `/register`)
- **Client Portal**: `client@meridianglobal.local` / `Client@123` (or provision new Client logins inside **Client Access**)
- Click **"Load Demo Audits (4)"** in the Auditor workspace to generate four pre-analyzed client engagements across Manufacturing, Retail, Pharma, and SaaS scenarios.

---

## Running Tests & Production Build

```powershell
# Backend unit & RBAC test suite
backend\.venv\Scripts\pytest.exe backend/tests/test_engine.py -v

# Frontend TypeScript & Vite production build
Set-Location frontend
npm run build
```

---

## Deploying on Vercel (2 Linked Projects)

Import this GitHub repository into Vercel **twice** as two separate projects—one for `backend/` and one for `frontend/`—and link them via environment variables:

### 1. Backend Vercel Project (`backend`)
- **Root Directory**: `backend`
- **Framework Preset**: `Other` (uses `backend/vercel.json` + `backend/api/index.py`)
- **Environment Variables**:
  - `ENV` = `production`
  - `JWT_SECRET_KEY` = `<long-random-secret>`
  - `FRONTEND_URL` = `https://<your-frontend-project>.vercel.app`
  - `CORS_ORIGINS` = `https://<your-frontend-project>.vercel.app`
  - *(Optional)* `DATABASE_URL` = `postgresql://...` (if omitted, SQLite defaults to ephemeral `/tmp/ledgerpulse_data/ledgerpulse.db` on Vercel)
  - *(Optional)* `OPENAI_API_KEY`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_EMAIL`
  - *(If redeploying after dependency updates)* Set `VERCEL_FORCE_NO_BUILD_CACHE` = `1` (or uncheck **Use existing Build Cache** on Redeploy) so Vercel clears previously cached Python wheels.

### 2. Frontend Vercel Project (`frontend`)
- **Root Directory**: `frontend`
- **Framework Preset**: `Vite` (uses `frontend/vercel.json`, Build: `npm run build`, Output: `dist`)
- **Environment Variables**:
  - `VITE_API_URL` = `https://<your-backend-project>.vercel.app`

> **Deployment Order**: Deploy the **Backend** project first, copy its `.vercel.app` URL into the Frontend project's `VITE_API_URL`, deploy the **Frontend** project, then set `FRONTEND_URL` and `CORS_ORIGINS` on the Backend project to the Frontend's `.vercel.app` URL and redeploy the Backend.

