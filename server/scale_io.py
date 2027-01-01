"""Backend scale I/O: TCP transport + parser mirror + process singleton session."""

from __future__ import annotations

import json
import logging
import os
import re
import socket
import threading
import time
from typing import Any, Optional

import serial
from serial import SerialException

logger = logging.getLogger('weighing-system-api')

BUILTIN_ADAPTER_IDS = frozenset(
    {'microsim-m0601', 'newton', 'cas', 'midl-mi-vda', 'custom'}
)

DEFAULT_FRAMING = {
    'microsim-m0601': {
        'baudRate': 9600,
        'parity': 'none',
        'dataBits': 8,
        'stopBits': 1,
        'lineTerminator': '\r',
        'protocol': 'metrabus',
    },
    'newton': {
        'baudRate': 9600,
        'parity': 'none',
        'dataBits': 8,
        'stopBits': 1,
        'lineTerminator': '\r\n',
    },
    'cas': {
        'baudRate': 9600,
        'parity': 'even',
        'dataBits': 7,
        'stopBits': 1,
        'lineTerminator': '\r\n',
    },
    'midl-mi-vda': {
        'baudRate': 9600,
        'parity': 'none',
        'dataBits': 8,
        'stopBits': 1,
        'lineTerminator': '\r\n',
    },
    'custom': {
        'baudRate': 9600,
        'parity': 'none',
        'dataBits': 8,
        'stopBits': 1,
        'lineTerminator': '\r\n',
    },
}


def normalize_adapter_id(raw: Any) -> str:
    if isinstance(raw, str) and raw in BUILTIN_ADAPTER_IDS:
        return raw
    return 'microsim-m0601'


OLE_DEFAULT_PROG_ID = 'WeightOLE.Enhanced'
OLE_DEFAULT_DEVICE_ID = 2
OLE_VARIABLE_STATE_ACTUAL = 0


def normalize_ole_prog_id(raw: Any) -> str:
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    return OLE_DEFAULT_PROG_ID


def normalize_ole_device_id(raw: Any) -> int:
    if raw in (None, ''):
        return OLE_DEFAULT_DEVICE_ID
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError('OLE ID устройства должен быть целым числом от 1 до 65535') from exc
    if value < 1 or value > 65535:
        raise ValueError('OLE ID устройства должен быть в диапазоне 1..65535')
    return value


def _ole_unwrap(value: Any) -> Any:
    """Return the result value from win32com dynamic dispatch calls.

    Methods with an ``[out]`` State parameter come back as ``(value, state)``
    tuples, while simple test doubles may return a scalar.
    """
    if isinstance(value, (tuple, list)) and value:
        return value[0]
    return value


def _ole_read_reading(ole: Any, wid: int) -> tuple[Optional[dict[str, Any]], Optional[str]]:
    """Read current weight and status bits from a WeightOLE.Enhanced COM object.

    The OLE server accepts 0 instead of a state pointer and then exposes the
    state of the last queried variable through GetLastVariableState().
    """
    try:
        current = _ole_unwrap(ole.GetCurrent(wid, 0))
        state = int(_ole_unwrap(ole.GetLastVariableState()))
        if state != OLE_VARIABLE_STATE_ACTUAL:
            return None, f'OLE: нет актуальных данных (состояние {state})'

        weight = float(_ole_unwrap(current))
        status = 0
        stable = False
        try:
            status_value = _ole_unwrap(ole.GetStatus(wid, 0))
            status_state = int(_ole_unwrap(ole.GetLastVariableState()))
            if status_state == OLE_VARIABLE_STATE_ACTUAL:
                status = int(_ole_unwrap(status_value)) & 0xFFFFFFFF
                stable = bool(status & (1 << 1))
            else:
                stable_value = _ole_unwrap(ole.GetIsStable(wid, 0))
                if int(_ole_unwrap(ole.GetLastVariableState())) == OLE_VARIABLE_STATE_ACTUAL:
                    stable = bool(_ole_unwrap(stable_value))
        except Exception:
            try:
                stable_value = _ole_unwrap(ole.GetIsStable(wid, 0))
                if int(_ole_unwrap(ole.GetLastVariableState())) == OLE_VARIABLE_STATE_ACTUAL:
                    stable = bool(_ole_unwrap(stable_value))
            except Exception:
                pass

        return {
            'weight': weight,
            'unit': 'kg',
            'stable': stable,
            'negative': weight < 0,
            'raw': f'OLE WID={wid} current={weight:.3f} status=0x{status:08X} state=0',
        }, None
    except Exception as exc:
        return None, f'Ошибка OLE: {exc}'


def parse_universal_frame(raw: str) -> Optional[dict[str, Any]]:
    """Mirror of JS parseUniversalFrame — priority = current JS behaviour."""
    original = raw
    s = raw
    stable = True
    negative = False
    upper = s.upper()

    if re.search(r'\b(US|MOT|UNST)\b', upper[:6], re.I):
        stable = False
        s = re.sub(r'^[A-Z]{2,3}\s*,?\s*', '', s, count=1, flags=re.I)
    elif re.search(r'\b(ST|STB|STABLE)\b', upper[:8], re.I):
        stable = True
        s = re.sub(r'^[A-Z]{2,4}\s*,?\s*', '', s, count=1, flags=re.I)

    s = re.sub(r'^(GS|NT|GROSS|NET)\s*,?\s*', '', s, count=1, flags=re.I)

    if '-' in s:
        negative = True
        s = s.replace('-', ' ', 1)
    s = s.replace('+', ' ').strip()

    unit = 'kg'
    unit_match = re.search(r'(kg|g|t|lb|kn|n)$', s, re.I)
    if unit_match:
        unit = unit_match.group(1).lower()
        s = s[: unit_match.start()].strip()

    num_match = re.search(r'-?\d[\d.,\s]*\d|\d', s)
    if not num_match:
        return None

    num_str = num_match.group(0).replace(' ', '').replace(',', '.')
    try:
        weight = float(num_str)
    except ValueError:
        return None

    return {
        'weight': -abs(weight) if negative else weight,
        'unit': unit,
        'stable': stable,
        'negative': negative,
        'raw': original,
    }


def parse_mask_frame(raw: str, mask: str) -> Optional[dict[str, Any]]:
    if not mask or not mask.strip():
        return None
    pattern_parts: list[str] = []
    for ch in mask:
        if ch == '#':
            pattern_parts.append(r'\d')
        elif ch == '*':
            pattern_parts.append(r'\d*')
        elif ch == '.':
            pattern_parts.append(r'[.,]')
        else:
            pattern_parts.append(re.escape(ch))
    pattern = ''.join(pattern_parts)
    try:
        m = re.search(pattern, raw)
    except re.error:
        return None
    if not m:
        return None
    num_match = re.search(r'-?\d[\d.,]*\d|-?\d', m.group(0))
    if not num_match:
        return None
    num_str = num_match.group(0).replace(',', '.')
    try:
        weight = float(num_str)
    except ValueError:
        return None
    return {
        'weight': weight,
        'unit': 'kg',
        'stable': True,
        'negative': weight < 0,
        'raw': raw,
    }


def parse_custom_frame(raw: str, connection: dict[str, Any]) -> Optional[dict[str, Any]]:
    regex_src = (connection.get('parseRegex') or '').strip()
    mask = (connection.get('parseMask') or '').strip()
    if not regex_src and not mask:
        raise ValueError('Задайте regex или маску разбора веса')

    if regex_src:
        try:
            re_obj = re.compile(regex_src)
        except re.error as exc:
            raise ValueError(f'Некорректное регулярное выражение: {exc}') from exc
        m = re_obj.search(raw)
        if not m:
            return None
        groups = m.groupdict() if m.groupdict() else {}
        weight_raw = groups.get('weight')
        if weight_raw is None and m.lastindex:
            weight_raw = m.group(1)
        if weight_raw is None or weight_raw == '':
            return None
        num_str = str(weight_raw).replace(' ', '').replace(',', '.')
        try:
            weight = float(num_str)
        except ValueError:
            return None

        sign_key = connection.get('parseSignGroup') or 'sign'
        sign_group = groups.get(sign_key)
        negative = weight < 0
        if sign_group is not None and '-' in str(sign_group):
            negative = True

        unit_key = connection.get('parseUnitGroup') or 'unit'
        unit = (groups.get(unit_key) or 'kg').lower()

        stable = True
        stable_key = connection.get('parseStableGroup') or 'stable'
        stable_group = groups.get(stable_key)
        if stable_group is not None:
            u = str(stable_group).upper()
            if re.search(r'\b(US|MOT|UNST|UNSTABLE)\b', u) or u in ('US', 'MOT', '0', 'FALSE'):
                stable = False
            elif re.search(r'\b(ST|STB|STABLE)\b', u) or u in ('ST', 'STB'):
                stable = True

        return {
            'weight': -abs(weight) if negative else abs(weight),
            'unit': unit,
            'stable': stable,
            'negative': negative,
            'raw': raw,
        }

    return parse_mask_frame(raw, mask)


def _map_parity(value: Any) -> str:
    raw = str(value or 'none').lower()
    if raw in ('even', 'e'):
        return serial.PARITY_EVEN
    if raw in ('odd', 'o'):
        return serial.PARITY_ODD
    return serial.PARITY_NONE


def _map_stop_bits(value: Any) -> float:
    try:
        bits = int(value)
    except (TypeError, ValueError):
        bits = 1
    if bits == 2:
        return serial.STOPBITS_TWO
    return serial.STOPBITS_ONE


def _map_data_bits(value: Any) -> int:
    try:
        bits = int(value)
    except (TypeError, ValueError):
        bits = 8
    return bits if bits in (5, 6, 7, 8) else 8


def normalize_serial_path(raw: Any) -> str:
    """Normalize Windows COM names: 'com 3' / 'COM3' → 'COM3'."""
    s = str(raw or '').strip()
    if not s:
        return ''
    match = re.match(r'^COM\s*(\d+)\s*$', s, re.I)
    if match:
        return f'COM{match.group(1)}'
    return s


def list_serial_ports() -> list[dict[str, str]]:
    """Enumerate local serial ports (COM on Windows)."""
    try:
        from serial.tools import list_ports
    except ImportError:
        return []

    seen: set[str] = set()
    result: list[dict[str, str]] = []
    for port in list_ports.comports():
        device = normalize_serial_path(port.device) or str(port.device).strip()
        if not device or device in seen:
            continue
        seen.add(device)
        result.append(
            {
                'device': device,
                'description': (port.description or '').strip(),
                'hwid': (port.hwid or '').strip(),
            }
        )
    result.sort(key=lambda item: item['device'])
    return result


def _read_windows_serial_driver_info(port: str) -> Optional[dict[str, Any]]:
    """Read bound Windows driver details for a COM port from the registry."""
    if os.name != 'nt':
        return None
    try:
        import winreg
    except ImportError:
        return None

    target_port = normalize_serial_path(port).upper()
    try:
        root = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SYSTEM\CurrentControlSet\Enum\USB')
    except OSError:
        return None

    try:
        index = 0
        while True:
            try:
                vid_name = winreg.EnumKey(root, index)
            except OSError:
                break
            index += 1
            try:
                vid_key = winreg.OpenKey(root, vid_name)
            except OSError:
                continue
            sub_index = 0
            while True:
                try:
                    instance_name = winreg.EnumKey(vid_key, sub_index)
                except OSError:
                    break
                sub_index += 1
                try:
                    instance = winreg.OpenKey(vid_key, instance_name)
                    params = winreg.OpenKey(instance, r'Device Parameters')
                    port_name = str(winreg.QueryValueEx(params, 'PortName')[0])
                except OSError:
                    continue
                if normalize_serial_path(port_name).upper() != target_port:
                    continue

                info: dict[str, Any] = {}
                for key_name, field in (
                    ('FriendlyName', 'friendly_name'),
                    ('Mfg', 'manufacturer'),
                    ('Driver', 'driver_key'),
                    ('Service', 'service'),
                ):
                    try:
                        info[field] = winreg.QueryValueEx(instance, key_name)[0]
                    except OSError:
                        pass
                driver_key = info.get('driver_key')
                if driver_key:
                    try:
                        class_key = winreg.OpenKey(
                            winreg.HKEY_LOCAL_MACHINE,
                            f'SYSTEM\\CurrentControlSet\\Control\\Class\\{driver_key}',
                        )
                        for key_name, field in (
                            ('DriverDesc', 'name'),
                            ('ProviderName', 'provider'),
                            ('DriverVersion', 'version'),
                            ('DriverDate', 'date'),
                            ('InfPath', 'inf'),
                        ):
                            try:
                                info[field] = winreg.QueryValueEx(class_key, key_name)[0]
                            except OSError:
                                pass
                    except OSError:
                        pass
                return info
        return None
    finally:
        try:
            winreg.CloseKey(root)
        except OSError:
            pass


def check_serial_driver(port: str) -> dict[str, Any]:
    """Check that the COM port exists and report the bound USB-serial driver."""
    normalized = normalize_serial_path(port)
    if not normalized:
        raise ValueError('Укажите COM-порт для проверки')

    ports = list_serial_ports()
    device = next(
        (
            item for item in ports
            if normalize_serial_path(item.get('device', '')).upper() == normalized.upper()
        ),
        None,
    )
    found = device is not None
    driver_info = _read_windows_serial_driver_info(normalized) if found else None
    hwid = str((device or {}).get('hwid') or '')
    description = str((device or {}).get('description') or '')
    is_ch340 = bool(re.search(r'1A86.*7523|CH340|CH341', f'{hwid} {description}', re.I))

    session = get_scale_session()
    with session._lock:
        busy_by_app = bool(
            session._connected
            and session._transport == 'serial'
            and normalize_serial_path(session._connection.get('serialPath')).upper() == normalized.upper()
        )

    driver_present = bool(driver_info) if os.name == 'nt' else found
    ok = found and (driver_present or not is_ch340)

    if not found:
        message = (
            f'Порт {normalized} не найден. Подключите адаптер и проверьте драйвер CH340 '
            '(USB-SERIAL CH340).'
        )
    elif is_ch340 and driver_info:
        provider = driver_info.get('provider') or 'WCH'
        version = driver_info.get('version') or 'версия неизвестна'
        inf = driver_info.get('inf') or ''
        inf_suffix = f', {inf}' if inf else ''
        message = f'Драйвер CH340/CH341 установлен: {provider} {version}{inf_suffix}. Порт {normalized} найден.'
    elif is_ch340:
        message = f'Порт {normalized} найден (CH340), но не удалось прочитать сведения о драйвере.'
    else:
        message = f'Порт {normalized} найден.'
    if busy_by_app:
        message += ' Порт уже открыт приложением.'

    return {
        'port': normalized,
        'found': found,
        'device': device,
        'driver': driver_info,
        'is_ch340': is_ch340,
        'driver_present': driver_present,
        'busy_by_app': busy_by_app,
        'supported': found,
        'ok': ok,
        'message': message,
    }


def parse_frame(adapter_id: str, line: str, connection: dict[str, Any]) -> Optional[dict[str, Any]]:
    aid = normalize_adapter_id(adapter_id)
    if aid == 'custom':
        return parse_custom_frame(line, connection)
    return parse_universal_frame(line)


# ---------------------------------------------------------------------------
# Микросим М0601, сетевой протокол Metrabus (Pu.6 = 6, CRC-XOR)
# Формат кадров проверен по логу обмена DevNet.exe с COM3:
#   FF | адреса/команда/данные | контрольная сумма | 03
#   - DLE-экранирование: 0x10, 0x03, 0xFF кодируются как 0x10, байт ^ 0xFF;
#   - КС — XOR всех неэкранированных байт от FF до байта перед суммой;
#   - запрос данных: FF 21 20 2E 7F AF 03 (команда 2E, маска 7F);
#   - ответ 2E 7F несёт 27 байт данных; байты 21..26 — шесть знакомест копии
#     индикатора в 7-сегментном коде (активный низкий уровень, бит7 — точка).
# ---------------------------------------------------------------------------

METRABUS_POLL_REQUEST = bytes.fromhex('ff 21 20 2e 7f af 03')
METRABUS_DATA_CMD = b'\x2e\x7f'
METRABUS_DISPLAY_OFFSET = 21
METRABUS_DISPLAY_CELLS = 6
METRABUS_POLL_INTERVAL = 0.3

SEG7_CHARS = {
    0x00: ' ',
    0x06: '1',
    0x07: '7',
    0x31: 'I',
    0x38: 'L',
    0x39: 'C',
    0x3F: '0',
    0x40: '-',
    0x4F: '3',
    0x50: 'r',
    0x5B: '2',
    0x5C: 'b',
    0x66: '4',
    0x6D: '5',
    0x6F: '9',
    0x71: 'F',
    0x73: 'P',
    0x77: 'A',
    0x78: 't',
    0x79: 'E',
    0x7D: '6',
    0x7F: '8',
}


def metrabus_escape(data: bytes) -> bytes:
    """DLE-экранирование: 0x10, 0x03, 0xFF -> 0x10, байт ^ 0xFF."""
    out = bytearray()
    for b in data:
        if b in (0x10, 0x03, 0xFF):
            out.append(0x10)
            out.append(b ^ 0xFF)
        else:
            out.append(b)
    return bytes(out)


def metrabus_unescape(data: bytes) -> Optional[bytes]:
    """Снять DLE-экранирование: 0x10 XX -> XX ^ 0xFF."""
    out = bytearray()
    i = 0
    while i < len(data):
        b = data[i]
        if b == 0x10:
            if i + 1 >= len(data):
                return None
            out.append(data[i + 1] ^ 0xFF)
            i += 2
        else:
            out.append(b)
            i += 1
    return bytes(out)


def metrabus_checksum(body: bytes) -> int:
    """XOR всех неэкранированных байт кадра от FF до байта перед суммой."""
    value = 0
    for b in body:
        value ^= b
    return value


def metrabus_build_request(body: bytes = METRABUS_DATA_CMD) -> bytes:
    """Собрать кадр запроса: FF 21 20 <body> <КС> 03 с экранированием."""
    unescaped = bytes((0xFF, 0x21, 0x20)) + body
    ck = metrabus_checksum(unescaped)
    frame = unescaped + bytes((ck,))
    return b'\xff' + metrabus_escape(frame[1:]) + b'\x03'


def extract_metrabus_frames(buffer: bytearray) -> list[bytes]:
    """Выделить из буфера завершённые кадры FF ... 03 (сырые, с экранированием)."""
    frames: list[bytes] = []
    while True:
        start = buffer.find(0xFF)
        if start < 0:
            del buffer[:]
            break
        if start:
            del buffer[:start]

        i = 1
        found_end = False
        restart = False
        while i < len(buffer):
            b = buffer[i]
            if b == 0x10:
                if i + 1 >= len(buffer):
                    break  # ждём второй байт экранированной пары
                i += 2
                continue
            if b == 0x03:
                frames.append(bytes(buffer[: i + 1]))
                del buffer[: i + 1]
                found_end = True
                break
            if b == 0xFF:
                del buffer[:i]
                restart = True
                break
            i += 1
        if found_end or restart:
            continue
        break
    return frames


def parse_metrabus_frame(raw: bytes) -> Optional[dict[str, Any]]:
    """Проверить и разобрать сырой кадр Metrabus (с FF по 03 включительно)."""
    if len(raw) < 6 or raw[0] != 0xFF or raw[-1] != 0x03:
        return None
    inner = metrabus_unescape(raw[1:-1])
    if inner is None or len(inner) < 4:
        return None
    ck = inner[-1]
    body = bytes((0xFF,)) + inner[:-1]
    if metrabus_checksum(body) != ck:
        return None
    return {
        'dst': inner[0],
        'src': inner[1],
        'data': inner[2:-1],
        'checksum': ck,
        'raw': raw,
    }


def decode_seg7_cell(byte: int) -> str:
    """Один знак копии индикатора: активный 0, бит7 — десятичная точка."""
    inv = (~byte) & 0xFF
    seg = inv & 0x7F
    ch = SEG7_CHARS.get(seg, '?')
    return ch + ('.' if inv & 0x80 else '')


def decode_seg7_display(cells: bytes) -> str:
    return ''.join(decode_seg7_cell(b) for b in cells)


def parse_metrabus_2e7f_payload(payload: bytes) -> Optional[dict[str, Any]]:
    """Вес из копии индикатора в ответе 2E 7F (нечисловой текст вроде tArA пропускается)."""
    if len(payload) < METRABUS_DISPLAY_OFFSET + METRABUS_DISPLAY_CELLS:
        return None
    cells = payload[METRABUS_DISPLAY_OFFSET:METRABUS_DISPLAY_OFFSET + METRABUS_DISPLAY_CELLS]
    display = decode_seg7_display(cells).strip()
    if not re.fullmatch(r'[+-]?\d+(?:[.,]\d+)?', display):
        return None
    weight = float(display.replace(',', '.'))
    return {
        'weight': weight,
        'unit': 'kg',
        'stable': True,
        'negative': weight < 0,
        'raw': display,
    }


def parse_metrabus_reading(raw: bytes) -> Optional[dict[str, Any]]:
    """Разобрать сырой кадр ответа Metrabus и вернуть показание веса."""
    rec = parse_metrabus_frame(raw)
    if rec is None:
        return None
    data = rec['data']
    if len(data) < 2 or data[:2] != METRABUS_DATA_CMD:
        return None
    return parse_metrabus_2e7f_payload(data[2:])


def _load_json_key(data: dict[str, Any], key: str) -> Any:
    raw = data.get(key)
    if raw is None:
        return None
    if isinstance(raw, (list, dict)):
        return raw
    if isinstance(raw, str):
        try:
            return json.loads(raw)
        except (TypeError, json.JSONDecodeError):
            return None
    return None


def get_active_scale_context_from_db() -> dict[str, Any]:
    """Mirror getActiveScaleContext using SQLite app_* keys."""
    from sqlite_store import read_database

    data = read_database()
    sites = _load_json_key(data, 'app_sites') or []
    scales = _load_json_key(data, 'app_scales') or []
    runtimes = _load_json_key(data, 'app_site_runtime') or []

    if not isinstance(sites, list) or not sites:
        raise ValueError('Активный комплект весов не найден')

    site = next((s for s in sites if s.get('is_default')), sites[0])
    site_id = site.get('id')
    runtime = next((r for r in runtimes if r.get('site_id') == site_id), None)
    active_set = (runtime or {}).get('active_scale_set') or 'primary'

    site_scales = [s for s in scales if s.get('site_id') == site_id]
    active = next(
        (s for s in site_scales if s.get('role') == active_set and s.get('enabled')),
        None,
    )
    if active is None:
        active = next((s for s in site_scales if s.get('role') == 'primary'), None)
    if active is None:
        raise ValueError('Активный комплект весов не найден')

    adapter_id = normalize_adapter_id(active.get('adapter_id'))
    connection = active.get('connection') if isinstance(active.get('connection'), dict) else {}
    defaults = DEFAULT_FRAMING.get(adapter_id, DEFAULT_FRAMING['microsim-m0601'])
    merged = {**defaults, **connection}
    if not merged.get('transport'):
        merged['transport'] = 'serial'

    return {
        'site_id': site_id,
        'scale_id': active.get('id'),
        'scale_role': active.get('role') or active_set,
        'adapter_id': adapter_id,
        'connection': merged,
        'transport': merged.get('transport') or 'serial',
    }


class ScaleBackendSession:
    """Thread-safe process singleton for backend scale transport."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._connected = False
        self._adapter_id: Optional[str] = None
        self._scale_id: Optional[str] = None
        self._transport: Optional[str] = None
        self._connection: dict[str, Any] = {}
        self._last_reading: Optional[dict[str, Any]] = None
        self._error: Optional[str] = None
        self._bytes_received = 0
        self._last_raw_line: Optional[str] = None
        self._sock: Optional[socket.socket] = None
        self._serial: Optional[serial.Serial] = None
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._ole_ready: Optional[threading.Event] = None
        self._ole_error: Optional[str] = None

    def status(self) -> dict[str, Any]:
        with self._lock:
            return {
                'connected': self._connected,
                'adapter_id': self._adapter_id,
                'scale_id': self._scale_id,
                'transport': self._transport,
                'last_reading': self._last_reading,
                'error': self._error,
                'bytes_received': self._bytes_received,
                'last_raw_line': self._last_raw_line,
            }

    def reading(self) -> dict[str, Any]:
        with self._lock:
            return {
                'reading': self._last_reading,
                'connected': self._connected,
                'bytes_received': self._bytes_received,
                'last_raw_line': self._last_raw_line,
                'error': self._error,
            }

    def disconnect(self) -> None:
        with self._lock:
            self._stop.set()
            sock = self._sock
            ser = self._serial
            self._sock = None
            self._serial = None
            self._connected = False
            self._adapter_id = None
            self._scale_id = None
            self._transport = None
            self._connection = {}
            self._last_reading = None
            self._error = None
            self._bytes_received = 0
            self._last_raw_line = None
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                sock.close()
            except OSError:
                pass
        if ser is not None:
            try:
                ser.close()
            except SerialException:
                pass
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=2.0)
        self._thread = None
        self._ole_ready = None
        self._ole_error = None
        self._stop.clear()

    def connect(self, overrides: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        overrides = overrides or {}
        ctx = get_active_scale_context_from_db()
        transport = ctx['transport'] or 'serial'
        if transport == 'web_serial':
            raise ValueError('Транспорт web_serial доступен только в браузере')
        if transport not in ('tcp', 'serial', 'ole'):
            raise ValueError(f'Неизвестный транспорт: {transport}')

        connection = dict(ctx['connection'])
        if overrides.get('host'):
            connection['host'] = overrides['host']
        if overrides.get('tcpPort') is not None:
            connection['tcpPort'] = overrides['tcpPort']
        if overrides.get('serialPath'):
            connection['serialPath'] = normalize_serial_path(overrides['serialPath'])
        elif connection.get('serialPath'):
            connection['serialPath'] = normalize_serial_path(connection['serialPath'])
        if overrides.get('oleProgId'):
            connection['oleProgId'] = overrides['oleProgId']
        if overrides.get('oleDeviceId') is not None:
            connection['oleDeviceId'] = overrides['oleDeviceId']

        adapter_id = ctx['adapter_id']
        self._validate_custom_connection(adapter_id, connection)
        self.disconnect()

        if transport == 'serial':
            return self._connect_serial(ctx, connection, adapter_id)
        if transport == 'ole':
            return self._connect_ole(ctx, connection, adapter_id)
        return self._connect_tcp(ctx, connection, adapter_id)

    def _validate_custom_connection(self, adapter_id: str, connection: dict[str, Any]) -> None:
        if adapter_id != 'custom':
            return
        regex_src = (connection.get('parseRegex') or '').strip()
        mask = (connection.get('parseMask') or '').strip()
        if not regex_src and not mask:
            raise ValueError('Задайте regex или маску разбора веса')
        if regex_src:
            try:
                re.compile(regex_src)
            except re.error as exc:
                raise ValueError(f'Некорректное регулярное выражение: {exc}') from exc

    def _connect_ole(
        self,
        ctx: dict[str, Any],
        connection: dict[str, Any],
        adapter_id: str,
    ) -> dict[str, Any]:
        try:
            import pythoncom  # noqa: F401
            import win32com.client  # noqa: F401
        except Exception as exc:
            raise ValueError(
                'OLE-транспорт недоступен: установите pywin32 (win32com)'
            ) from exc

        prog_id = normalize_ole_prog_id(connection.get('oleProgId'))
        wid = normalize_ole_device_id(connection.get('oleDeviceId'))
        connection = {
            **connection,
            'oleProgId': prog_id,
            'oleDeviceId': wid,
        }

        with self._lock:
            self._connected = False
            self._adapter_id = adapter_id
            self._scale_id = ctx['scale_id']
            self._transport = 'ole'
            self._connection = connection
            self._last_reading = None
            self._error = None
            self._bytes_received = 0
            self._last_raw_line = None
            self._stop.clear()
            ready = threading.Event()
            self._ole_ready = ready
            self._ole_error = None

        self._thread = threading.Thread(
            target=self._read_loop_ole,
            args=(prog_id, wid, ready),
            name='scale-ole-reader',
            daemon=True,
        )
        self._thread.start()
        if not ready.wait(timeout=10.0):
            self.disconnect()
            raise OSError(f'Не удалось запустить OLE-сервер {prog_id}: таймаут')
        if self._ole_error:
            error = self._ole_error
            self.disconnect()
            raise OSError(f'Не удалось подключиться к OLE-серверу {prog_id}: {error}')
        logger.info('Scale OLE connected to %s WID=%s adapter=%s', prog_id, wid, adapter_id)
        return {
            'connected': True,
            'adapter_id': adapter_id,
            'transport': 'ole',
            'oleProgId': prog_id,
            'oleDeviceId': wid,
        }

    def _connect_tcp(
        self,
        ctx: dict[str, Any],
        connection: dict[str, Any],
        adapter_id: str,
    ) -> dict[str, Any]:
        host = connection.get('host') or '127.0.0.1'
        port = int(connection.get('tcpPort') or 9001)

        sock = socket.create_connection((host, port), timeout=5.0)
        sock.settimeout(1.0)

        with self._lock:
            self._sock = sock
            self._connected = True
            self._adapter_id = adapter_id
            self._scale_id = ctx['scale_id']
            self._transport = 'tcp'
            self._connection = connection
            self._last_reading = None
            self._error = None
            self._bytes_received = 0
            self._last_raw_line = None
            self._stop.clear()

        self._thread = threading.Thread(
            target=self._read_loop_tcp,
            name='scale-tcp-reader',
            daemon=True,
        )
        self._thread.start()
        logger.info('Scale TCP connected to %s:%s adapter=%s', host, port, adapter_id)
        return {
            'connected': True,
            'adapter_id': adapter_id,
            'transport': 'tcp',
        }

    def _connect_serial(
        self,
        ctx: dict[str, Any],
        connection: dict[str, Any],
        adapter_id: str,
    ) -> dict[str, Any]:
        port_path = normalize_serial_path(connection.get('serialPath'))
        if not port_path:
            raise ValueError('Укажите COM-порт (например COM3)')

        baud = int(connection.get('baudRate') or 9600)
        try:
            ser = serial.Serial(
                port=port_path,
                baudrate=baud,
                parity=_map_parity(connection.get('parity')),
                bytesize=_map_data_bits(connection.get('dataBits')),
                stopbits=_map_stop_bits(connection.get('stopBits')),
                timeout=1.0,
            )
        except SerialException as exc:
            raise OSError(f'Не удалось открыть {port_path}: {exc}') from exc

        try:
            ser.dtr = True
            ser.rts = True
            reset = getattr(ser, 'reset_input_buffer', None)
            if callable(reset):
                reset()
        except SerialException:
            pass

        with self._lock:
            self._serial = ser
            self._connected = True
            self._adapter_id = adapter_id
            self._scale_id = ctx['scale_id']
            self._transport = 'serial'
            self._connection = connection
            self._last_reading = None
            self._error = None
            self._bytes_received = 0
            self._last_raw_line = None
            self._stop.clear()

        self._thread = threading.Thread(
            target=self._read_loop_serial,
            name='scale-serial-reader',
            daemon=True,
        )
        self._thread.start()
        logger.info('Scale serial connected to %s adapter=%s baud=%s', port_path, adapter_id, baud)
        return {
            'connected': True,
            'adapter_id': adapter_id,
            'transport': 'serial',
            'serialPath': port_path,
        }

    def _handle_line(self, line: str) -> None:
        with self._lock:
            self._last_raw_line = line
        try:
            reading = parse_frame(
                self._adapter_id or 'microsim-m0601',
                line,
                self._connection,
            )
        except ValueError as exc:
            with self._lock:
                self._error = str(exc)
            return
        if reading:
            with self._lock:
                self._last_reading = reading
                self._error = None

    def _extract_lines(self, buffer: str) -> tuple[list[str], str]:
        term = self._connection.get('lineTerminator') or '\r\n'
        lines: list[str] = []

        if term:
            while True:
                idx = buffer.find(term)
                if idx == -1:
                    break
                line = buffer[:idx].strip()
                buffer = buffer[idx + len(term) :]
                if line:
                    lines.append(line)

        if self._transport == 'serial' and buffer:
            while True:
                match = re.search(r'[\r\n]', buffer)
                if not match:
                    break
                line = buffer[: match.start()].strip()
                buffer = buffer[match.end() :]
                if line:
                    lines.append(line)

        return lines, buffer

    def _try_parse_tail(self, buffer: str) -> str:
        if self._transport != 'serial':
            return buffer
        candidate = buffer.strip()
        if len(candidate) < 3:
            return buffer
        try:
            reading = parse_frame(
                self._adapter_id or 'microsim-m0601',
                candidate,
                self._connection,
            )
        except ValueError:
            return buffer
        if reading:
            with self._lock:
                self._last_reading = reading
                self._last_raw_line = candidate
                self._error = None
            return ''
        return buffer

    def _process_buffer(self, buffer: str) -> str:
        lines, buffer = self._extract_lines(buffer)
        for line in lines:
            self._handle_line(line)
        if self._transport == 'serial' and buffer:
            buffer = self._try_parse_tail(buffer)
        return buffer

    def _ingest_chunk(self, chunk: bytes, buffer: str) -> str:
        if not chunk:
            return buffer
        with self._lock:
            self._bytes_received += len(chunk)
        buffer += chunk.decode('utf-8', errors='replace')
        return self._process_buffer(buffer)

    def _read_loop_tcp(self) -> None:
        buffer = ''
        sock = self._sock
        if sock is None:
            return
        while not self._stop.is_set():
            try:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                buffer = self._ingest_chunk(chunk, buffer)
            except socket.timeout:
                continue
            except OSError as exc:
                with self._lock:
                    self._error = f'Ошибка TCP: {exc}'
                    self._connected = False
                break
        with self._lock:
            self._connected = False
        logger.info('Scale TCP read loop ended')

    def _uses_microsim_metrabus(self) -> bool:
        """Для Микросим М0601 в serial по умолчанию активный опрос Metrabus (Pu.6 = 6)."""
        if self._adapter_id != 'microsim-m0601':
            return False
        return str(self._connection.get('protocol') or 'metrabus').lower() != 'ascii'

    def _handle_metrabus_frame(self, raw: bytes) -> None:
        reading = parse_metrabus_reading(raw)
        if reading is None:
            return
        with self._lock:
            self._last_reading = reading
            self._last_raw_line = reading['raw']
            self._error = None

    def _poll_loop_microsim_metrabus(self, ser: serial.Serial) -> None:
        """Активный опрос Microsim: запрос 2E 7F каждые 0.3 с, разбор копии индикатора."""
        try:
            interval = float(self._connection.get('pollInterval') or METRABUS_POLL_INTERVAL)
        except (TypeError, ValueError):
            interval = METRABUS_POLL_INTERVAL
        interval = max(0.05, interval)
        request = metrabus_build_request()
        try:
            ser.timeout = 0.05
        except (OSError, ValueError):
            pass
        raw_buf = bytearray()
        next_poll = time.monotonic()
        while not self._stop.is_set():
            now = time.monotonic()
            if now >= next_poll:
                try:
                    ser.write(request)
                    ser.flush()
                except SerialException as exc:
                    with self._lock:
                        self._error = f'Ошибка COM: {exc}'
                        self._connected = False
                    break
                next_poll = now + interval
            try:
                chunk = ser.read(4096)
            except SerialException as exc:
                with self._lock:
                    self._error = f'Ошибка COM: {exc}'
                    self._connected = False
                break
            if not chunk:
                continue
            with self._lock:
                self._bytes_received += len(chunk)
            raw_buf.extend(chunk)
            if len(raw_buf) > 65536:
                del raw_buf[:-4096]
            for frame in extract_metrabus_frames(raw_buf):
                self._handle_metrabus_frame(frame)
        with self._lock:
            self._connected = False
        logger.info('Scale serial Metrabus poll loop ended')

    def _read_loop_serial(self) -> None:
        ser = self._serial
        if ser is None:
            return
        if self._uses_microsim_metrabus():
            self._poll_loop_microsim_metrabus(ser)
            return
        buffer = ''
        while not self._stop.is_set():
            try:
                chunk = ser.read(4096)
                if not chunk:
                    continue
                buffer = self._ingest_chunk(chunk, buffer)
            except SerialException as exc:
                with self._lock:
                    self._error = f'Ошибка COM: {exc}'
                    self._connected = False
                break
        with self._lock:
            self._connected = False
        logger.info('Scale serial read loop ended')

    def _read_loop_ole(self, prog_id: str, wid: int, ready: threading.Event) -> None:
        pythoncom = None
        com_initialized = False
        ole = None
        try:
            import pythoncom
            import win32com.client

            pythoncom.CoInitialize()
            com_initialized = True
            ole = win32com.client.Dispatch(prog_id)
            with self._lock:
                self._connected = True
                self._error = None
            ready.set()
            while not self._stop.is_set():
                reading, note = _ole_read_reading(ole, wid)
                with self._lock:
                    if reading:
                        self._last_reading = reading
                        self._last_raw_line = reading['raw']
                        self._bytes_received += 1
                        self._error = None
                    elif note:
                        self._last_raw_line = note
                        if note.startswith('Ошибка OLE'):
                            self._error = note
                self._stop.wait(0.25)
        except Exception as exc:
            with self._lock:
                self._connected = False
                self._error = f'Ошибка OLE: {exc}'
                self._ole_error = str(exc)
            if not ready.is_set():
                ready.set()
        finally:
            try:
                if ole is not None:
                    del ole
            except Exception:
                pass
            if com_initialized and pythoncom is not None:
                try:
                    pythoncom.CoUninitialize()
                except Exception:
                    pass
            with self._lock:
                if self._transport == 'ole':
                    self._connected = False
            ready.set()
            logger.info('Scale OLE read loop ended')


_session = ScaleBackendSession()


def get_scale_session() -> ScaleBackendSession:
    return _session
