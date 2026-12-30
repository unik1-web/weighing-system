"""File browser helpers: fallback for missing initial directories."""

from browse import browse_path


def test_browse_existing_directory_has_no_warning(tmp_path):
    folder = tmp_path / 'WA'
    folder.mkdir()
    (folder / 'data').mkdir()

    result = browse_path(str(folder), mode='directory')

    assert result['current'] == str(folder)
    assert result['warning'] is None
    assert [entry['name'] for entry in result['directories']] == ['data']


def test_browse_missing_path_falls_back_to_existing_parent(tmp_path):
    parent = tmp_path / 'Program Files (x86)'
    parent.mkdir()
    (parent / 'Other').mkdir()
    missing = parent / 'WA'

    result = browse_path(str(missing), mode='directory')

    assert result['current'] == str(parent)
    assert 'Каталог не найден' in (result['warning'] or '')
    assert str(missing) in (result['warning'] or '')
    assert [entry['name'] for entry in result['directories']] == ['Other']


def test_browse_api_missing_path_returns_listing(api_client, tmp_path):
    parent = tmp_path / 'root'
    parent.mkdir()

    response = api_client.get(
        '/api/browse',
        query_string={'path': str(parent / 'missing'), 'mode': 'directory'},
    )

    assert response.status_code == 200
    body = response.get_json()
    assert body['success'] is True
    assert body['current'] == str(parent)
    assert body['warning']
