"""同一台平板换凭据之后,第一条 ACK 的设备事件序号要接着本场往后数。

2026-12-02 S2 07:41:57 同一台平板 /device/attach 换发新凭据、吊销旧凭据;07:44:21
新凭据的第一条 tts_started 带 device_event_seq=1,撞上旧凭据在本场用过的 1 号,
409 autopilot_ack_conflict。客户端 checkpoint 按凭据摘要存,换凭据后从 1 重数;
服务器的重放分类先于任何代际与设备检查,按 (session_id, device_id_hash,
device_event_seq) 查旧回执(唯一约束 uq_runtime_command_ack_device_seq 也是这三列),
而按凭据计的高水位只要求严格变大。这里钉住这份服务器契约:新凭据的第一条 ACK
撞上旧号必 409、同一条重放仍 409(客户端那条 pending 永远收不了口);接在本场最大号
之后就被接受,序号也不要求连续。客户端修法见 web/src/patient/autopilotAckDelivery.ts。
"""
import pytest
from sqlmodel import Session, select

from app import device_capability
from app.models import PatientDeviceCapability, RuntimeCommandAck
from test_autopilot_api import (
    SESSION_ID, _ack_body, _device_next, _enable_p0a, _resume, _start,
    api_clients as api_clients,
)
from test_autopilot_revoked_issued_capability_proof import (
    _code, _reattach_same_device, _status,
)


def _ack_path(command: dict) -> str:
    return f"/sessions/{SESSION_ID}/autopilot/commands/{command['command_key']}/acks"


@pytest.mark.parametrize("first_seq, conflict", [
    (1, True),    # 旧凭据在本场用过的号:12-02 的 409
    (2, False),   # 本场最大号 + 1:客户端修复后发出的号
    (5, False),   # 高水位只要求严格变大,不要求连续
])
def test_first_ack_of_a_reattached_capability_must_continue_the_device_sequence(
        api_clients, monkeypatch, first_seq, conflict):
    _enable_p0a(monkeypatch)
    assert _start(api_clients).status_code == 200
    question = _device_next(api_clients)
    assert question is not None and question["kind"] == "tts"
    old_started = api_clients.device.post(
        _ack_path(question), headers=api_clients.device_headers,
        json=_ack_body(question, ack_type="tts_started",
                       ack_key="ack-old-capability-started-0001", device_event_seq=1))
    assert old_started.status_code == 200, old_started.text
    assert api_clients.account.post(f"/sessions/{SESSION_ID}/pause").status_code == 200

    new_headers = _reattach_same_device(api_clients)
    resumed = _resume(api_clients, key="resume-after-reattach-seq-0001",
                      expected_revision=_status(api_clients)["state_revision"])
    assert resumed.status_code == 200, resumed.text
    reissued = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert reissued.status_code == 200, reissued.text
    command = reissued.json()
    assert command["kind"] == "tts" and command["command_key"] != question["command_key"]

    body = _ack_body(command, ack_type="tts_started",
                     ack_key=f"ack-new-capability-started-{first_seq:04d}",
                     device_event_seq=first_seq)
    first = api_clients.device.post(_ack_path(command), headers=new_headers, json=body)
    new_hash = device_capability.token_hash(new_headers["X-Device-Capability"])
    if conflict:
        assert first.status_code == 409, first.text
        assert _code(first) == "autopilot_ack_conflict"
        again = api_clients.device.post(_ack_path(command), headers=new_headers, json=body)
        assert again.status_code == 409, again.text
        assert _code(again) == "autopilot_ack_conflict"
    else:
        assert first.status_code == 200, first.text
        assert first.json()["replayed"] is False
        assert first.json()["command_state"] == "started"
    with Session(api_clients.engine) as session:
        new = session.get(PatientDeviceCapability, new_hash)
        assert new.last_autopilot_event_seq == (0 if conflict else first_seq)
        seqs = sorted(row.device_event_seq for row in session.exec(
            select(RuntimeCommandAck).where(RuntimeCommandAck.session_id == SESSION_ID)))
    assert seqs == ([1] if conflict else [1, first_seq])
