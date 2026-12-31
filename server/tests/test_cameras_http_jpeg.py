import pytest

from cameras import _detect_kind, grab_frame_http, jpeg_dimensions, probe_snapshot_urls


def test_detect_kind_prefers_url_scheme():
    assert _detect_kind('rtsp://admin:@192.168.1.3:554/h264/ch1/main/av_stream', 'http_snapshot') == 'rtsp'
    assert _detect_kind('rtsp://admin:@192.168.1.3:554/h264/ch1/main/av_stream', None) == 'rtsp'
    assert _detect_kind('rtsp://admin:@192.168.1.3:554/h264/ch1/main/av_stream', 'auto') == 'rtsp'
    assert _detect_kind('http://cam/snap.jpg', 'rtsp') == 'http_snapshot'
    assert _detect_kind('https://cam/snap.jpg', 'auto') == 'http_snapshot'


def _minimal_jpeg(width: int, height: int) -> bytes:
    sof = (
        b'\xff\xc0'
        + (17).to_bytes(2, 'big')
        + b'\x08'
        + height.to_bytes(2, 'big')
        + width.to_bytes(2, 'big')
        + b'\x03\x01\x22\x00\x02\x11\x01\x03\x11\x01'
    )
    return b'\xff\xd8' + sof + b'\xff\xd9'


def test_grab_frame_http_rejects_html(monkeypatch):
    class _Resp:
        headers = {'Content-Type': 'text/html'}
        content = b'<html><body>login</body></html>'

        @staticmethod
        def raise_for_status():
            return None

    monkeypatch.setattr('cameras.requests.get', lambda *a, **k: _Resp())

    with pytest.raises(RuntimeError, match='не изображение'):
        grab_frame_http('http://camera/snapshot.jpg')


def test_jpeg_dimensions_parses_sof_marker():
    assert jpeg_dimensions(_minimal_jpeg(1280, 720)) == (1280, 720)
    assert jpeg_dimensions(_minimal_jpeg(320, 240)) == (320, 240)
    assert jpeg_dimensions(b'not-a-jpeg') is None
    assert jpeg_dimensions(b'') is None


def test_snapshot_api_returns_image_metadata(api_client, temp_app_root, monkeypatch):
    import cameras

    photo_dir = temp_app_root / 'Photo' / 'tmp'
    photo_dir.mkdir(parents=True, exist_ok=True)
    image = _minimal_jpeg(320, 240)
    (photo_dir / 'snap.jpg').write_bytes(image)
    monkeypatch.setattr(cameras, 'snapshot_camera', lambda **_kwargs: 'Photo/tmp/snap.jpg')

    response = api_client.post(
        '/api/cameras/snapshot',
        json={'capture_url': 'http://admin:admin@192.168.1.3/snap.jpg'},
    )
    assert response.status_code == 200
    body = response.get_json()
    assert body['success'] is True
    assert body['image_width'] == 320
    assert body['image_height'] == 240
    assert body['image_bytes'] == len(image)
    assert body['image_data_url'].startswith('data:image/jpeg;base64,')


def test_grab_frame_http_retries_with_digest_on_401(monkeypatch):
    calls = []

    class _Resp:
        status_code = 401
        headers = {'Content-Type': 'text/plain'}
        content = b'auth required'

        @staticmethod
        def raise_for_status():
            return None

        @staticmethod
        def close():
            return None

    class _OkResp:
        status_code = 200
        headers = {'Content-Type': 'image/jpeg'}
        content = _minimal_jpeg(640, 480)

        @staticmethod
        def raise_for_status():
            return None

        @staticmethod
        def close():
            return None

    def fake_get(url, **kwargs):
        calls.append((url, kwargs.get('auth')))
        if kwargs.get('auth') is None:
            return _Resp()
        return _OkResp()

    monkeypatch.setattr('cameras.requests.get', fake_get)
    result = grab_frame_http('http://admin:secret@192.168.1.3/snap.jpg')
    assert result[:2] == b'\xff\xd8'
    assert len(calls) == 2
    assert calls[0][0] == 'http://admin:secret@192.168.1.3/snap.jpg'
    assert calls[1][0] == 'http://192.168.1.3/snap.jpg'
    assert calls[1][1] is not None


def test_grab_frame_http_error_includes_hex_head(monkeypatch):
    class _Resp:
        status_code = 200
        headers = {'Content-Type': 'application/binary'}
        content = b'\x00\x01\x02\x03\x04\x05\x06\x07'

        @staticmethod
        def raise_for_status():
            return None

    monkeypatch.setattr('cameras.requests.get', lambda *a, **k: _Resp())

    with pytest.raises(RuntimeError, match='00 01 02 03'):
        grab_frame_http('http://camera/snap.jpg')


def test_probe_snapshot_urls_classifies_responses(monkeypatch):
    def fake_get(url, **kwargs):
        class _Resp:
            status_code = 200
            headers = {'Content-Type': 'image/jpeg' if 'good' in url else 'application/binary'}
            content = _minimal_jpeg(1280, 720) if 'good' in url else b'\x00\x01\x02'

            @staticmethod
            def raise_for_status():
                return None

            @staticmethod
            def close():
                return None

        return _Resp()

    monkeypatch.setattr('cameras.requests.get', fake_get)
    results = probe_snapshot_urls(['http://cam/good.jpg', 'http://cam/bad.jpg', 'rtsp://x/y'])
    assert [r['url'] for r in results] == ['http://cam/good.jpg', 'http://cam/bad.jpg']
    good, bad = results
    assert good['ok'] is True
    assert (good['width'], good['height']) == (1280, 720)
    assert good['content_type'] == 'image/jpeg'
    assert bad['ok'] is False
    assert '00 01 02' in bad['error']


def test_probe_snapshot_urls_explains_html_page(monkeypatch):
    class _Resp:
        status_code = 200
        url = 'http://cam/snapshot.jpg'
        headers = {'Content-Type': 'application/binary'}
        content = (
            b'<html><head><title>401 Unauthorized</title></head>'
            b'<body><h1>401 Unauthorized</h1></body></html>'
        )

        @staticmethod
        def raise_for_status():
            return None

        @staticmethod
        def close():
            return None

    monkeypatch.setattr('cameras.requests.get', lambda *a, **k: _Resp())
    results = probe_snapshot_urls(['http://cam/snapshot.jpg'])
    assert results[0]['ok'] is False
    assert 'HTML вместо JPEG' in results[0]['error']
    assert '401 Unauthorized' in results[0]['error']
    assert '<html>' not in results[0]['error']


def test_probe_snapshot_urls_flags_tiny_placeholder_jpeg(monkeypatch):
    class _Resp:
        status_code = 200
        url = 'http://cam/snap.jpg'
        headers = {'Content-Type': 'image/jpeg'}
        content = _minimal_jpeg(36, 25)

        @staticmethod
        def raise_for_status():
            return None

        @staticmethod
        def close():
            return None

    monkeypatch.setattr('cameras.requests.get', lambda *a, **k: _Resp())
    results = probe_snapshot_urls(['http://cam/snap.jpg'])
    assert results[0]['ok'] is True
    assert results[0]['placeholder'] is True
    assert (results[0]['width'], results[0]['height']) == (36, 25)

    class _LargeResp(_Resp):
        content = _minimal_jpeg(1280, 720)

    monkeypatch.setattr('cameras.requests.get', lambda *a, **k: _LargeResp())
    results = probe_snapshot_urls(['http://cam/snap.jpg'])
    assert results[0]['ok'] is True
    assert results[0]['placeholder'] is False


def test_probe_snapshot_urls_reports_redirect_target(monkeypatch):
    class _Resp:
        status_code = 200
        url = 'http://192.168.1.18/snap.jpeg'
        headers = {'Content-Type': 'application/binary'}
        content = b'<html><head><title>404</title></head></html>'

        @staticmethod
        def raise_for_status():
            return None

        @staticmethod
        def close():
            return None

    monkeypatch.setattr('cameras.requests.get', lambda *a, **k: _Resp())
    results = probe_snapshot_urls(['http://192.168.1.3/snap.jpeg'])
    assert results[0]['final_url'] == 'http://192.168.1.18/snap.jpeg'


def test_probe_snapshot_urls_short_timeout_message(monkeypatch):
    import requests

    def fake_get(url, **kwargs):
        raise requests.exceptions.ReadTimeout('long python message')

    monkeypatch.setattr('cameras.requests.get', fake_get)
    results = probe_snapshot_urls(['http://cam/snap.jpeg'])
    assert results[0]['ok'] is False
    assert results[0]['error'] == 'Таймаут ответа от cam:80'
