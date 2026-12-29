"""Tests for packaged launcher startup helpers (browser opens after server is ready)."""

import socket
import threading
import time

import launcher


def test_local_url_replaces_wildcard_host():
    assert launcher._local_url('127.0.0.1', 5001) == 'http://127.0.0.1:5001'
    assert launcher._local_url('0.0.0.0', 5001) == 'http://127.0.0.1:5001'
    assert launcher._local_url('', 5001) == 'http://127.0.0.1:5001'


def test_app_running_false_for_unused_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    assert launcher._app_running(f'http://127.0.0.1:{port}') is False


def test_open_browser_when_ready_waits_for_listening_port(monkeypatch):
    calls = []
    monkeypatch.setattr(launcher.webbrowser, 'open', lambda url: calls.append(url))

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(('127.0.0.1', 0))
        free_port = probe.getsockname()[1]

    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(('127.0.0.1', free_port))
    try:
        worker = threading.Thread(
            target=launcher._open_browser_when_ready,
            args=(f'http://127.0.0.1:{free_port}', '127.0.0.1', free_port),
            daemon=True,
        )
        worker.start()
        # Bound but not listening: port check must still fail, no browser yet.
        time.sleep(0.4)
        assert calls == []
        server.listen(1)
        worker.join(timeout=5)
        assert calls == [f'http://127.0.0.1:{free_port}']
    finally:
        server.close()
