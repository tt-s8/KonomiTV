from types import SimpleNamespace
from typing import Any

import pytest

from app.utils.edcb import EDCBTuner as EDCBTunerModule
from app.utils.edcb.EDCBTuner import EDCBTuner


class FakeCtrlCmdUtil:
    """ CtrlCmdUtil の代わりに EDCB への送信内容を記録するフェイク """

    # テストごとに差し替える応答と、送信されたコマンドの記録
    tuner_processes: list[dict[str, Any]] | None = []
    set_ch_result: int | None = 1234
    calls: list[tuple[str, Any]] = []

    async def sendEnumTunerProcess(self) -> list[dict[str, Any]] | None:
        self.calls.append(('sendEnumTunerProcess', None))
        return self.tuner_processes

    async def sendNwTVIDSetCh(self, set_ch_info: Any) -> int | None:
        self.calls.append(('sendNwTVIDSetCh', set_ch_info))
        return self.set_ch_result

    async def sendNwTVIDClose(self, nwtv_id: int) -> bool:
        self.calls.append(('sendNwTVIDClose', nwtv_id))
        return True


def RecordingTunerProcess(process_id: int = 5678) -> dict[str, Any]:
    """ 同じ物理チャンネル (NID 4 / TSID 16625) を録画中のチューナープロセス情報 """
    return {
        'tuner_id': 0,
        'process_id': process_id,
        'drop': 0,
        'scramble': 0,
        'signal_lv': 20.0,
        'space': 0,
        'ch': 0,
        'onid': 4,
        'tsid': 16625,
        'rec_flag': True,
        'epg_cap_flag': False,
        'extra_flags': 0,
    }


@pytest.fixture(autouse=True)
def fake_ctrl_cmd(monkeypatch: pytest.MonkeyPatch) -> type[FakeCtrlCmdUtil]:
    """ EDCBTuner が使う CtrlCmdUtil をフェイクに差し替える """
    FakeCtrlCmdUtil.tuner_processes = []
    FakeCtrlCmdUtil.set_ch_result = 1234
    FakeCtrlCmdUtil.calls = []
    monkeypatch.setattr(EDCBTunerModule, 'CtrlCmdUtil', FakeCtrlCmdUtil)
    return FakeCtrlCmdUtil


async def test_set_channel__shares_recording_tuner_first(fake_ctrl_cmd: type[FakeCtrlCmdUtil]) -> None:
    """ 録画中のチューナーがあれば、自分の視聴用チューナーを起動せずにその出力を共用すること """
    fake_ctrl_cmd.tuner_processes = [RecordingTunerProcess()]
    tuner = EDCBTuner(500, 'owner')

    result = await tuner.setChannel(4, 101, 16625, 'owner')

    assert result is True
    assert tuner.isRecordingTunerShared() is True
    assert [name for name, _ in fake_ctrl_cmd.calls] == ['sendEnumTunerProcess']


async def test_set_channel__starts_own_tuner_without_recording(fake_ctrl_cmd: type[FakeCtrlCmdUtil]) -> None:
    """ 録画中のチューナーがなければ、従来どおり自分の視聴用チューナーを起動すること """
    fake_ctrl_cmd.tuner_processes = []
    tuner = EDCBTuner(500, 'owner')

    result = await tuner.setChannel(4, 101, 16625, 'owner')

    assert result is True
    assert tuner.isRecordingTunerShared() is False
    assert [name for name, _ in fake_ctrl_cmd.calls] == ['sendEnumTunerProcess', 'sendNwTVIDSetCh']


async def test_set_channel__starts_own_tuner_when_enum_fails(fake_ctrl_cmd: type[FakeCtrlCmdUtil]) -> None:
    """ 録画中チューナーの確認に失敗したときは、自分の視聴用チューナーの起動に進むこと """
    fake_ctrl_cmd.tuner_processes = None
    tuner = EDCBTuner(500, 'owner')

    result = await tuner.setChannel(4, 101, 16625, 'owner')

    assert result is True
    assert tuner.isRecordingTunerShared() is False
    assert [name for name, _ in fake_ctrl_cmd.calls] == ['sendEnumTunerProcess', 'sendNwTVIDSetCh']


async def test_set_channel__closes_idle_own_tuner_when_sharing(fake_ctrl_cmd: type[FakeCtrlCmdUtil]) -> None:
    """ 共用に切り替えるとき、再利用待ちで起動したままの自分の視聴用チューナーを閉じること """
    fake_ctrl_cmd.tuner_processes = [RecordingTunerProcess()]
    tuner = EDCBTuner(500, 'owner')
    # 再利用待ちで自分の視聴用チューナーが起動したままの状態にする
    setattr(tuner, '_edcb_process_id', 9999)

    result = await tuner.setChannel(4, 101, 16625, 'owner')

    assert result is True
    assert tuner.isRecordingTunerShared() is True
    assert fake_ctrl_cmd.calls == [('sendEnumTunerProcess', None), ('sendNwTVIDClose', 500)]


async def test_set_channel__shares_recording_started_during_retry(
    fake_ctrl_cmd: type[FakeCtrlCmdUtil],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """ 自分の視聴用チューナーを起動できず、その間に録画が始まったときは録画中チューナーを共用すること """
    # 最初の確認では録画がなく、視聴用チューナーの起動に失敗した後の確認では録画が始まっている状態にする
    enum_results: list[list[dict[str, Any]] | None] = [[], [RecordingTunerProcess()]]

    class FakeCtrlCmdUtilWithSequence(FakeCtrlCmdUtil):
        async def sendEnumTunerProcess(self) -> list[dict[str, Any]] | None:
            self.calls.append(('sendEnumTunerProcess', None))
            return enum_results.pop(0)

    FakeCtrlCmdUtilWithSequence.calls = fake_ctrl_cmd.calls
    FakeCtrlCmdUtilWithSequence.set_ch_result = None
    monkeypatch.setattr(EDCBTunerModule, 'CtrlCmdUtil', FakeCtrlCmdUtilWithSequence)
    # リトライのタイムアウト (5秒) を待たずに済むよう、時刻を進める
    monotonic_values = iter([0.0, 10.0])
    monkeypatch.setattr(EDCBTunerModule, 'time', SimpleNamespace(monotonic=lambda: next(monotonic_values)))
    tuner = EDCBTuner(500, 'owner')

    result = await tuner.setChannel(4, 101, 16625, 'owner')

    assert result is True
    assert tuner.isRecordingTunerShared() is True
    assert [name for name, _ in fake_ctrl_cmd.calls] == ['sendEnumTunerProcess', 'sendNwTVIDSetCh', 'sendEnumTunerProcess']
