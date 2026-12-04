"""Every page opens in a phone-sized browser without errors or serious accessibility
problems (scripts/page_check.py), against the app on the test database. Screenshots go to
artifacts/pages, which CI keeps with the run."""

import importlib.util
import socket
import threading
import time
from datetime import timedelta
from pathlib import Path

import pytest

pytest.importorskip("playwright.sync_api")
pytest.importorskip("axe_playwright_python")

from tests.test_web import client  # noqa: E402,F401  The fixture seeds the database.
from tests.ttc_helpers import T0  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("page_check", ROOT / "scripts" / "page_check.py")
page_check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(page_check)


@pytest.fixture
def server(client, settings):  # noqa: F811
    import uvicorn

    from transit.web.app import create_app

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    app = create_app(settings, clock=lambda: T0 + timedelta(seconds=10))
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
    running = uvicorn.Server(config)
    thread = threading.Thread(target=running.run, daemon=True)
    thread.start()
    for _ in range(100):
        if running.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}"
    running.should_exit = True
    thread.join(timeout=10)


@pytest.mark.integration
def test_every_page_opens_cleanly(server):
    try:
        reports = page_check.check_site(server, ROOT / "artifacts" / "pages")
    except Exception as exc:  # No browser installed (playwright install chromium).
        if "Executable doesn't exist" in str(exc):
            pytest.skip("Chromium for Playwright is not installed")
        raise
    problems = [r for r in reports if page_check.bad(r)]
    assert problems == [], problems
