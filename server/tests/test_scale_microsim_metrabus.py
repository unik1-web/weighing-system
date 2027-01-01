"""Microsim M0601: активный опрос Metrabus 2E 7F (кадры из лога обмена DevNet.exe)."""

from scale_io import (
    METRABUS_POLL_REQUEST,
    ScaleBackendSession,
    decode_seg7_display,
    extract_metrabus_frames,
    metrabus_build_request,
    metrabus_checksum,
    metrabus_escape,
    parse_metrabus_frame,
    parse_metrabus_reading,
)

# Реальные кадры из 22_DevNet.exe_COM3.log (COM3, 9600 8N1, Pu.6 = 6)
REQ_DATA = bytes.fromhex('ff 21 20 2e 7f af 03')
RSP_ZERO = bytes.fromhex(
    'ff 20 21 2e 7f 10 00 00 01 28 0f 00 00 00 00 00 00 00 04 1c 00 04 00 00 04 00 2f '
    '10 00 10 00 10 00 40 c0 c0 fe 03'
)
RSP_TARA = bytes.fromhex(
    'ff 20 21 2e 7f 10 00 00 01 28 17 00 00 00 00 00 00 00 04 1c 00 04 00 00 04 02 3f '
    '87 88 af 88 10 00 10 00 63 03'
)
RSP_MENU = bytes.fromhex(
    'ff 20 21 2e 7f 10 00 00 01 28 0e 00 00 00 00 00 00 00 10 fc 1c 00 04 00 00 04 00 2f '
    '92 86 87 bf c0 10 00 54 03'
)


def _build_response(payload: bytes) -> bytes:
    body = bytes.fromhex('ff 20 21 2e 7f') + payload
    ck = metrabus_checksum(body)
    return b'\xff' + metrabus_escape(body[1:] + bytes((ck,))) + b'\x03'


def test_build_poll_request_matches_log():
    assert METRABUS_POLL_REQUEST == REQ_DATA
    assert metrabus_build_request() == REQ_DATA


def test_parse_real_zero_frame():
    rec = parse_metrabus_frame(RSP_ZERO)
    assert rec is not None
    assert rec['data'][:2] == b'\x2e\x7f'
    payload = rec['data'][2:]
    assert len(payload) == 27
    assert decode_seg7_display(payload[21:27]) == '   0.00'

    reading = parse_metrabus_reading(RSP_ZERO)
    assert reading is not None
    assert reading['weight'] == 0.0
    assert reading['unit'] == 'kg'
    assert reading['stable'] is True
    assert reading['negative'] is False
    assert reading['raw'] == '0.00'


def test_non_numeric_display_is_not_a_weight():
    assert parse_metrabus_reading(RSP_TARA) is None
    assert parse_metrabus_reading(RSP_MENU) is None
    payload = parse_metrabus_frame(RSP_TARA)['data'][2:]
    assert decode_seg7_display(payload[21:27]) == 'tArA  '


def test_synthetic_weight_from_indicator_copy():
    payload = bytearray(27)
    # " 172.60": [пробел][1][7][2.][6][0] — 7-сегментный код с активным нулём
    payload[21:27] = bytes.fromhex('ff f9 f8 24 82 c0')
    raw = _build_response(bytes(payload))
    assert decode_seg7_display(payload[21:27]) == ' 172.60'
    reading = parse_metrabus_reading(raw)
    assert reading is not None
    assert reading['weight'] == 172.6
    assert reading['raw'] == '172.60'


def test_bad_checksum_frame_rejected():
    broken = bytearray(RSP_ZERO)
    broken[-2] ^= 0x01
    assert parse_metrabus_frame(bytes(broken)) is None
    assert parse_metrabus_reading(bytes(broken)) is None


def test_extract_frames_from_escaped_stream():
    stream = bytearray(REQ_DATA + RSP_MENU + RSP_ZERO)
    frames = extract_metrabus_frames(stream)
    assert frames == [REQ_DATA, RSP_MENU, RSP_ZERO]
    assert stream == bytearray()


def test_session_uses_metrabus_for_microsim_by_default():
    session = ScaleBackendSession()
    session._adapter_id = 'microsim-m0601'
    session._connection = {}
    assert session._uses_microsim_metrabus() is True

    session._connection = {'protocol': 'metrabus'}
    assert session._uses_microsim_metrabus() is True

    session._connection = {'protocol': 'ascii'}
    assert session._uses_microsim_metrabus() is False

    session._adapter_id = 'newton'
    session._connection = {}
    assert session._uses_microsim_metrabus() is False


def test_session_handles_metrabus_frames():
    session = ScaleBackendSession()
    session._handle_metrabus_frame(RSP_TARA)
    assert session._last_reading is None

    session._handle_metrabus_frame(RSP_ZERO)
    assert session._last_reading is not None
    assert session._last_reading['weight'] == 0.0
    assert session._last_raw_line == '0.00'
    assert session._error is None
