"""Driver check for scale COM ports (CH340 diagnostics)."""

import scale_io


def test_check_serial_driver_normalizes_and_reports_missing_port(monkeypatch):
    monkeypatch.setattr(scale_io, 'list_serial_ports', lambda: [])

    result = scale_io.check_serial_driver('com 9')

    assert result['port'] == 'COM9'
    assert result['found'] is False
    assert result['ok'] is False
    assert 'не найден' in result['message']


def test_check_serial_driver_reports_ch340_driver(monkeypatch):
    monkeypatch.setattr(
        scale_io,
        'list_serial_ports',
        lambda: [
            {
                'device': 'COM9',
                'description': 'USB-SERIAL CH340 (COM9)',
                'hwid': 'USB VID:PID=1A86:7523 SER= LOCATION=1-3',
            }
        ],
    )
    monkeypatch.setattr(
        scale_io,
        '_read_windows_serial_driver_info',
        lambda port: {
            'provider': 'wch.cn',
            'version': '3.4.2014.8',
            'inf': 'oem93.inf',
            'service': 'CH341SER_A64',
        },
    )

    result = scale_io.check_serial_driver('COM9')

    assert result['found'] is True
    assert result['is_ch340'] is True
    assert result['ok'] is True
    assert result['driver']['version'] == '3.4.2014.8'
    assert 'wch.cn 3.4.2014.8' in result['message']
    assert 'oem93.inf' in result['message']


def test_check_serial_driver_api_returns_result(api_client, monkeypatch):
    monkeypatch.setattr(scale_io, 'list_serial_ports', lambda: [])

    response = api_client.get('/api/scales/check-driver', query_string={'port': 'COM9'})

    assert response.status_code == 200
    body = response.get_json()
    assert body['success'] is True
    assert body['port'] == 'COM9'
    assert body['ok'] is False
    assert 'не найден' in body['message']


def test_check_serial_driver_api_requires_port(api_client):
    response = api_client.get('/api/scales/check-driver')

    assert response.status_code == 400
