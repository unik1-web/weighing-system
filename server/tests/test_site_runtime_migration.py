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
