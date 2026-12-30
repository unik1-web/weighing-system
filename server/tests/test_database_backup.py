"""Бэкап БД создаётся перед перезаписью (POST /api/database) и ротируется по лимиту."""

import json
import os
import sqlite3

import year_db


def _ticket(ticket_id='t1', vehicle_number='А001АА56'):
    return {
        'id': ticket_id,
        'ticket_number': 1,
        'vehicle_number': vehicle_number,
        'vehicle_brand': '',
        'trailer_number': '',
        'driver_name': 'Иванов',
        'cargo_name': 'Грунт',
        'shipper_name': 'А',
        'receiver_name': 'Б',
        'carrier_name': 'В',
        'price': 100,
        'vat_rate': 20,
        'gross_weight': 20000,
        'tare_weight': 8000,
        'net_weight': 12000,
        'total_amount': 1200,
        'gross_source': 'manual',
        'tare_source': 'manual',
        'gross_raw': None,
        'tare_raw': None,
        'gross_datetime': '2026-01-01T10:00:00',
        'tare_datetime': '2026-01-01T11:00:00',
        'scale_device': '',
        'operator_id': None,
        'operator_name': 'Оператор',
        'status': 'completed',
        'reo_status': 'pending',
        'reo_sent_at': None,
        'notes': '',
        'created_at': '2026-01-01T10:00:00',
        'completed_at': '2026-01-01T11:00:00',
        'weighing_mode': 'single',
        'version': 1,
    }


def _post_database(api_client, ticket_id):
    response = api_client.post(
        '/api/database',
        json={
            'data': {
                'app_weighing_tickets': json.dumps([_ticket(ticket_id)], ensure_ascii=False),
            }
        },
    )
    assert response.status_code == 200
    assert response.get_json()['success'] is True


def _prewrite_backups(temp_app_root):
    backups_dir = os.path.join(str(temp_app_root), 'BD', 'backups')
    if not os.path.isdir(backups_dir):
        return []
    return sorted(
        os.path.join(backups_dir, name)
        for name in os.listdir(backups_dir)
        if '-prewrite-' in name and name.endswith('.db')
    )


def test_first_write_has_no_backup_and_second_write_backs_up_previous_data(
    api_client, temp_app_root
):
    _post_database(api_client, 't1')
    assert _prewrite_backups(temp_app_root) == []

    _post_database(api_client, 't2')
    backups = _prewrite_backups(temp_app_root)
    assert len(backups) == 1

    connection = sqlite3.connect(backups[0])
    try:
        rows = connection.execute('SELECT id FROM weighing_tickets').fetchall()
    finally:
        connection.close()
    assert [row[0] for row in rows] == ['t1']

    current = api_client.get('/api/database').get_json()['data']
    tickets = json.loads(current['app_weighing_tickets'])
    assert [ticket['id'] for ticket in tickets] == ['t2']


def test_prewrite_backups_are_rotated_by_limit(api_client, temp_app_root, monkeypatch):
    monkeypatch.setattr(year_db, 'PREWRITE_BACKUP_LIMIT', 2)

    for ticket_id in ('t1', 't2', 't3', 't4'):
        _post_database(api_client, ticket_id)

    backups = _prewrite_backups(temp_app_root)
    assert len(backups) == 2


def test_storage_import_also_backs_up_current_database(api_client, temp_app_root):
    _post_database(api_client, 't1')

    response = api_client.post(
        '/api/storage/import',
        json={
            'backup': {
                'config': {},
                'database': {
                    'app_weighing_tickets': json.dumps([_ticket('t-imported')], ensure_ascii=False),
                },
            }
        },
    )
    assert response.status_code == 200
    assert response.get_json()['success'] is True

    backups = _prewrite_backups(temp_app_root)
    assert len(backups) == 1

    connection = sqlite3.connect(backups[0])
    try:
        rows = connection.execute('SELECT id FROM weighing_tickets').fetchall()
    finally:
        connection.close()
    assert [row[0] for row in rows] == ['t1']
