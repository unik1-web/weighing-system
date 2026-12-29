"""Entry point for the packaged Windows build (PyInstaller)."""
from __future__ import annotations

import json
import multiprocessing
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser


def _prepare_runtime() -> None:
    if getattr(sys, 'frozen', False):
        os.chdir(os.path.dirname(sys.executable))


def _local_url(host: str, port: int) -> str:
    browse_host = '127.0.0.1' if host in ('', '0.0.0.0', '::') else host
    return f'http://{browse_host}:{port}'


def _port_open(host: str, port: int) -> bool:
    target_host = '127.0.0.1' if host in ('', '0.0.0.0', '::') else host
    try:
        with socket.create_connection((target_host, port), timeout=0.3):
            return True
    except OSError:
        return False


def _app_running(url: str) -> bool:
    try:
        with urllib.request.urlopen(f'{url}/api/storage/paths', timeout=1.5) as response:
            if response.status != 200:
                return False
            payload = json.loads(response.read().decode('utf-8', errors='replace'))
            return isinstance(payload, dict) and payload.get('success') is True
    except Exception:
        return False


def _open_browser_when_ready(url: str, host: str, port: int) -> None:
    deadline = time.monotonic() + 60.0
    while time.monotonic() < deadline:
        if _port_open(host, port):
            webbrowser.open(url)
            return
        time.sleep(0.15)


def main() -> None:
    multiprocessing.freeze_support()
    _prepare_runtime()

    from app import DIST_DIR, app, frontend_available, logger

    host = os.environ.get('HOST', '127.0.0.1')
    port = int(os.environ.get('PORT', '5001'))
    debug = os.environ.get('FLASK_DEBUG', '').lower() in ('1', 'true', 'yes')
    url = _local_url(host, port)
    browser_enabled = (
        frontend_available()
        and os.environ.get('OPEN_BROWSER', '1') not in ('0', 'false', 'no')
    )

    # A second double-click must not start another server on the same port:
    # just bring the browser to the already running app.
    if _app_running(url):
        logger.info('Weighing system is already running on %s', url)
        if browser_enabled:
            webbrowser.open(url)
        return

    if frontend_available():
        logger.info('Serving frontend from %s', DIST_DIR)
    else:
        logger.warning('Frontend not found at %s', DIST_DIR)

    logger.info('Starting weighing-system on %s', url)
    logger.info('API browse endpoint: %s/api/browse', url)

    if browser_enabled:
        # Open the browser only after Flask is actually listening; opening it
        # earlier shows a blank page at http://127.0.0.1:5001 until refresh.
        threading.Thread(
            target=_open_browser_when_ready,
            args=(url, host, port),
            daemon=True,
        ).start()

    app.run(host=host, port=port, debug=debug, use_reloader=False)


if __name__ == '__main__':
    main()
