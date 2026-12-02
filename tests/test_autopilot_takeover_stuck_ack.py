"""换凭据后撞号滞留的回执,转为人工之后仍是 409 autopilot_ack_conflict。

12-02 S2 C 路:同一台平板 /device/attach 换发新凭据,第一条 tts_started 带
device_event_seq=1,撞上旧凭据在本场用过的 1 号。apply_device_ack 先跑
resolve_ack_replay、后过门禁和模式检查,所以研究者收麦、转人工之后,这条回执重放
仍是 ack_conflict,人工暂停里、人工继续后都一样,永远不是客户端会丢弃的
autopilot_command_not_current。不撞号的回执在人工暂停里拿到 runtime_inactive(门禁
要求运行态 active),人工继续后才是 command_not_current。老人端的所有权探测先重放
回执再读 /next(web/src/patient/autopilotProbePolicy.ts drainPendingUnlessReleased),
这里钉住它依赖的服务器事实:两种回执的拒因如上;/next 在转人工之后一直回 409
autopilot_not_active。
"""
from test_autopilot_api import (
    SESSION_ID, _ack_body, _device_next, _enable_p0a, _resume, _start,
    api_clients as api_clients,
)
from test_autopilot_revoked_issued_capability_proof import (
    _code, _reattach_same_device, _status, _takeover,
)


def _ack_path(command: dict) -> str:
    return f"/sessions/{SESSION_ID}/autopilot/commands/{command['command_key']}/acks"


def test_colliding_ack_stays_a_conflict_after_takeover_while_next_proves_release(
        api_clients, monkeypatch):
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
    resumed = _resume(api_clients, key="resume-after-reattach-stuck-0001",
                      expected_revision=_status(api_clients)["state_revision"])
    assert resumed.status_code == 200, resumed.text
    reissued = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert reissued.status_code == 200, reissued.text
    command = reissued.json()
    stuck = _ack_body(command, ack_type="tts_started",
                      ack_key="ack-new-capability-started-0001", device_event_seq=1)
    first = api_clients.device.post(_ack_path(command), headers=new_headers, json=stuck)
    assert first.status_code == 409, first.text
    assert _code(first) == "autopilot_ack_conflict"

    # 研究者暂停 → 这条命令的发行凭据(新凭据)收麦 → 转为人工操作。
    assert api_clients.account.post(f"/sessions/{SESSION_ID}/pause").status_code == 200
    drained = api_clients.device.post(
        f"/sessions/{SESSION_ID}/autopilot/commands/{command['command_key']}/drain-ack",
        headers=new_headers)
    assert drained.status_code == 200, drained.text
    taken = _takeover(api_clients, key="takeover-after-stuck-ack-0001",
                      expected_revision=drained.json()["state_revision"])
    assert taken.status_code == 200, taken.text
    assert taken.json()["mode"] == "manual"

    # 同一命令换一个没用过的号:越过重放判定,拒因才由门禁和模式检查决定。
    fresh = _ack_body(command, ack_type="tts_started",
                      ack_key="ack-new-capability-started-0002", device_event_seq=2)

    def refusal(response) -> str:
        assert response.status_code == 409, response.text
        return _code(response)

    def facts() -> tuple[str, str, str]:
        return (
            refusal(api_clients.device.post(
                _ack_path(command), headers=new_headers, json=stuck)),
            refusal(api_clients.device.post(
                _ack_path(command), headers=new_headers, json=fresh)),
            refusal(api_clients.device.get(
                f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)),
        )

    assert facts() == (
        "autopilot_ack_conflict", "autopilot_runtime_inactive", "autopilot_not_active")
    # 研究者在人工流程里点继续:老人端的 resume 下降沿重探就落在这之后。
    resumed = api_clients.account.post(f"/sessions/{SESSION_ID}/resume")
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["status"] == "active"
    assert facts() == (
        "autopilot_ack_conflict", "autopilot_command_not_current", "autopilot_not_active")
