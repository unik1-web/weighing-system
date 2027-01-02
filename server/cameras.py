"""Photo capture from IP cameras (HTTP snapshot / optional RTSP via OpenCV)."""

from __future__ import annotations

import base64
import hashlib
import html
import io
import ipaddress
import logging
import os
import re
import socket
import threading
import time
import uuid
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, wait
from datetime import datetime, timezone
from typing import Any, Optional
from urllib.parse import quote, unquote, urlsplit, urlunsplit

import requests
from requests.auth import HTTPDigestAuth

from config_ini import CONFIG_SECTION, read_ini_section
from sqlite_store import (
    connect,
    get_app_root,
    init_schema,
)

logger = logging.getLogger('cameras')

PHOTO_SUBDIR = 'Photo'
JPEG_QUALITY = 78
MAX_WIDTH = 1280
CONNECT_TIMEOUT = 2.0
READ_TIMEOUT = 5.0
PER_CAMERA_TIMEOUT = 5.0
# Live monitor snapshots (~2–4 s each) often overlap ticket capture; keep headroom
# for two slow HTTP cameras under contention.
CAPTURE_WALL_CLOCK = 15.0
MAX_WORKERS = 8
# Live monitor snapshots are temporary: keep only the newest files instead of
# accumulating one JPEG every few seconds forever.
TMP_SNAPSHOT_KEEP = 10
TMP_SNAPSHOT_MAX_AGE_SECONDS = 24 * 60 * 60
TMP_CLEANUP_INTERVAL_SECONDS = 10.0
_tmp_cleanup_lock = threading.Lock()
_last_tmp_cleanup_at = 0.0

CAMERA_ROLES = ('entry', 'exit', 'overview')
PHOTO_PHASES = ('gross', 'tare')


def get_photo_root() -> str:
    return os.path.join(get_app_root(), PHOTO_SUBDIR)


def ensure_photo_dirs() -> str:
    root = get_photo_root()
    os.makedirs(os.path.join(root, 'refs'), exist_ok=True)
    os.makedirs(os.path.join(root, 'tmp'), exist_ok=True)
    return root


def cleanup_tmp_snapshots(
    keep: Optional[int] = None,
    max_age_seconds: Optional[float] = None,
    force: bool = False,
) -> int:
    """Delete stale temporary monitor snapshots from Photo/tmp.

    Also removes the legacy nested ``Photo/Photo/tmp`` directory contents left
    by older builds, so both locations stop growing.
    """
    global _last_tmp_cleanup_at
    if keep is None:
        keep = TMP_SNAPSHOT_KEEP
    if max_age_seconds is None:
        max_age_seconds = TMP_SNAPSHOT_MAX_AGE_SECONDS
    now = time.time()
    with _tmp_cleanup_lock:
        if not force and now - _last_tmp_cleanup_at < TMP_CLEANUP_INTERVAL_SECONDS:
            return 0
        _last_tmp_cleanup_at = now

    canonical_keep = max(0, int(keep))
    photo_root = get_photo_root()
    directories = [
        (os.path.join(photo_root, 'tmp'), canonical_keep),
        (os.path.join(photo_root, PHOTO_SUBDIR, 'tmp'), 0),
    ]
    removed = 0
    for directory, dir_keep in directories:
        if not os.path.isdir(directory):
            continue
        entries: list[tuple[float, str]] = []
        try:
            with os.scandir(directory) as iterator:
                for entry in iterator:
                    try:
                        if not entry.is_file():
                            continue
                        stat = entry.stat()
                    except OSError:
                        continue
                    entries.append((stat.st_mtime, entry.path))
        except OSError:
            continue
        entries.sort(key=lambda item: item[0], reverse=True)
        for index, (mtime, path) in enumerate(entries):
            too_many = index >= dir_keep
            too_old = now - mtime > max_age_seconds
            if not too_many and not too_old:
                continue
            try:
                os.remove(path)
                removed += 1
            except OSError:
                pass

    # Remove the empty legacy duplicate directory Photo/Photo/tmp.
    legacy_root = os.path.join(photo_root, PHOTO_SUBDIR)
    for path in (os.path.join(legacy_root, 'tmp'), legacy_root):
        try:
            os.rmdir(path)
        except OSError:
            pass
    return removed


def _config_bool(key: str, default: bool = False) -> bool:
    try:
        from year_db import get_config_path
    except ImportError:  # pragma: no cover
        path = os.path.join(get_app_root(), 'config.ini')
    else:
        path = get_config_path()
    values = read_ini_section(path, CONFIG_SECTION)
    raw = values.get(key)
    if raw is None or raw == '':
        return default
    return str(raw).strip().lower() in {'1', 'true', 'yes', 'on'}


def is_video_enabled() -> bool:
    return _config_bool('video_enabled', False)


def _opencv_available() -> bool:
    try:
        import cv2  # noqa: F401
        return True
    except ImportError:
        return False


def is_capture_available() -> bool:
    """True if at least HTTP snapshot works (always) — RTSP needs OpenCV."""
    return True


def capture_backends() -> list[str]:
    backends = ['http_snapshot']
    if _opencv_available():
        backends.append('rtsp')
    return backends


def resolve_safe_photo_path(relative: str) -> str:
    """Resolve relative path under photo root; raises ValueError on traversal."""
    if not relative or not isinstance(relative, str):
        raise ValueError('Путь к фото не указан')
    cleaned = relative.replace('\\', '/').lstrip('/')
    if cleaned.startswith('..') or '/../' in f'/{cleaned}/' or cleaned.startswith('../'):
        raise ValueError('Недопустимый путь к фото')
    # Must be under Photo/
    if not cleaned.startswith(f'{PHOTO_SUBDIR}/') and cleaned != PHOTO_SUBDIR:
        # Allow paths stored as Photo/...
        if not cleaned.startswith(PHOTO_SUBDIR):
            raise ValueError('Путь вне каталога Photo')
    root = os.path.realpath(ensure_photo_dirs())
    # relative includes Photo/ prefix → join with app root
    absolute = os.path.realpath(os.path.join(get_app_root(), cleaned.replace('/', os.sep)))
    if absolute != root and not absolute.startswith(root + os.sep):
        raise ValueError('Путь вне каталога Photo')
    return absolute


def _rel_from_app(absolute: str) -> str:
    return os.path.relpath(absolute, get_app_root()).replace(os.sep, '/')


def _now_iso() -> str:
    return datetime.now().strftime('%Y-%m-%dT%H:%M:%S')


def _stamp() -> str:
    return datetime.now().strftime('%Y%m%d%H%M%S')


def _detect_kind(url: str, kind: str | None) -> str:
    lowered = (url or '').strip().lower()
    if lowered.startswith('rtsp://'):
        return 'rtsp'
    if lowered.startswith(('http://', 'https://')):
        return 'http_snapshot'
    if kind and kind != 'auto':
        return kind
    return 'http_snapshot'


def _encode_jpeg(raw: bytes) -> bytes:
    """Re-encode / downscale JPEG if Pillow or OpenCV available; else return as-is."""
    try:
        from PIL import Image

        img = Image.open(io.BytesIO(raw))
        if img.mode not in ('RGB', 'L'):
            img = img.convert('RGB')
        w, h = img.size
        if w > MAX_WIDTH:
            ratio = MAX_WIDTH / float(w)
            img = img.resize((MAX_WIDTH, max(1, int(h * ratio))), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format='JPEG', quality=JPEG_QUALITY, optimize=True)
        return buf.getvalue()
    except Exception:
        pass

    try:
        import cv2
        import numpy as np

        arr = np.frombuffer(raw, dtype=np.uint8)
        frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if frame is None:
            return raw
        h, w = frame.shape[:2]
        if w > MAX_WIDTH:
            ratio = MAX_WIDTH / float(w)
            frame = cv2.resize(frame, (MAX_WIDTH, max(1, int(h * ratio))))
        ok, encoded = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), JPEG_QUALITY])
        if ok:
            return encoded.tobytes()
    except Exception:
        pass
    return raw


def _looks_like_jpeg(data: bytes) -> bool:
    return len(data) >= 2 and data[:2] == b'\xff\xd8'


def jpeg_dimensions(data: bytes) -> tuple[int, int] | None:
    """Parse JPEG SOF marker and return (width, height), or None if not found."""
    if not _looks_like_jpeg(data):
        return None
    sof_markers = {
        0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
        0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
    }
    i = 2
    size = len(data)
    while i < size - 1:
        if data[i] != 0xFF:
            i += 1
            continue
        while i < size and data[i] == 0xFF:
            i += 1
        if i >= size:
            break
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
            continue
        if i + 2 > size:
            break
        length = int.from_bytes(data[i:i + 2], 'big')
        if length < 2 or i + length > size:
            break
        if marker in sof_markers:
            if length < 7:
                return None
            height = int.from_bytes(data[i + 3:i + 5], 'big')
            width = int.from_bytes(data[i + 5:i + 7], 'big')
            if width > 0 and height > 0:
                return width, height
            return None
        i += length
    return None


def _strip_url_credentials(url: str) -> tuple[str, Optional[str], Optional[str]]:
    """Return URL without userinfo plus decoded username/password."""
    parts = urlsplit(url)
    if not parts.username:
        return url, None, None
    host = parts.hostname or ''
    if ':' in host and not host.startswith('['):
        host = f'[{host}]'
    netloc = host + (f':{parts.port}' if parts.port else '')
    clean = urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))
    return clean, unquote(parts.username), unquote(parts.password or '')


def _http_get(url: str, timeout: Any):
    """GET with Basic auth from URL userinfo and Digest auth fallback on 401."""
    response = requests.get(url, timeout=timeout, stream=True)
    if getattr(response, 'status_code', None) == 401:
        clean_url, username, password = _strip_url_credentials(url)
        if username is not None:
            close = getattr(response, 'close', None)
            if callable(close):
                try:
                    close()
                except Exception:
                    pass
            response = requests.get(
                clean_url,
                timeout=timeout,
                stream=True,
                auth=HTTPDigestAuth(username, password or ''),
            )
    return response


def _text_preview(data: bytes, limit: int = 160) -> str:
    """Decode an HTML/text response body into a short single-line snippet."""
    text = data.decode('utf-8', 'replace')
    text = re.sub(r'<(script|style)\b.*?</\1>', ' ', text, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r'<[^>]+>', ' ', text)
    text = html.unescape(text)
    text = re.sub(r'\s+', ' ', text).strip()
    if len(text) > limit:
        text = text[:limit].rstrip() + '…'
    return text


def _is_html_response(data: bytes, content_type: str) -> bool:
    return (
        'html' in content_type
        or 'xml' in content_type
        or data.lstrip().startswith(b'<')
    )


def _describe_non_jpeg(data: bytes, content_type: str) -> str:
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return f'PNG, не JPEG ({len(data)} байт)'
    if data.startswith(b'BM'):
        return f'BMP, не JPEG ({len(data)} байт)'
    if data.startswith((b'GIF87a', b'GIF89a')):
        return f'GIF, не JPEG ({len(data)} байт)'
    hint = content_type or 'неизвестный тип'
    if _is_html_response(data, content_type):
        preview = _text_preview(data)
        if preview:
            return f'HTML вместо JPEG ({hint}, {len(data)} байт): «{preview}»'
        return f'HTML вместо JPEG ({hint}, {len(data)} байт)'
    head = ' '.join(f'{b:02X}' for b in data[:8])
    return f'Не JPEG ({hint}, {len(data)} байт, начало: {head})'


def _url_host_port(url: str) -> tuple[str, int]:
    parts = urlsplit(url)
    host = parts.hostname or ''
    try:
        port = parts.port or (443 if parts.scheme == 'https' else 80)
    except ValueError:
        port = 80
    return host, port


def grab_frame_http(url: str) -> bytes:
    response = _http_get(url, timeout=(CONNECT_TIMEOUT, READ_TIMEOUT))
    response.raise_for_status()
    content_type = (response.headers.get('Content-Type') or '').lower()
    data = response.content
    if not data:
        raise RuntimeError('Пустой ответ HTTP snapshot')
    if not _looks_like_jpeg(data):
        hint = content_type or 'неизвестный тип'
        if _is_html_response(data, content_type):
            preview = _text_preview(data)
            detail = f': «{preview}»' if preview else ''
            raise RuntimeError(
                f'Камера вернула не изображение ({hint}, {len(data)} байт{detail}). Проверьте URL snapshot для модели камеры.'
            )
        head = ' '.join(f'{b:02X}' for b in data[:8])
        raise RuntimeError(
            f'Ответ не похож на JPEG ({hint}, {len(data)} байт, начало: {head}). Проверьте URL snapshot.'
        )
    if 'jpeg' in content_type or 'jpg' in content_type or data[:2] == b'\xff\xd8':
        return _encode_jpeg(data)
    # Some cameras return multipart or other; try encode anyway
    return _encode_jpeg(data)


def _probe_snapshot_details(url: str, read_timeout: float = 2.0) -> dict[str, Any]:
    result: dict[str, Any] = {
        'url': url,
        'ok': False,
        'status': None,
        'content_type': None,
        'bytes': 0,
        'width': None,
        'height': None,
        'format': None,
        'error': None,
        'placeholder': False,
        'final_url': None,
    }
    try:
        response = _http_get(url, timeout=(min(1.5, read_timeout), read_timeout))
        status = getattr(response, 'status_code', None)
        result['status'] = status
        final_url = getattr(response, 'url', None)
        if final_url and str(final_url) != url:
            result['final_url'] = str(final_url)
        headers = getattr(response, 'headers', None) or {}
        content_type = str(headers.get('Content-Type') or '')
        result['content_type'] = content_type or None
        if status is not None and status >= 400:
            result['error'] = f'HTTP {status}'
            return result
        data = response.content or b''
        result['bytes'] = len(data)
        if not data:
            result['error'] = 'Пустой ответ'
            return result
        if _looks_like_jpeg(data):
            result['ok'] = True
            result['format'] = 'jpeg'
            dims = jpeg_dimensions(data)
            if dims:
                result['width'], result['height'] = dims
                if dims[0] < 64 or dims[1] < 64:
                    result['placeholder'] = True
            return result
        result['format'] = 'other'
        result['error'] = _describe_non_jpeg(data, content_type.lower())
        return result
    except requests.exceptions.ConnectTimeout as exc:
        target_url, result = _probe_target_url(url, exc, result)
        host, port = _url_host_port(target_url)
        result['error'] = f'Нет связи: таймаут подключения к {host}:{port}'
        return result
    except requests.exceptions.ReadTimeout as exc:
        target_url, result = _probe_target_url(url, exc, result)
        host, port = _url_host_port(target_url)
        result['error'] = f'Таймаут ответа от {host}:{port}'
        return result
    except requests.exceptions.ConnectionError as exc:
        target_url, result = _probe_target_url(url, exc, result)
        host, port = _url_host_port(target_url)
        result['error'] = f'Нет соединения с {host}:{port}'
        return result
    except Exception as exc:
        result['error'] = str(exc)
        return result


def _probe_target_url(
    url: str, exc: Exception, result: dict[str, Any]
) -> tuple[str, dict[str, Any]]:
    """Resolve the URL actually requested (after redirects) from a requests error."""
    request_url = getattr(getattr(exc, 'request', None), 'url', None)
    target_url = str(request_url or url)
    if target_url != url:
        result['final_url'] = target_url
    return target_url, result


def probe_snapshot_urls(urls: list[Any], read_timeout: float = 2.0) -> list[dict[str, Any]]:
    """Probe candidate snapshot URLs in parallel and describe each response."""
    candidates: list[str] = []
    for raw in urls or []:
        candidate = str(raw or '').strip()
        if not candidate or candidate in candidates:
            continue
        parts = urlsplit(candidate)
        if parts.scheme not in ('http', 'https') or not parts.hostname:
            continue
        candidates.append(candidate)
    candidates = candidates[:80]
    if not candidates:
        return []
    workers = min(8, len(candidates))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(lambda item: _probe_snapshot_details(item, read_timeout), candidates))


def grab_frame_rtsp(url: str) -> bytes:
    try:
        import cv2
    except ImportError as exc:
        raise RuntimeError(
            'RTSP недоступен: OpenCV не установлен (полная сборка с opencv-python-headless)'
        ) from exc

    cap = cv2.VideoCapture(url)
    try:
        cap.set(cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, int(CONNECT_TIMEOUT * 1000))
        cap.set(cv2.CAP_PROP_READ_TIMEOUT_MSEC, int(READ_TIMEOUT * 1000))
    except Exception:
        pass
    if not cap.isOpened():
        cap.release()
        raise RuntimeError('Не удалось открыть RTSP поток')
    try:
        ok, frame = cap.read()
        if not ok or frame is None:
            raise RuntimeError('Не удалось прочитать кадр RTSP')
        h, w = frame.shape[:2]
        if w > MAX_WIDTH:
            ratio = MAX_WIDTH / float(w)
            frame = cv2.resize(frame, (MAX_WIDTH, max(1, int(h * ratio))))
        ok2, encoded = cv2.imencode('.jpg', frame, [int(cv2.IMWRITE_JPEG_QUALITY), JPEG_QUALITY])
        if not ok2:
            raise RuntimeError('Ошибка кодирования JPEG')
        return encoded.tobytes()
    finally:
        cap.release()


def grab_frame(camera: dict[str, Any]) -> bytes:
    url = str(camera.get('capture_url') or '').strip()
    if not url:
        raise RuntimeError('URL камеры пуст')
    kind = _detect_kind(url, camera.get('capture_kind'))
    if kind == 'rtsp':
        return grab_frame_rtsp(url)
    return grab_frame_http(url)


def list_enabled_cameras(site_id: str) -> list[dict[str, Any]]:
    with connect() as connection:
        init_schema(connection)
        rows = connection.execute(
            '''
            SELECT id, site_id, role, name, capture_url, capture_kind, enabled,
                   sort_order, roi_json, reference_normal_path, reference_spare_path, created_at
            FROM cameras
            WHERE site_id = ? AND enabled = 1
            ORDER BY sort_order ASC, created_at ASC
            ''',
            (site_id,),
        ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        roi = None
        if row['roi_json']:
            try:
                import json

                roi = json.loads(row['roi_json'])
            except Exception:
                roi = None
        result.append(
            {
                'id': row['id'],
                'site_id': row['site_id'],
                'role': row['role'],
                'name': row['name'],
                'capture_url': row['capture_url'],
                'capture_kind': row['capture_kind'],
                'enabled': bool(row['enabled']),
                'sort_order': int(row['sort_order'] or 0),
                'roi': roi,
                'reference_normal_path': row['reference_normal_path'],
                'reference_spare_path': row['reference_spare_path'],
                'created_at': row['created_at'],
            }
        )
    return result


def _camera_mode_for_site(site_id: str) -> str:
    with connect() as connection:
        init_schema(connection)
        row = connection.execute(
            'SELECT camera_mode FROM site_runtime WHERE site_id = ?',
            (site_id,),
        ).fetchone()
    if row and row['camera_mode']:
        return str(row['camera_mode'])
    return 'normal'


def _resolve_site_id(ticket_id: str, site_id: str | None) -> str:
    if site_id:
        return site_id
    with connect() as connection:
        init_schema(connection)
        row = connection.execute(
            'SELECT site_id FROM weighing_tickets WHERE id = ?',
            (ticket_id,),
        ).fetchone()
    if row and row['site_id']:
        return str(row['site_id'])
    # fallback: default site
    with connect() as connection:
        init_schema(connection)
        row = connection.execute(
            'SELECT id FROM sites ORDER BY is_default DESC, created_at ASC LIMIT 1'
        ).fetchone()
    if row:
        return str(row['id'])
    raise ValueError('Не удалось определить площадку для захвата')


def _normalize_override_cameras(
    raw_cameras: list[Any] | None,
    resolved_site: str,
) -> list[dict[str, Any]]:
    if not isinstance(raw_cameras, list):
        return []
    result: list[dict[str, Any]] = []
    for index, item in enumerate(raw_cameras):
        if not isinstance(item, dict):
            continue
        site_id = str(item.get('site_id') or resolved_site)
        if site_id != resolved_site:
            continue
        capture_url = str(item.get('capture_url') or '').strip()
        if not capture_url:
            continue
        if not bool(item.get('enabled', True)):
            continue
        roi = item.get('roi')
        result.append(
            {
                'id': item.get('id') or f'override-{index}',
                'site_id': site_id,
                'role': str(item.get('role') or 'overview'),
                'name': str(item.get('name') or item.get('role') or f'Camera {index + 1}'),
                'capture_url': capture_url,
                'capture_kind': str(item.get('capture_kind') or 'auto'),
                'enabled': True,
                'sort_order': int(item.get('sort_order') or index),
                'roi': roi if isinstance(roi, (dict, list)) else None,
                'reference_normal_path': item.get('reference_normal_path'),
                'reference_spare_path': item.get('reference_spare_path'),
                'created_at': str(item.get('created_at') or _now_iso()),
            }
        )
    return result


def _ticket_photo_path(
    ticket_id: str,
    phase: str,
    role: str,
    camera_id: str | None = None,
) -> str:
    now = datetime.now()
    day_dir = os.path.join(
        ensure_photo_dirs(),
        f'{now.year:04d}',
        f'{now.month:02d}',
        f'{now.day:02d}',
    )
    os.makedirs(day_dir, exist_ok=True)
    camera_part = ''.join(
        ch if ch.isalnum() or ch in ('-', '_') else '_' for ch in str(camera_id or 'camera')
    ).strip('_')[:48] or 'camera'
    # Include camera id and a unique suffix: four cameras may share a role and
    # capture in the same second, so role+timestamp alone overwrites files.
    filename = (
        f'{ticket_id}_{phase}_{role}_{camera_part}_{_stamp()}_{uuid.uuid4().hex[:8]}.jpg'
    )
    absolute = os.path.join(day_dir, filename)
    return absolute


def _write_photo_row(
    connection: Any,
    photo: dict[str, Any],
) -> None:
    connection.execute(
        '''
        INSERT INTO ticket_photos (
            id, ticket_id, phase, camera_id, camera_role, relative_path,
            status, error_message, camera_mode, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ''',
        (
            photo['id'],
            photo['ticket_id'],
            photo['phase'],
            photo.get('camera_id'),
            photo['camera_role'],
            photo.get('relative_path'),
            photo['status'],
            photo.get('error_message'),
            photo['camera_mode'],
            photo['created_at'],
        ),
    )


def _update_ticket_stubs(connection: Any, ticket_id: str, photos: list[dict[str, Any]]) -> dict[str, str | None]:
    row = connection.execute(
        '''
        SELECT photo_entry_path, photo_exit_path, photo_overview_path
        FROM weighing_tickets WHERE id = ?
        ''',
        (ticket_id,),
    ).fetchone()
    stubs: dict[str, str | None] = {
        'photo_entry_path': row['photo_entry_path'] if row else None,
        'photo_exit_path': row['photo_exit_path'] if row else None,
        'photo_overview_path': row['photo_overview_path'] if row else None,
    }
    role_to_field = {
        'entry': 'photo_entry_path',
        'exit': 'photo_exit_path',
        'overview': 'photo_overview_path',
    }
    for photo in photos:
        if photo.get('status') != 'ok' or not photo.get('relative_path'):
            continue
        field = role_to_field.get(photo.get('camera_role'))
        if field:
            stubs[field] = photo['relative_path']
    connection.execute(
        '''
        UPDATE weighing_tickets
        SET photo_entry_path = ?, photo_exit_path = ?, photo_overview_path = ?
        WHERE id = ?
        ''',
        (
            stubs['photo_entry_path'],
            stubs['photo_exit_path'],
            stubs['photo_overview_path'],
            ticket_id,
        ),
    )
    return stubs


def _capture_one(
    camera: dict[str, Any],
    ticket_id: str,
    phase: str,
    camera_mode: str,
    skip_reason: str | None,
) -> dict[str, Any]:
    photo_id = str(uuid.uuid4())
    created = _now_iso()
    base: dict[str, Any] = {
        'id': photo_id,
        'ticket_id': ticket_id,
        'phase': phase,
        'camera_id': camera.get('id'),
        'camera_role': camera.get('role') or 'overview',
        'relative_path': None,
        'status': 'skipped',
        'error_message': skip_reason,
        'camera_mode': camera_mode,
        'created_at': created,
    }
    if skip_reason:
        return base
    try:
        jpeg = grab_frame(camera)
        absolute = _ticket_photo_path(
            ticket_id,
            phase,
            str(camera.get('role') or 'overview'),
            str(camera.get('id') or ''),
        )
        os.makedirs(os.path.dirname(absolute), exist_ok=True)
        with open(absolute, 'wb', buffering=0) as handle:
            handle.write(jpeg)
        base['relative_path'] = _rel_from_app(absolute)
        base['status'] = 'ok'
        base['error_message'] = None
    except Exception as exc:
        logger.warning(
            'Capture failed ticket=%s camera=%s: %s',
            ticket_id,
            camera.get('id'),
            exc,
        )
        base['status'] = 'failed'
        base['error_message'] = str(exc)
    return base


def _failed_photo(
    camera: dict[str, Any],
    ticket_id: str,
    phase: str,
    camera_mode: str,
    error_message: str,
) -> dict[str, Any]:
    return {
        'id': str(uuid.uuid4()),
        'ticket_id': ticket_id,
        'phase': phase,
        'camera_id': camera.get('id'),
        'camera_role': camera.get('role') or 'overview',
        'relative_path': None,
        'status': 'failed',
        'error_message': error_message,
        'camera_mode': camera_mode,
        'created_at': _now_iso(),
    }


def _capture_parallel(
    cameras: list[dict[str, Any]],
    ticket_id: str,
    phase: str,
    camera_mode: str,
) -> list[dict[str, Any]]:
    """Parallel grab with hard wall-clock timeout (~CAPTURE_WALL_CLOCK seconds)."""
    if not cameras:
        return []
    workers = min(MAX_WORKERS, len(cameras))
    pool = ThreadPoolExecutor(max_workers=workers)
    futures = {
        pool.submit(_capture_one, cam, ticket_id, phase, camera_mode, None): cam
        for cam in cameras
    }
    photos: list[dict[str, Any]] = []
    try:
        done, not_done = wait(set(futures.keys()), timeout=CAPTURE_WALL_CLOCK)
        for fut in done:
            cam = futures[fut]
            try:
                photos.append(fut.result(timeout=0))
            except Exception as exc:
                logger.warning(
                    'Capture future error ticket=%s camera=%s: %s',
                    ticket_id,
                    cam.get('id'),
                    exc,
                )
                photos.append(
                    _failed_photo(cam, ticket_id, phase, camera_mode, str(exc))
                )
        for fut in not_done:
            cam = futures[fut]
            logger.warning(
                'Capture wall-clock timeout ticket=%s camera=%s (%.0fs)',
                ticket_id,
                cam.get('id'),
                CAPTURE_WALL_CLOCK,
            )
            photos.append(
                _failed_photo(
                    cam,
                    ticket_id,
                    phase,
                    camera_mode,
                    f'Таймаут захвата ({CAPTURE_WALL_CLOCK:.0f} с)',
                )
            )
            fut.cancel()
    finally:
        # Do not block HTTP on hung RTSP workers. cancel_futures is available
        # only since Python 3.9 (the 32-bit build uses Python 3.8).
        try:
            pool.shutdown(wait=False, cancel_futures=True)
        except TypeError:
            pool.shutdown(wait=False)
    return photos


def capture_for_ticket(
    ticket_id: str,
    phase: str,
    site_id: str | None = None,
    camera_mode: str | None = None,
    cameras_override: list[Any] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, str | None]]:
    if phase not in PHOTO_PHASES:
        raise ValueError(f'Некорректная phase: {phase}')

    resolved_site = _resolve_site_id(ticket_id, site_id)
    mode = camera_mode or _camera_mode_for_site(resolved_site)
    if cameras_override is not None:
        cameras = _normalize_override_cameras(cameras_override, resolved_site)
    else:
        cameras = list_enabled_cameras(resolved_site)

    video_on = is_video_enabled()
    # HTTP always available; RTSP may fail per-camera
    capture_ok = is_capture_available()

    skip_reason: str | None = None
    if not video_on:
        skip_reason = 'Видеофиксация отключена (video_enabled=false)'
    elif not capture_ok:
        skip_reason = 'Модуль захвата недоступен'

    photos: list[dict[str, Any]] = []
    if not cameras:
        # No cameras — nothing to record (empty list is fine)
        stubs = {
            'photo_entry_path': None,
            'photo_exit_path': None,
            'photo_overview_path': None,
        }
        with connect() as connection:
            init_schema(connection)
            row = connection.execute(
                '''
                SELECT photo_entry_path, photo_exit_path, photo_overview_path
                FROM weighing_tickets WHERE id = ?
                ''',
                (ticket_id,),
            ).fetchone()
            if row:
                stubs = {
                    'photo_entry_path': row['photo_entry_path'],
                    'photo_exit_path': row['photo_exit_path'],
                    'photo_overview_path': row['photo_overview_path'],
                }
        return [], stubs

    if skip_reason:
        for cam in cameras:
            photos.append(_capture_one(cam, ticket_id, phase, mode, skip_reason))
    else:
        photos = _capture_parallel(cameras, ticket_id, phase, mode)

    # Stable order by camera sort
    order = {c['id']: i for i, c in enumerate(cameras)}
    photos.sort(key=lambda p: order.get(p.get('camera_id') or '', 999))

    with connect() as connection:
        init_schema(connection)
        for photo in photos:
            _write_photo_row(connection, photo)
        stubs = _update_ticket_stubs(connection, ticket_id, photos)

    return photos, stubs


def save_tmp_snapshot(jpeg: bytes) -> str:
    ensure_photo_dirs()
    name = f'{uuid.uuid4().hex}.jpg'
    absolute = os.path.join(get_photo_root(), 'tmp', name)
    os.makedirs(os.path.dirname(absolute), exist_ok=True)
    with open(absolute, 'wb', buffering=0) as handle:
        handle.write(jpeg)
    cleanup_tmp_snapshots()
    return _rel_from_app(absolute)


def snapshot_camera(camera_id: str | None = None, capture_url: str | None = None, capture_kind: str | None = None) -> str:
    if camera_id:
        with connect() as connection:
            init_schema(connection)
            row = connection.execute(
                '''
                SELECT id, site_id, role, name, capture_url, capture_kind, enabled,
                       sort_order, roi_json, reference_normal_path, reference_spare_path, created_at
                FROM cameras WHERE id = ?
                ''',
                (camera_id,),
            ).fetchone()
        if not row:
            raise ValueError('Камера не найдена')
        camera = {
            'id': row['id'],
            'capture_url': row['capture_url'],
            'capture_kind': row['capture_kind'],
            'role': row['role'],
        }
    elif capture_url:
        camera = {
            'id': None,
            'capture_url': capture_url,
            'capture_kind': capture_kind or 'auto',
            'role': 'overview',
        }
    else:
        raise ValueError('Укажите camera_id или capture_url')
    jpeg = grab_frame(camera)
    return save_tmp_snapshot(jpeg)


def save_reference(camera_id: str, mode: str) -> dict[str, Any]:
    if mode not in ('normal', 'spare'):
        raise ValueError('mode должен быть normal или spare')
    with connect() as connection:
        init_schema(connection)
        row = connection.execute(
            '''
            SELECT id, site_id, role, name, capture_url, capture_kind, enabled,
                   sort_order, roi_json, reference_normal_path, reference_spare_path, created_at
            FROM cameras WHERE id = ?
            ''',
            (camera_id,),
        ).fetchone()
        if not row:
            raise ValueError('Камера не найдена')
        camera = {
            'id': row['id'],
            'capture_url': row['capture_url'],
            'capture_kind': row['capture_kind'],
            'role': row['role'],
        }
        jpeg = grab_frame(camera)
        ensure_photo_dirs()
        filename = f'{camera_id}_{mode}.jpg'
        absolute = os.path.join(get_photo_root(), 'refs', filename)
        with open(absolute, 'wb') as handle:
            handle.write(jpeg)
        rel = _rel_from_app(absolute)
        if mode == 'normal':
            connection.execute(
                'UPDATE cameras SET reference_normal_path = ? WHERE id = ?',
                (rel, camera_id),
            )
        else:
            connection.execute(
                'UPDATE cameras SET reference_spare_path = ? WHERE id = ?',
                (rel, camera_id),
            )
        updated = connection.execute(
            '''
            SELECT id, site_id, role, name, capture_url, capture_kind, enabled,
                   sort_order, roi_json, reference_normal_path, reference_spare_path, created_at
            FROM cameras WHERE id = ?
            ''',
            (camera_id,),
        ).fetchone()

    import json

    roi = None
    if updated['roi_json']:
        try:
            roi = json.loads(updated['roi_json'])
        except Exception:
            roi = None
    return {
        'id': updated['id'],
        'site_id': updated['site_id'],
        'role': updated['role'],
        'name': updated['name'],
        'capture_url': updated['capture_url'],
        'capture_kind': updated['capture_kind'],
        'enabled': bool(updated['enabled']),
        'sort_order': int(updated['sort_order'] or 0),
        'roi': roi,
        'reference_normal_path': updated['reference_normal_path'],
        'reference_spare_path': updated['reference_spare_path'],
        'created_at': updated['created_at'],
    }


def capabilities() -> dict[str, Any]:
    return {
        'capture_available': is_capture_available(),
        'backends': capture_backends(),
        'video_enabled': is_video_enabled(),
        'photo_root': PHOTO_SUBDIR,
        'opencv_available': _opencv_available(),
    }


# ---------------------------------------------------------------------------
# Camera auto-discovery: ONVIF WS-Discovery + HTTP snapshot subnet scan
# ---------------------------------------------------------------------------

ONVIF_WS_ADDR = ('239.255.255.250', 3702)
ONVIF_WS_TIMEOUT = 2.0
DISCOVERY_DEFAULT_TIMEOUT = 0.4
DISCOVERY_MAX_TIMEOUT = 3.0
DISCOVERY_MAX_HOSTS = 1024
SUBNET_SCAN_PORTS = (80, 81, 8080, 8000, 88)
SNAPSHOT_PATHS = (
    '/snapshot.jpg',
    '/cgi-bin/snapshot.cgi',
    '/ISAPI/Streaming/channels/101/picture',
    '/ISAPI/Streaming/channels/102/picture',
    '/Streaming/Channels/101/picture',
    '/axis-cgi/jpg/image.cgi',
    '/onvif-http/snapshot?Profile_1',
    '/snap.jpg',
    '/snapshot.cgi',
    '/image/jpeg.cgi',
    '/liveimg.jpg',
    '/tmpfs/1.jpg',
    '/tmpfs/auto.jpg',
    '/cgi-bin/hi3510/snap.cgi?&-chn=1&-getstream',
    '/webcapture.jpg?command=snap&channel=1',
)


def _xml_local(tag: str) -> str:
    return str(tag).rsplit('}', 1)[-1]


def _local_ipv4_subnets() -> list[str]:
    """Best-effort list of private IPv4 /24 subnets the host is attached to."""
    ips: set[str] = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            probe.connect(('8.8.8.8', 80))
            ips.add(probe.getsockname()[0])
        finally:
            probe.close()
    except OSError:
        pass
    nets: list[str] = []
    for ip in sorted(ips):
        try:
            addr = ipaddress.ip_address(ip)
        except ValueError:
            continue
        if addr.is_loopback or not addr.is_private:
            continue
        text = str(ipaddress.ip_network(f'{ip}/24', strict=False))
        if text not in nets:
            nets.append(text)
    return nets


def _normalize_scan_subnets(subnet: str | None) -> list[str]:
    """Validate an optional user subnet (private IPv4, max /24) or use local ones."""
    if subnet is None or str(subnet).strip() == '':
        return _local_ipv4_subnets()
    raw = str(subnet).strip()
    if '/' not in raw:
        raw = raw + '/24'
    try:
        net = ipaddress.ip_network(raw, strict=False)
    except ValueError as exc:
        raise ValueError(f'Некорректная подсеть: {subnet}') from exc
    if net.version != 4:
        raise ValueError('Поддерживаются только IPv4-подсети')
    if not net.is_private:
        raise ValueError('Подсеть должна быть частной (10.0.0.0/8, 172.16.0.0/12 или 192.168.0.0/16)')
    if net.num_addresses > 256:
        raise ValueError('Слишком большая подсеть: поддерживается не больше /24 (256 адресов)')
    return [str(net)]


def _ws_discovery_probe() -> bytes:
    message_id = f'uuid:{uuid.uuid4()}'
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" '
        'xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" '
        'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" '
        'xmlns:dn="http://www.onvif.org/ver10/network/wsdl">'
        '<e:Header>'
        f'<w:MessageID>{message_id}</w:MessageID>'
        '<w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>'
        '<w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>'
        '</e:Header>'
        '<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>'
        '</e:Envelope>'
    )
    return xml.encode('utf-8')


def _parse_ws_discovery_matches(xml_text: str) -> list[dict[str, Any]]:
    """Extract ProbeMatch devices from a WS-Discovery SOAP response."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []
    devices: list[dict[str, Any]] = []
    for node in root.iter():
        if _xml_local(node.tag) != 'ProbeMatch':
            continue
        xaddrs: list[str] = []
        scopes: list[str] = []
        device_types = ''
        endpoint = ''
        for child in node:
            name = _xml_local(child.tag)
            text = (child.text or '').strip()
            if name == 'XAddrs':
                xaddrs = [x for x in text.split() if x]
            elif name == 'Scopes':
                scopes = [s for s in text.split() if s]
            elif name == 'Types':
                device_types = text
            elif name == 'EndpointReference':
                for sub in child:
                    if _xml_local(sub.tag) == 'Address':
                        endpoint = (sub.text or '').strip()
        camera_name = ''
        hardware = ''
        for scope in scopes:
            if '/name/' in scope:
                camera_name = scope.split('/name/', 1)[1].strip('/')
            elif '/hardware/' in scope:
                hardware = scope.split('/hardware/', 1)[1].strip('/')
        if not xaddrs:
            continue
        devices.append({
            'xaddrs': xaddrs,
            'scopes': scopes,
            'types': device_types,
            'endpoint': endpoint,
            'name': camera_name or hardware or 'ONVIF-камера',
            'hardware': hardware,
        })
    return devices


def _ws_discover_onvif(timeout: float = ONVIF_WS_TIMEOUT) -> list[dict[str, Any]]:
    probe = _ws_discovery_probe()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    found: list[dict[str, Any]] = []
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.settimeout(0.4)
        sock.sendto(probe, ONVIF_WS_ADDR)
        deadline = time.monotonic() + max(0.5, timeout)
        while time.monotonic() < deadline:
            try:
                data, addr = sock.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                break
            for dev in _parse_ws_discovery_matches(data.decode('utf-8', errors='ignore')):
                dev['ip'] = addr[0]
                found.append(dev)
    except OSError as exc:
        logger.debug('WS-Discovery failed: %s', exc)
    finally:
        sock.close()
    unique: dict[str, dict[str, Any]] = {}
    for dev in found:
        key = dev['xaddrs'][0] if dev.get('xaddrs') else str(dev.get('ip', ''))
        if key not in unique:
            unique[key] = dev
    return list(unique.values())


def _url_with_credentials(url: str, username: str | None, password: str | None) -> str:
    if not username:
        return url
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    if not parts.scheme or not parts.netloc or '@' in parts.netloc:
        return url
    auth = f'{quote(username, safe="")}:{quote(password or "", safe="")}@'
    return urlunsplit((parts.scheme, auth + parts.netloc, parts.path, parts.query, parts.fragment))


def _onvif_soap_request(
    url: str,
    action: str,
    body_xml: str,
    username: str | None,
    password: str | None,
    timeout: float,
) -> str | None:
    header = ''
    if username:
        nonce = os.urandom(16)
        created = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        digest = base64.b64encode(
            hashlib.sha1(nonce + created.encode('utf-8') + (password or '').encode('utf-8')).digest()
        ).decode('ascii')
        nonce_b64 = base64.b64encode(nonce).decode('ascii')
        header = (
            '<s:Header><Security s:mustUnderstand="1" '
            'xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">'
            f'<UsernameToken><Username>{html.escape(username)}</Username>'
            '<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">'
            f'{digest}</Password>'
            '<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">'
            f'{nonce_b64}</Nonce>'
            f'<Created>{created}</Created>'
            '</UsernameToken></Security></s:Header>'
        )
    envelope = (
        '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">'
        + header
        + f'<s:Body>{body_xml}</s:Body></s:Envelope>'
    )
    content_type = 'application/soap+xml; charset=utf-8'
    if action:
        content_type += f'; action="{action}"'
    response = requests.post(
        url,
        data=envelope.encode('utf-8'),
        headers={'Content-Type': content_type},
        timeout=(timeout, timeout + 2.0),
    )
    response.raise_for_status()
    return response.text


def _onvif_snapshot_uri(
    device_url: str,
    username: str | None,
    password: str | None,
    timeout: float,
) -> str | None:
    """Best-effort ONVIF GetSnapshotUri: GetCapabilities -> GetProfiles -> GetSnapshotUri."""
    if not device_url:
        return None
    try:
        caps = _onvif_soap_request(
            device_url,
            'http://www.onvif.org/ver10/device/wsdl/GetCapabilities',
            '<tds:GetCapabilities xmlns:tds="http://www.onvif.org/ver10/device/wsdl">'
            '<tds:Category>All</tds:Category></tds:GetCapabilities>',
            username,
            password,
            timeout,
        )
        media_url = ''
        if caps:
            root = ET.fromstring(caps)
            for node in root.iter():
                if _xml_local(node.tag) != 'Media':
                    continue
                for sub in node:
                    if _xml_local(sub.tag) == 'XAddr' and sub.text:
                        media_url = sub.text.strip()
                        break
                if media_url:
                    break
        if not media_url:
            return None
        profiles = _onvif_soap_request(
            media_url,
            'http://www.onvif.org/ver10/media/wsdl/GetProfiles',
            '<trt:GetProfiles xmlns:trt="http://www.onvif.org/ver10/media/wsdl"/>',
            username,
            password,
            timeout,
        )
        token = ''
        if profiles:
            root = ET.fromstring(profiles)
            for node in root.iter():
                if _xml_local(node.tag) == 'Profiles':
                    token = (node.attrib.get('token') or '').strip()
                    if token:
                        break
        if not token:
            return None
        snap = _onvif_soap_request(
            media_url,
            'http://www.onvif.org/ver10/media/wsdl/GetSnapshotUri',
            '<trt:GetSnapshotUri xmlns:trt="http://www.onvif.org/ver10/media/wsdl">'
            f'<trt:ProfileToken>{html.escape(token)}</trt:ProfileToken></trt:GetSnapshotUri>',
            username,
            password,
            timeout,
        )
        if snap:
            root = ET.fromstring(snap)
            for node in root.iter():
                if _xml_local(node.tag) == 'Uri' and node.text and node.text.strip():
                    return node.text.strip()
    except Exception as exc:
        logger.debug('ONVIF snapshot uri failed for %s: %s', device_url, exc)
    return None


def _probe_snapshot_url(url: str, timeout: float) -> bool:
    """Return True when URL answers with a JPEG image."""
    try:
        resp = requests.get(
            url,
            timeout=(max(0.2, timeout), max(0.3, timeout) + 0.7),
            stream=True,
        )
    except Exception:
        return False
    try:
        if resp.status_code != 200:
            return False
        content_type = (resp.headers.get('Content-Type') or '').lower()
        try:
            chunk = next(resp.iter_content(64), b'') or b''
        except Exception:
            chunk = b''
        if chunk[:2] == b'\xff\xd8':
            return True
        return 'jpeg' in content_type or 'jpg' in content_type
    finally:
        try:
            resp.close()
        except Exception:
            pass


def _build_camera_url(
    host: str,
    port: int,
    path: str,
    username: str | None,
    password: str | None,
) -> str:
    auth = ''
    if username:
        auth = f'{quote(username, safe="")}:{quote(password or "", safe="")}@'
    port_part = '' if port == 80 else f':{port}'
    return f'http://{auth}{host}{port_part}{path}'


def _scan_host_camera(
    ip: str,
    timeout: float,
    username: str | None,
    password: str | None,
) -> dict[str, Any] | None:
    for port in SUBNET_SCAN_PORTS:
        try:
            with socket.create_connection((ip, port), timeout=timeout):
                pass
        except OSError:
            continue
        for path in SNAPSHOT_PATHS:
            url = _build_camera_url(ip, port, path, username, password)
            if _probe_snapshot_url(url, timeout):
                return {
                    'ip': ip,
                    'source': 'subnet',
                    'name': f'Камера {ip}',
                    'capture_url': url,
                    'capture_kind': 'http_snapshot',
                }
    return None


def _subnet_hosts(subnets: list[str]) -> list[str]:
    hosts: list[str] = []
    for subnet in subnets:
        try:
            net = ipaddress.ip_network(subnet, strict=False)
        except ValueError:
            continue
        for addr in net.hosts():
            text = str(addr)
            if text not in hosts:
                hosts.append(text)
                if len(hosts) >= DISCOVERY_MAX_HOSTS:
                    return hosts
    return hosts


def discover_cameras(
    subnet: str | None = None,
    timeout: float | None = None,
    username: str | None = None,
    password: str | None = None,
) -> dict[str, Any]:
    """Discover IP cameras: ONVIF WS-Discovery + HTTP snapshot scan of private subnets."""
    if timeout is None:
        per_host_timeout = DISCOVERY_DEFAULT_TIMEOUT
    else:
        try:
            per_host_timeout = float(timeout)
        except (TypeError, ValueError) as exc:
            raise ValueError('Некорректный timeout') from exc
        per_host_timeout = max(0.2, min(per_host_timeout, DISCOVERY_MAX_TIMEOUT))
    user = (username or '').strip() or None
    pwd = password if password is not None else None
    subnets = _normalize_scan_subnets(subnet)

    found: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    by_ip: dict[str, dict[str, Any]] = {}

    # 1) ONVIF WS-Discovery (UDP multicast)
    try:
        for dev in _ws_discover_onvif(ONVIF_WS_TIMEOUT):
            xaddrs = dev.get('xaddrs') or []
            device_url = xaddrs[0] if xaddrs else ''
            snapshot_uri = (
                _onvif_snapshot_uri(device_url, user, pwd, per_host_timeout) if device_url else None
            )
            if snapshot_uri:
                snapshot_uri = _url_with_credentials(snapshot_uri, user, pwd)
            ip = dev.get('ip') or ''
            if ip in by_ip:
                continue
            item = {
                'ip': ip,
                'source': 'onvif',
                'name': dev.get('name') or f'ONVIF-камера {ip}',
                'capture_url': snapshot_uri or '',
                'capture_kind': 'http_snapshot',
                'onvif_url': device_url,
                'needs_auth': not bool(snapshot_uri),
            }
            if snapshot_uri:
                if snapshot_uri in seen_urls:
                    continue
                seen_urls.add(snapshot_uri)
            by_ip[ip] = item
            found.append(item)
    except Exception as exc:
        logger.warning('ONVIF discovery failed: %s', exc)

    # 2) HTTP snapshot scan across local private /24 subnets
    hosts = _subnet_hosts(subnets)
    if hosts:
        workers = min(96, max(8, len(hosts)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(_scan_host_camera, h, per_host_timeout, user, pwd) for h in hosts]
            for fut in futures:
                try:
                    res = fut.result(timeout=per_host_timeout + 8.0)
                except Exception:
                    res = None
                if not res or res['capture_url'] in seen_urls:
                    continue
                ip = res['ip']
                if ip in by_ip:
                    existing = by_ip[ip]
                    if not existing.get('capture_url'):
                        existing['capture_url'] = res['capture_url']
                        existing['capture_kind'] = res['capture_kind']
                        existing['needs_auth'] = False
                        seen_urls.add(res['capture_url'])
                    continue
                by_ip[ip] = res
                found.append(res)
                seen_urls.add(res['capture_url'])

    def _sort_key(item: dict[str, Any]) -> tuple[int, int]:
        try:
            return (0, int(ipaddress.ip_address(item.get('ip') or '0.0.0.0')))
        except ValueError:
            return (1, 0)

    found.sort(key=_sort_key)
    return {'found': found, 'subnets': subnets}
