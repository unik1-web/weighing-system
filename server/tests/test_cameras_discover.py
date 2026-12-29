"""Camera auto-discovery: WS-Discovery parsing, subnet validation, HTTP probe, API endpoint."""

import cameras


PROBE_MATCH = """<?xml version="1.0" encoding="UTF-8"?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope"
 xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing"
 xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"
 xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
 <SOAP-ENV:Header/>
 <SOAP-ENV:Body>
  <d:ProbeMatches>
   <d:ProbeMatch>
    <wsa:EndpointReference><wsa:Address>urn:uuid:12345678-1234-1234-1234-123456789abc</wsa:Address></wsa:EndpointReference>
    <d:Types>dn:NetworkVideoTransmitter</d:Types>
    <d:Scopes>onvif://www.onvif.org/type/video_encoder onvif://www.onvif.org/name/FrontGate onvif://www.onvif.org/hardware/DS-2CD2043G2</d:Scopes>
    <d:XAddrs>http://192.168.1.64/onvif/device_service</d:XAddrs>
    <d:MetadataVersion>2</d:MetadataVersion>
   </d:ProbeMatch>
  </d:ProbeMatches>
 </SOAP-ENV:Body>
</SOAP-ENV:Envelope>
"""


class _FakeResponse:
    def __init__(self, status_code=200, content_type='image/jpeg', body=b'\xff\xd8\xff\xd9'):
        self.status_code = status_code
        self.headers = {'Content-Type': content_type}
        self._body = body

    def iter_content(self, chunk_size=64):
        yield self._body[:chunk_size]

    def close(self):
        pass


def test_parse_ws_discovery_matches():
    devices = cameras._parse_ws_discovery_matches(PROBE_MATCH)
    assert len(devices) == 1
    dev = devices[0]
    assert dev['xaddrs'] == ['http://192.168.1.64/onvif/device_service']
    assert dev['name'] == 'FrontGate'
    assert dev['hardware'] == 'DS-2CD2043G2'
    assert dev['endpoint'] == 'urn:uuid:12345678-1234-1234-1234-123456789abc'


def test_parse_ws_discovery_invalid_xml():
    assert cameras._parse_ws_discovery_matches('not xml') == []
    assert cameras._parse_ws_discovery_matches('') == []


def test_normalize_scan_subnets(monkeypatch):
    monkeypatch.setattr(cameras, '_local_ipv4_subnets', lambda: ['192.168.1.0/24'])
    assert cameras._normalize_scan_subnets(None) == ['192.168.1.0/24']
    assert cameras._normalize_scan_subnets('192.168.1.55') == ['192.168.1.0/24']
    assert cameras._normalize_scan_subnets('10.0.0.0/24') == ['10.0.0.0/24']
    for bad in ('8.8.8.0/24', '192.168.0.0/16', 'not-a-subnet'):
        try:
            cameras._normalize_scan_subnets(bad)
            raised = False
        except ValueError:
            raised = True
        assert raised, f'expected ValueError for {bad!r}'


def test_probe_snapshot_url_jpeg(monkeypatch):
    def fake_get(url, timeout=None, stream=True):
        if url.endswith('/snapshot.jpg'):
            return _FakeResponse()
        return _FakeResponse(status_code=404, content_type='text/html', body=b'not found')

    monkeypatch.setattr(cameras.requests, 'get', fake_get)
    assert cameras._probe_snapshot_url('http://192.168.1.10:80/snapshot.jpg', 0.3) is True
    assert cameras._probe_snapshot_url('http://192.168.1.10:80/other', 0.3) is False


def test_scan_host_camera_finds_snapshot(monkeypatch):
    opened = []

    class _Conn:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_create_connection(addr, timeout=None):
        opened.append(addr)
        if addr == ('192.168.1.10', 80):
            return _Conn()
        raise OSError('refused')

    def fake_get(url, timeout=None, stream=True):
        if '192.168.1.10' in url and url.endswith('/cgi-bin/snapshot.cgi'):
            return _FakeResponse()
        raise OSError('no')

    monkeypatch.setattr(cameras.socket, 'create_connection', fake_create_connection)
    monkeypatch.setattr(cameras.requests, 'get', fake_get)
    found = cameras._scan_host_camera('192.168.1.10', 0.2, 'admin', 'secret')
    assert found is not None
    assert found['ip'] == '192.168.1.10'
    assert found['capture_kind'] == 'http_snapshot'
    assert 'admin:secret@192.168.1.10' in found['capture_url']
    assert found['capture_url'].endswith('/cgi-bin/snapshot.cgi')


def test_discover_endpoint_ok(api_client, monkeypatch):
    import cameras as cameras_mod

    monkeypatch.setattr(
        cameras_mod,
        'discover_cameras',
        lambda **kwargs: {
            'found': [
                {
                    'ip': '192.168.1.64',
                    'source': 'onvif',
                    'name': 'FrontGate',
                    'capture_url': 'http://192.168.1.64/snapshot.jpg',
                    'capture_kind': 'http_snapshot',
                }
            ],
            'subnets': ['192.168.1.0/24'],
        },
    )
    resp = api_client.post('/api/cameras/discover', json={})
    assert resp.status_code == 200
    data = resp.get_json()
    assert data['success'] is True
    assert data['found'][0]['ip'] == '192.168.1.64'


def test_discover_endpoint_bad_subnet(api_client):
    resp = api_client.post('/api/cameras/discover', json={'subnet': '8.8.8.0/24'})
    assert resp.status_code == 400
    assert resp.get_json()['success'] is False
