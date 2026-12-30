"""Vescom WeightOLE.Enhanced transport helpers."""

import pytest

from scale_io import (
    OLE_DEFAULT_DEVICE_ID,
    OLE_DEFAULT_PROG_ID,
    _ole_read_reading,
    normalize_ole_device_id,
    normalize_ole_prog_id,
)


class FakeOle:
    def __init__(
        self,
        current=123.45,
        current_state=0,
        status=0x00000002,
        status_state=0,
        stable=False,
        stable_state=0,
        fail=None,
    ):
        self.current = current
        self.current_state = current_state
        self.status = status
        self.status_state = status_state
        self.stable = stable
        self.stable_state = stable_state
        self.fail = fail
        self.last_state = 4

    def _maybe_fail(self):
        if self.fail is not None:
            raise self.fail

    def GetCurrent(self, wid, state_ptr):
        self._maybe_fail()
        assert state_ptr == 0
        self.last_state = self.current_state
        return self.current

    def GetStatus(self, wid, state_ptr):
        self._maybe_fail()
        assert state_ptr == 0
        self.last_state = self.status_state
        return self.status

    def GetIsStable(self, wid, state_ptr):
        self._maybe_fail()
        assert state_ptr == 0
        self.last_state = self.stable_state
        return self.stable

    def GetLastVariableState(self):
        return self.last_state


def test_ole_reads_weight_and_status_bits():
    reading, note = _ole_read_reading(FakeOle(current=1500.25, status=0x00000002), 2)
    assert note is None
    assert reading is not None
    assert reading['weight'] == 1500.25
    assert reading['stable'] is True
    assert reading['negative'] is False
    assert 'WID=2' in reading['raw']
    assert 'status=0x00000002' in reading['raw']


def test_ole_negative_weight_and_unstable_status():
    reading, note = _ole_read_reading(FakeOle(current=-12.5, status=0), 1)
    assert note is None
    assert reading is not None
    assert reading['weight'] == -12.5
    assert reading['negative'] is True
    assert reading['stable'] is False


def test_ole_no_actual_data_returns_note():
    reading, note = _ole_read_reading(FakeOle(current=0, current_state=1), 2)
    assert reading is None
    assert note is not None
    assert 'состояние 1' in note


def test_ole_status_state_falls_back_to_is_stable():
    reading, note = _ole_read_reading(
        FakeOle(current=10.0, status_state=1, stable=True, stable_state=0),
        2,
    )
    assert note is None
    assert reading is not None
    assert reading['stable'] is True


def test_ole_com_exception_is_reported():
    reading, note = _ole_read_reading(FakeOle(fail=RuntimeError('RPC failed')), 2)
    assert reading is None
    assert note is not None
    assert note.startswith('Ошибка OLE:')
    assert 'RPC failed' in note


class TupleFakeOle(FakeOle):
    """Mimics win32com dynamic dispatch returning (result, out_state)."""

    def GetCurrent(self, wid, state_ptr):
        return (super().GetCurrent(wid, state_ptr), 0)

    def GetStatus(self, wid, state_ptr):
        return (super().GetStatus(wid, state_ptr), 0)

    def GetIsStable(self, wid, state_ptr):
        return (super().GetIsStable(wid, state_ptr), 0)


def test_ole_unwraps_pywin32_tuple_results():
    reading, note = _ole_read_reading(TupleFakeOle(current=1500.25, status=0x00000002), 2)
    assert note is None
    assert reading is not None
    assert reading['weight'] == 1500.25
    assert reading['stable'] is True
    assert reading['negative'] is False


def test_ole_tuple_status_fallback_unwraps_is_stable():
    reading, note = _ole_read_reading(
        TupleFakeOle(current=10.0, status_state=1, stable=False, stable_state=0),
        2,
    )
    assert note is None
    assert reading is not None
    assert reading['stable'] is False


def test_ole_tuple_no_actual_data_returns_note():
    reading, note = _ole_read_reading(TupleFakeOle(current=0, current_state=1), 2)
    assert reading is None
    assert note is not None
    assert 'состояние 1' in note


def test_normalize_ole_settings():
    assert normalize_ole_prog_id('') == OLE_DEFAULT_PROG_ID
    assert normalize_ole_prog_id(' WeightOLE.Enhanced ') == 'WeightOLE.Enhanced'
    assert normalize_ole_device_id(None) == OLE_DEFAULT_DEVICE_ID
    assert normalize_ole_device_id('1') == 1
    assert normalize_ole_device_id(2) == 2
    with pytest.raises(ValueError):
        normalize_ole_device_id(0)
    with pytest.raises(ValueError):
        normalize_ole_device_id(70000)
    with pytest.raises(ValueError):
        normalize_ole_device_id('abc')
