"""Legacy site_runtime schema (updated_at NOT NULL, last_switch_*) migration."""

import sqlite3

import sqlite_store


LEGACY_SCHEMA = '''
CREATE TABLE sites (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE site_runtime (
    site_id TEXT PRIMARY KEY,
    active_scale_set TEXT NOT NULL,
    camera_mode TEXT NOT NULL,
    anpr_mode TEXT NOT NULL,
    last_switch_reason TEXT,
    last_switch_comment TEXT,
    last_switch_operator_name TEXT,
    last_switch_operator_id TEXT,
    last_switch_at TEXT,
    updated_at TEXT NOT NULL
);
'''


def test_legacy_site_runtime_migrates_and_can_be_replaced():
    connection = sqlite3.connect(':memory:')
    connection.row_factory = sqlite3.Row
    connection.executescript(LEGACY_SCHEMA)
    connection.execute(
        "INSERT INTO sites (id, name, is_default, created_at) VALUES ('default-site', 'Default', 1, '2026-01-01')"
    )
    connection.execute(
        "INSERT INTO site_runtime (site_id, active_scale_set, camera_mode, anpr_mode, "
        "last_switch_reason, last_switch_operator_name, last_switch_at, updated_at) "
        "VALUES ('default-site', 'primary', 'primary', 'enabled', 'manual', 'Operator', "
        "'2026-08-03T17:35:19', '2026-08-03T17:35:19')"
    )

    sqlite_store.init_schema(connection)

    cols = [row[1] for row in connection.execute('PRAGMA table_info(site_runtime)').fetchall()]
    assert cols == sqlite_store.SITE_RUNTIME_COLUMNS
    assert 'updated_at' not in cols

    rows = sqlite_store._load_site_runtime(connection)
    assert len(rows) == 1
    row = rows[0]
    assert row['site_id'] == 'default-site'
    assert row['switch_reason'] == 'manual'
    assert row['switch_by_operator_name'] == 'Operator'
    assert row['switch_at'] == '2026-08-03T17:35:19'

    # Write path used by POST /api/database must work after migration.
    sqlite_store._replace_site_runtime(
        connection,
        [
            {
                'site_id': 'default-site',
                'active_scale_set': 'primary',
                'camera_mode': 'primary',
                'anpr_mode': 'enabled',
                'switch_reason': None,
                'switch_by_operator_id': None,
                'switch_by_operator_name': None,
                'switch_at': None,
            }
        ],
    )
    after = sqlite_store._load_site_runtime(connection)
    assert len(after) == 1
    assert after[0]['active_scale_set'] == 'primary'
    connection.close()


def test_canonical_site_runtime_is_not_modified():
    connection = sqlite3.connect(':memory:')
    connection.row_factory = sqlite3.Row
    sqlite_store.init_schema(connection)
    cols_before = [row[1] for row in connection.execute('PRAGMA table_info(site_runtime)').fetchall()]
    sqlite_store.init_schema(connection)
    cols_after = [row[1] for row in connection.execute('PRAGMA table_info(site_runtime)').fetchall()]
    assert cols_before == cols_after == sqlite_store.SITE_RUNTIME_COLUMNS
    connection.close()


LEGACY_CAMERAS_PHOTOS_SCHEMA = '''
CREATE TABLE sites (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE TABLE cameras (
    id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL,
    http_snapshot_url TEXT,
    rtsp_url TEXT,
    enabled INTEGER NOT NULL DEFAULT 0,
    roi_x REAL,
    roi_y REAL,
    roi_w REAL,
    roi_h REAL,
    etalon_primary_path TEXT,
    etalon_spare_path TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    capture_url TEXT NOT NULL DEFAULT '',
    capture_kind TEXT NOT NULL DEFAULT 'auto',
    roi_json TEXT,
    reference_normal_path TEXT,
    reference_spare_path TEXT
);
CREATE TABLE ticket_photos (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL,
    camera_id TEXT NOT NULL,
    camera_role TEXT NOT NULL,
    event TEXT NOT NULL,
    file_path TEXT,
    status TEXT NOT NULL,
    error_code TEXT,
    captured_at TEXT NOT NULL,
    camera_mode TEXT,
    phase TEXT NOT NULL DEFAULT '',
    relative_path TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT ''
);
'''


def test_legacy_cameras_and_ticket_photos_migrate_and_can_be_replaced():
    connection = sqlite3.connect(':memory:')
    connection.row_factory = sqlite3.Row
    connection.executescript(LEGACY_CAMERAS_PHOTOS_SCHEMA)
    connection.execute(
        "INSERT INTO sites (id, name, is_default, created_at) VALUES ('default-site', 'Default', 1, '2026-01-01')"
    )
    connection.execute(
        "INSERT INTO cameras (id, site_id, role, name, capture_url, capture_kind, enabled, sort_order, "
        "roi_json, reference_normal_path, reference_spare_path, created_at, updated_at) "
        "VALUES ('cam-legacy', 'default-site', 'front', 'Front', 'http://127.0.0.1:8080/snapshot.jpg', "
        "'http', 1, 2, '{\"x\": 1}', 'normal.jpg', 'spare.jpg', '2026-01-01', '2026-01-02')"
    )
    # Orphan camera referencing a site missing from sites table.
    connection.execute(
        "INSERT INTO cameras (id, site_id, role, name, capture_url, capture_kind, enabled, sort_order, "
        "created_at, updated_at) VALUES ('cam-orphan', 'missing-site', 'rear', 'Rear', "
        "'http://127.0.0.1:8081/snapshot.jpg', 'http', 0, 1, '2026-01-01', '2026-01-02')"
    )
    connection.execute(
        "INSERT INTO ticket_photos (id, ticket_id, camera_id, camera_role, event, status, captured_at, "
        "camera_mode, phase, relative_path, created_at) VALUES ('ph-legacy', 't-legacy', 'cam-legacy', "
        "'front', 'entry', 'ok', '2026-01-01', 'normal', 'tare', 'photos/t-legacy/front.jpg', '2026-01-01')"
    )

    sqlite_store.init_schema(connection)

    cam_cols = [row[1] for row in connection.execute('PRAGMA table_info(cameras)').fetchall()]
    assert cam_cols == sqlite_store.CAMERA_COLUMNS
    photo_cols = [row[1] for row in connection.execute('PRAGMA table_info(ticket_photos)').fetchall()]
    assert photo_cols == sqlite_store.TICKET_PHOTO_COLUMNS

    cams = sqlite_store._load_cameras(connection)
    assert {row['id'] for row in cams} == {'cam-legacy', 'cam-orphan'}
    legacy = next(row for row in cams if row['id'] == 'cam-legacy')
    assert legacy['capture_url'] == 'http://127.0.0.1:8080/snapshot.jpg'
    assert legacy['roi'] == {'x': 1}
    photos = connection.execute('SELECT * FROM ticket_photos').fetchall()
    assert len(photos) == 1
    assert photos[0]['relative_path'] == 'photos/t-legacy/front.jpg'

    # Second init must be a no-op.
    sqlite_store.init_schema(connection)
    assert [row[1] for row in connection.execute('PRAGMA table_info(cameras)').fetchall()] == sqlite_store.CAMERA_COLUMNS

    # Write path used by POST /api/database must work after migration.
    connection.execute(
        "INSERT INTO weighing_tickets (id, created_at) VALUES ('t-1', '2026-01-01')"
    )
    sqlite_store._replace_cameras(
        connection,
        [
            {
                'id': 'cam-legacy',
                'site_id': 'default-site',
                'role': 'front',
                'name': 'Front',
                'capture_url': 'http://127.0.0.1:8080/snapshot.jpg',
                'capture_kind': 'http',
                'enabled': True,
                'sort_order': 2,
                'roi_json': '{"x": 1}',
                'reference_normal_path': 'normal.jpg',
                'reference_spare_path': 'spare.jpg',
                'created_at': '2026-01-01',
            }
        ],
    )
    sqlite_store._replace_ticket_photos(
        connection,
        [
            {
                'id': 'ph-1',
                'ticket_id': 't-1',
                'phase': 'tare',
                'camera_id': 'cam-legacy',
                'camera_role': 'front',
                'relative_path': 'photos/t-1/front.jpg',
                'status': 'ok',
                'error_message': None,
                'camera_mode': 'normal',
                'created_at': '2026-01-01',
            }
        ],
    )
    assert [row['id'] for row in sqlite_store._load_cameras(connection)] == ['cam-legacy']
    assert [row['id'] for row in sqlite_store._load_ticket_photos(connection)] == ['ph-1']
    connection.close()
