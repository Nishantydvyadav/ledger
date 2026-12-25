from __future__ import annotations

import argparse
from pathlib import Path
import sys

BACKEND_ROOT = Path(__file__).resolve().parent.parent
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from app.models.db import init_db, session_maker  # noqa: E402
from app.services.seed import seed_database  # noqa: E402


def main() -> None:
    parser = argparse.ArgumentParser(description="Initialize database schema and seed LedgerPulse demo data.")
    parser.add_argument(
        "--accounts-only",
        action="store_true",
        help="Seed only demo Auditor and Client accounts without generating sample audits.",
    )
    parser.add_argument(
        "--force-demos",
        action="store_true",
        help="Seed missing demo preset audits even if other audits already exist.",
    )
    args = parser.parse_args()

    init_db()
    with session_maker() as db:
        summary = seed_database(
            db,
            include_demo_audits=not args.accounts_only,
            force_demo_audits=args.force_demos,
        )

    print("LedgerPulse Database Initialized & Seeded:")
    print(f"  Dialect         : {summary['dialect']}")
    print(f"  Users           : {summary['users_count']}")
    print(f"  Audits          : {summary['audits_count']}")
    print(f"  Findings        : {summary['findings_count']}")
    print(f"  New Demo Audits : {summary['created_demo_audits']}")
    print("Demo Logins:")
    print("  Auditor : auditor@ledgerpulse.local / Auditor@123")
    print("  Client  : client@meridianglobal.local / Client@123")


if __name__ == "__main__":
    main()
