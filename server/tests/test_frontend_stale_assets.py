"""Frontend asset serving: stale hashed entry assets must not return index.html."""

import app as flask_app


def _make_client(tmp_path, monkeypatch):
    dist = tmp_path / 'dist'
    assets = dist / 'assets'
    assets.mkdir(parents=True)
    (dist / 'index.html').write_text('<!doctype html><html><body><div id="root"></div></body></html>', encoding='utf-8')
    (assets / 'index-NEWHASH.js').write_text('console.log("new bundle");', encoding='utf-8')
    (assets / 'index-NEWHASH.css').write_text('body{color:#000}', encoding='utf-8')
    monkeypatch.setattr(flask_app, 'DIST_DIR', str(dist))
    flask_app.app.config['TESTING'] = True
    return flask_app.app.test_client(), dist


def test_stale_entry_js_serves_current_bundle_instead_of_html(tmp_path, monkeypatch):
    client, _ = _make_client(tmp_path, monkeypatch)
    response = client.get('/assets/index-OLDHASH.js')
    assert response.status_code == 200
    assert response.mimetype in ('application/javascript', 'text/javascript')
    assert b'console.log("new bundle")' in response.data
    assert b'<div id="root">' not in response.data
    assert 'no-store' in response.headers.get('Cache-Control', '')


def test_stale_entry_css_serves_current_stylesheet(tmp_path, monkeypatch):
    client, _ = _make_client(tmp_path, monkeypatch)
    response = client.get('/assets/index-OLDHASH.css')
    assert response.status_code == 200
    assert response.mimetype == 'text/css'
    assert b'body{color:#000}' in response.data
    assert 'no-store' in response.headers.get('Cache-Control', '')


def test_unknown_non_entry_asset_returns_404_not_index_html(tmp_path, monkeypatch):
    client, _ = _make_client(tmp_path, monkeypatch)
    response = client.get('/assets/chunk-missing.js')
    assert response.status_code == 404
    assert b'<div id="root">' not in response.data
    assert 'no-store' in response.headers.get('Cache-Control', '')


def test_spa_route_still_returns_index_html(tmp_path, monkeypatch):
    client, _ = _make_client(tmp_path, monkeypatch)
    response = client.get('/settings')
    assert response.status_code == 200
    assert b'<div id="root">' in response.data
    assert 'no-store' in response.headers.get('Cache-Control', '')
