"""暂停中重配对吊销了发行凭据:同事务记一条换设备暂停,与 09-17 运行中换设备同一份证明。

2026-12-02 S2(第 2 周正式训练)07:45:05 研究者暂停,07:45:52 同一台平板整页刷新后
/device/attach 换发新凭据、吊销旧凭据。场次已是 paused,换设备围栏原样返回、什么都不写,
最新事实仍是研究者暂停;收麦只认命令的发行凭据,而它已吊销,新页面永远交不出证明,
takeover_ready 恒假,控制台既没有「继续 AI 自动带练」也没有「转为人工操作」,只能中止。

现在:最新事实是一次待收麦的暂停、那条命令的发行凭据正是这次配对吊销的,围栏就在同一事务
追加一条 paused→paused 的换设备暂停(system / autopilot_device_rotated / device_rotation),
推进 revision。解锁靠 _rotation_proves_media_terminal;控制台看到的是更大的 revision,不会
把 takeover_ready 的翻转当成同版本矛盾。任何设备的同场次重配对都算(与 09-17 一致):旧设备
的物理媒体没有被证明已停,依据是被吊销的凭据写不进任何事实。
"""
from datetime import datetime, timedelta, timezone

import pytest
from sqlmodel import Session, select

from app import (ai_quality_service, autopilot_ledger, autopilot_service,
                 device_capability, patient_pairing, provider_readiness)
from app.models import (
    AttemptCaptureProcessing, AttemptEvent, AudioAssetRow, AudioCaptureReceipt,
    AutopilotControlEvent, InteractionEvent, LiveState, PatientDeviceCapability,
    PatientPauseReceipt, RuntimeCommand, RuntimeCommandAck, SessionAutopilotState,
    SessionRuntimeState,
)
from test_autopilot_adjudication_outage import _unavailable
from test_autopilot_api import (
    SESSION_ID, PATIENT_ID, TWO_ONLY_BANK, _ack_body, _adjudicate,
    _bind_api_bank, _device_next, _enable_p0a, _patient_pause, _resume, _start,
    api_clients as api_clients,
)

# fixture 里当面配对的那台平板;生产事故是同一台设备 /device/attach 自动跟场。
FIXTURE_DEVICE_ID = "p0a-http-device-000001"
OTHER_DEVICE_ID = "p0a-http-replacement-000009"
ROTATION_PAYLOAD = autopilot_ledger.encode_control_event_payload(
    "pause", {"reason_code": "autopilot_device_rotated", "source": "device_rotation"})


def _status(clients) -> dict:
    response = clients.account.get(f"/sessions/{SESSION_ID}/autopilot/status")
    assert response.status_code == 200, response.text
    return response.json()


def _takeover(clients, *, key: str, expected_revision: int):
    return clients.account.post(
        f"/sessions/{SESSION_ID}/autopilot/takeover",
        json={"idempotency_key": key, "expected_revision": expected_revision})


def _code(response) -> str:
    body = response.json()
    return body["detail"]["code"] if isinstance(body.get("detail"), dict) else body["code"]


def _events(clients) -> list[AutopilotControlEvent]:
    with Session(clients.engine) as session:
        return list(session.exec(
            select(AutopilotControlEvent).order_by(AutopilotControlEvent.event_seq)))


def _event_types(clients) -> list[str]:
    return [event.event_type for event in _events(clients)]


def _assert_rotation_fact(clients, *, from_status: str = "paused") -> AutopilotControlEvent:
    """最新事实是一条换设备暂停,命令与代际照抄它前面那条暂停。"""
    *_, paused, rotated = _events(clients)
    assert (rotated.event_type, rotated.actor_type, rotated.actor_id,
            rotated.reason_code) == ("pause", "system", None, "autopilot_device_rotated")
    assert (rotated.from_mode, rotated.to_mode, rotated.from_status,
            rotated.to_status) == ("autonomous", "autonomous", from_status, "paused")
    assert rotated.payload_json == ROTATION_PAYLOAD
    assert rotated.event_seq == paused.event_seq + 1
    assert rotated.command_id == paused.command_id
    assert (rotated.control_generation, rotated.runner_generation) == (
        paused.control_generation, paused.runner_generation)
    assert rotated.idempotency_key.startswith("device-rotation-pause-")
    return rotated


def _attach(clients, device_id: str = FIXTURE_DEVICE_ID) -> dict[str, str]:
    binding = patient_pairing.issue_binding_token(PATIENT_ID, device_id)
    attached = clients.anonymous.post("/device/attach", json={
        "deviceId": device_id, "binding": binding})
    assert attached.status_code == 200, attached.text
    return {"X-Device-Capability": attached.json()["capability"]}


def _pin_pair(clients, device_id: str = OTHER_DEVICE_ID) -> dict[str, str]:
    paired = clients.anonymous.post(
        "/device/pair", headers={"X-Console-Pin": "24681024"},
        json={"deviceId": device_id})
    assert paired.status_code == 200, paired.text
    return {"X-Device-Capability": paired.json()["capability"]}


def _reattach_same_device(clients) -> dict[str, str]:
    """整页刷新后自动跟场:同一 deviceId 拿绑定令牌换新凭据,旧凭据被吊销。"""
    old_hash = device_capability.token_hash(clients.device_headers["X-Device-Capability"])
    with Session(clients.engine) as session:
        old = session.get(PatientDeviceCapability, old_hash)
        assert old is not None and old.revoked_at is None
        assert old.device_id_hash == device_capability.device_id_hash(FIXTURE_DEVICE_ID)
    headers = _attach(clients)
    with Session(clients.engine) as session:
        old = session.get(PatientDeviceCapability, old_hash)
        new = session.get(PatientDeviceCapability, device_capability.token_hash(
            headers["X-Device-Capability"]))
        assert old is not None and old.revoked_at is not None
        assert new is not None and new.revoked_at is None
        assert new.device_id_hash == old.device_id_hash
    return headers


def _start_and_researcher_pause(clients, monkeypatch) -> dict:
    _enable_p0a(monkeypatch)
    assert _start(clients).status_code == 200
    question = _device_next(clients)
    assert question is not None and question["kind"] == "tts"
    paused = clients.account.post(f"/sessions/{SESSION_ID}/pause")
    assert paused.status_code == 200, paused.text
    status = _status(clients)
    assert (status["status"], status["takeover_ready"]) == ("paused", False)
    return question


def test_researcher_pause_then_reattach_records_rotation_and_unlocks_resume(
        api_clients, monkeypatch):
    question = _start_and_researcher_pause(api_clients, monkeypatch)
    before = _status(api_clients)

    new_headers = _reattach_same_device(api_clients)
    status = _status(api_clients)
    assert (status["mode"], status["status"], status["takeover_ready"]) == (
        "autonomous", "paused", True)
    # 暂停原因码保留(研究者暂停本来就不写码),换设备只记进控制账本:
    # 带专门码的暂停在控制台的提示和闸不被冲掉。
    assert status["last_error_code"] == before["last_error_code"]
    assert status["state_revision"] == before["state_revision"] + 1
    assert _event_types(api_clients) == ["start", "pause", "pause"]
    _assert_rotation_fact(api_clients)
    revoked = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=api_clients.device_headers)
    assert revoked.status_code == 401
    assert _code(revoked) == "device_capability_revoked"

    resumed = _resume(api_clients, key="resume-after-reattach-0001",
                      expected_revision=status["state_revision"])
    assert resumed.status_code == 200, resumed.text
    assert (resumed.json()["mode"], resumed.json()["status"]) == ("autonomous", "waiting_tts")
    reissued = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert reissued.status_code == 200, reissued.text
    command = reissued.json()
    assert command["command_key"] != question["command_key"]
    assert command["item_ref"] == question["item_ref"]
    assert command["control_generation"] == question["control_generation"] + 1
    with Session(api_clients.engine) as session:
        latest = session.exec(select(RuntimeCommand).order_by(
            RuntimeCommand.command_seq.desc())).first()
        assert latest.issued_capability_token_hash == device_capability.token_hash(
            new_headers["X-Device-Capability"])
    assert _event_types(api_clients) == ["start", "pause", "pause", "resume"]


def test_researcher_pause_then_reattach_unlocks_takeover_to_manual(
        api_clients, monkeypatch):
    _start_and_researcher_pause(api_clients, monkeypatch)
    refused = _takeover(api_clients, key="takeover-before-reattach-0001",
                        expected_revision=_status(api_clients)["state_revision"])
    assert refused.status_code == 409, refused.text
    assert _code(refused) == "autopilot_takeover_drain_required"

    _reattach_same_device(api_clients)
    taken = _takeover(api_clients, key="takeover-after-reattach-0001",
                      expected_revision=_status(api_clients)["state_revision"])
    assert taken.status_code == 200, taken.text
    assert (taken.json()["mode"], taken.json()["status"], taken.json()["takeover_ready"]) == (
        "manual", "paused", False)
    assert _event_types(api_clients) == ["start", "pause", "pause", "takeover"]


def test_researcher_pause_then_reattach_unlocks_bedside_adjudication(
        api_clients, monkeypatch):
    _bind_api_bank(api_clients, monkeypatch, TWO_ONLY_BANK)
    _start_and_researcher_pause(api_clients, monkeypatch)
    refused = _adjudicate(api_clients, key="adjudicate-before-reattach-0001",
                          expected_revision=_status(api_clients)["state_revision"],
                          kind="skip_item", reason_code="participant_declined")
    assert refused.status_code == 409, refused.text
    assert _code(refused) == "autopilot_takeover_drain_required"

    new_headers = _reattach_same_device(api_clients)
    skipped = _adjudicate(api_clients, key="adjudicate-after-reattach-0001",
                          expected_revision=_status(api_clients)["state_revision"],
                          kind="skip_item", reason_code="participant_declined")
    assert skipped.status_code == 200, skipped.text
    assert skipped.json()["status"] == "waiting_tts"
    assert skipped.json()["position_item_id"] == TWO_ONLY_BANK.single_element[1]["item_id"]
    question = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert question.status_code == 200, question.text
    assert question.json()["payload"]["speech_text"] == (
        TWO_ONLY_BANK.single_element[1]["initial_prompt"])


def test_researcher_pause_without_reattach_still_requires_the_issued_device_drain(
        api_clients, monkeypatch):
    question = _start_and_researcher_pause(api_clients, monkeypatch)
    revision = _status(api_clients)["state_revision"]
    for response in (
            _resume(api_clients, key="resume-undrained-0001", expected_revision=revision),
            _takeover(api_clients, key="takeover-undrained-0001", expected_revision=revision),
            _adjudicate(api_clients, key="adjudicate-undrained-0001",
                        expected_revision=revision, kind="skip_item",
                        reason_code="participant_declined")):
        assert response.status_code == 409, response.text
        assert _code(response) == "autopilot_takeover_drain_required"
    assert _event_types(api_clients) == ["start", "pause"]

    drained = api_clients.device.post(
        f"/sessions/{SESSION_ID}/autopilot/commands/{question['command_key']}/drain-ack",
        headers=api_clients.device_headers)
    assert drained.status_code == 200, drained.text
    assert drained.json() == {"replayed": False, "state_revision": revision + 1}
    assert _status(api_clients)["takeover_ready"] is True


@pytest.mark.parametrize("decay", ["recovery_only", "expired"])
def test_unrevoked_decayed_issued_capability_is_not_a_media_terminal_proof(
        api_clients, monkeypatch, decay):
    """仅可恢复的凭据还能补传预分配录音,过期凭据要等重连吊销:都不算收麦证明。"""
    _start_and_researcher_pause(api_clients, monkeypatch)
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with Session(api_clients.engine) as session:
        capability = session.get(PatientDeviceCapability, device_capability.token_hash(
            api_clients.device_headers["X-Device-Capability"]))
        if decay == "recovery_only":
            capability.recovery_only_at = now
            capability.active_session_key = None
        else:
            capability.expires_at = now - timedelta(minutes=1)
        session.add(capability)
        session.commit()
    status = _status(api_clients)
    assert status["takeover_ready"] is False
    refused = _resume(api_clients, key=f"resume-{decay.replace('_', '-')}-0001",
                      expected_revision=status["state_revision"])
    assert refused.status_code == 409, refused.text
    assert _code(refused) == "autopilot_takeover_drain_required"
    assert _event_types(api_clients) == ["start", "pause"]


def test_patient_pause_then_reattach_before_drain_unlocks_resume(
        api_clients, monkeypatch):
    """同一天 07:32:50 起老人按了 9 次「暂停练习」;任一次后若页面先重连再收麦,同一条死路。"""
    _enable_p0a(monkeypatch)
    assert _start(api_clients).status_code == 200
    question = _device_next(api_clients)
    assert question is not None
    paused = _patient_pause(api_clients)
    assert paused.status_code == 200, paused.text
    status = _status(api_clients)
    assert (status["status"], status["last_error_code"], status["takeover_ready"]) == (
        "paused", "patient_requested_pause", False)

    new_headers = _reattach_same_device(api_clients)
    rotated = _status(api_clients)
    assert (rotated["takeover_ready"], rotated["last_error_code"]) == (
        True, "patient_requested_pause")
    assert rotated["state_revision"] == status["state_revision"] + 1
    _assert_rotation_fact(api_clients)
    resumed = _resume(api_clients, key="resume-patient-pause-reattach-0001",
                      expected_revision=rotated["state_revision"])
    assert resumed.status_code == 200, resumed.text
    reissued = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert reissued.status_code == 200, reissued.text
    assert reissued.json()["command_key"] != question["command_key"]


@pytest.mark.parametrize("pause", ["researcher", "patient"])
def test_reattach_proof_survives_a_bedside_decision_saved_during_provider_outage(
        api_clients, monkeypatch, pause):
    """供应商不可用时裁定只记录不续跑:last_error_code 改成 autopilot_adjudication_saved,
    不加控制事件。换设备暂停是控制账本里的事实,不看 last_error_code,之后仍能继续。"""
    _enable_p0a(monkeypatch)
    _bind_api_bank(api_clients, monkeypatch, TWO_ONLY_BANK)
    assert _start(api_clients).status_code == 200
    assert _device_next(api_clients) is not None
    paused = (api_clients.account.post(f"/sessions/{SESSION_ID}/pause")
              if pause == "researcher" else _patient_pause(api_clients))
    assert paused.status_code == 200, paused.text
    new_headers = _reattach_same_device(api_clients)

    real_readiness = provider_readiness.require_resume_ready
    monkeypatch.setattr(provider_readiness, "require_resume_ready", _unavailable)
    saved = _adjudicate(api_clients, key="adjudicate-outage-reattach-0001",
                        expected_revision=_status(api_clients)["state_revision"],
                        kind="skip_item", reason_code="participant_declined")
    assert saved.status_code == 200, saved.text
    assert (saved.json()["status"], saved.json()["last_error_code"]) == (
        "paused", "autopilot_adjudication_saved")
    assert _event_types(api_clients) == ["start", "pause", "pause"]
    monkeypatch.setattr(provider_readiness, "require_resume_ready", real_readiness)

    status = _status(api_clients)
    assert status["takeover_ready"] is True
    resumed = _resume(api_clients, key="resume-after-outage-reattach-0001",
                      expected_revision=status["state_revision"])
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["position_item_id"] == TWO_ONLY_BANK.single_element[1]["item_id"]
    question = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert question.status_code == 200, question.text


def test_revoked_old_capability_does_not_cover_a_pause_of_a_command_issued_to_the_live_one(
        api_clients, monkeypatch):
    _start_and_researcher_pause(api_clients, monkeypatch)
    new_headers = _reattach_same_device(api_clients)
    resumed = _resume(api_clients, key="resume-onto-new-capability-0001",
                      expected_revision=_status(api_clients)["state_revision"])
    assert resumed.status_code == 200, resumed.text
    current = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert current.status_code == 200, current.text
    assert api_clients.account.post(f"/sessions/{SESSION_ID}/pause").status_code == 200

    status = _status(api_clients)
    assert (status["status"], status["takeover_ready"]) == ("paused", False)
    refused = _resume(api_clients, key="resume-second-pause-undrained-0001",
                      expected_revision=status["state_revision"])
    assert refused.status_code == 409, refused.text
    assert _code(refused) == "autopilot_takeover_drain_required"

    # 新命令的发行设备照常收麦,仍是唯一的解锁路径。
    target = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/drain-target", headers=new_headers)
    assert target.status_code == 200, target.text
    assert target.json()["command_key"] == current.json()["command_key"]
    drained = api_clients.device.post(
        f"/sessions/{SESSION_ID}/autopilot/commands/{target.json()['command_key']}/drain-ack",
        headers=new_headers)
    assert drained.status_code == 200, drained.text
    assert _status(api_clients)["takeover_ready"] is True


@pytest.mark.parametrize("proof", ["drained", "device_failure"])
def test_reattach_after_the_proof_already_holds_appends_nothing(
        api_clients, monkeypatch, proof):
    """收麦或设备失败已经证明媒体终止:重配对照旧只换凭据,不补换设备暂停、不动 revision。"""
    _enable_p0a(monkeypatch)
    assert _start(api_clients).status_code == 200
    question = _device_next(api_clients)
    assert question is not None
    if proof == "drained":
        assert api_clients.account.post(f"/sessions/{SESSION_ID}/pause").status_code == 200
        response = api_clients.device.post(
            f"/sessions/{SESSION_ID}/autopilot/commands/{question['command_key']}/drain-ack",
            headers=api_clients.device_headers)
    else:
        response = api_clients.device.post(
            f"/sessions/{SESSION_ID}/autopilot/commands/{question['command_key']}/acks",
            headers=api_clients.device_headers,
            json=_ack_body(question, ack_type="tts_failed",
                           ack_key="tts-failed-before-reattach-0001",
                           device_event_seq=1, error_code="audio_playback_failed"))
    assert response.status_code == 200, response.text
    before = _status(api_clients)
    assert (before["status"], before["takeover_ready"]) == ("paused", True)
    events = _event_types(api_clients)
    assert events[-1] == ("drain_complete" if proof == "drained" else "failure")

    _reattach_same_device(api_clients)
    assert _status(api_clients) == before
    assert _event_types(api_clients) == events


def test_second_reattach_after_the_rotation_fact_appends_nothing(
        api_clients, monkeypatch):
    _start_and_researcher_pause(api_clients, monkeypatch)
    _reattach_same_device(api_clients)
    rotated = _status(api_clients)
    events = _events(api_clients)

    _attach(api_clients)
    assert _status(api_clients) == rotated
    assert [event.idempotency_key for event in _events(api_clients)] == [
        event.idempotency_key for event in events]


def test_pin_pair_of_a_different_device_during_an_undrained_pause_counts_as_rotation(
        api_clients, monkeypatch):
    """范围是本场任何设备的重配对,与 09-17 运行中换设备一致,不限于同一台平板刷新。

    旧设备的麦克风和播放在物理上是否已停没有证明;成立的是旧凭据一吊销,它在服务端
    写不进任何事实(下面 401 与 test_revoked_bearer_lands_nothing_before_or_after_takeover)。
    """
    question = _start_and_researcher_pause(api_clients, monkeypatch)
    before = _status(api_clients)

    other_headers = _pin_pair(api_clients)
    status = _status(api_clients)
    assert (status["takeover_ready"], status["last_error_code"]) == (
        True, before["last_error_code"])
    assert status["state_revision"] == before["state_revision"] + 1
    _assert_rotation_fact(api_clients)
    for response in (
            api_clients.device.get(f"/sessions/{SESSION_ID}/autopilot/drain-target",
                                   headers=api_clients.device_headers),
            api_clients.device.post(
                f"/sessions/{SESSION_ID}/autopilot/commands/"
                f"{question['command_key']}/drain-ack",
                headers=api_clients.device_headers)):
        assert response.status_code == 401, response.text
        assert _code(response) == "device_capability_revoked"

    taken = _takeover(api_clients, key="takeover-after-other-device-0001",
                      expected_revision=status["state_revision"])
    assert taken.status_code == 200, taken.text
    assert taken.json()["mode"] == "manual"
    live = api_clients.anonymous.get("/live/state", headers=other_headers)
    assert live.status_code == 200, live.text


@pytest.mark.parametrize("pause", ["running", "researcher", "patient"])
def test_takeover_after_a_rotation_fact_is_a_valid_quality_takeover(
        api_clients, monkeypatch, pause):
    """AI 质量统计按控制账本复核接管前驱(ai_quality_service._takeover_predecessor_valid)。
    09-17 运行中换设备(waiting_tts→paused)和暂停中重配对(paused→paused)之后的接管,
    都必须记成有效接管,不能记成结构性无效证据。"""
    _enable_p0a(monkeypatch)
    assert _start(api_clients).status_code == 200
    assert _device_next(api_clients) is not None
    if pause == "running":
        _pin_pair(api_clients)
        _assert_rotation_fact(api_clients, from_status="waiting_tts")
    else:
        paused = (api_clients.account.post(f"/sessions/{SESSION_ID}/pause")
                  if pause == "researcher" else _patient_pause(api_clients))
        assert paused.status_code == 200, paused.text
        _reattach_same_device(api_clients)
        _assert_rotation_fact(api_clients)
    taken = _takeover(api_clients, key=f"takeover-quality-{pause}-0001",
                      expected_revision=_status(api_clients)["state_revision"])
    assert taken.status_code == 200, taken.text

    with Session(api_clients.engine) as session:
        grouped = {
            "control_events": list(session.exec(select(AutopilotControlEvent))),
            "interactions": list(session.exec(select(InteractionEvent))),
        }
    assert ai_quality_service._valid_takeover_count(grouped) == (1, 0)


def _assert_every_change_advances_revision(snapshots: list[dict]) -> None:
    for before, after in zip(snapshots, snapshots[1:]):
        assert after["state_revision"] >= before["state_revision"], (before, after)
        changed = sorted(key for key in after
                         if key != "state_revision" and after[key] != before[key])
        if changed:
            assert after["state_revision"] > before["state_revision"], (
                changed, before, after)


@pytest.mark.parametrize("rotation", ["same_device_attach", "other_device_pin_pair"])
@pytest.mark.parametrize("pause", ["researcher", "patient"])
def test_every_status_change_in_the_reattach_flow_advances_state_revision(
        api_clients, monkeypatch, pause, rotation):
    """控制台把「同版本、内容不同」当成服务器自相矛盾,转 uncertain「服务器状态待核实」
    (web/src/autopilot/startControl.ts autopilotConsoleReducer,startControl.test.ts 钉住)。
    48dae12 让 takeover_ready 在 revision 不变时翻真,正撞上这道闸。"""
    _enable_p0a(monkeypatch)
    assert _start(api_clients).status_code == 200
    snapshots = [_status(api_clients)]
    question = _device_next(api_clients)
    assert question is not None
    snapshots.append(_status(api_clients))
    paused = (api_clients.account.post(f"/sessions/{SESSION_ID}/pause")
              if pause == "researcher" else _patient_pause(api_clients))
    assert paused.status_code == 200, paused.text
    snapshots.append(_status(api_clients))

    def rotate() -> dict[str, str]:
        return _attach(api_clients) if rotation == "same_device_attach" else _pin_pair(api_clients)

    new_headers = rotate()
    snapshots.append(_status(api_clients))
    for response in (
            api_clients.device.get(f"/sessions/{SESSION_ID}/autopilot/drain-target",
                                   headers=new_headers),
            api_clients.device.post(
                f"/sessions/{SESSION_ID}/autopilot/commands/"
                f"{question['command_key']}/drain-ack", headers=new_headers)):
        assert response.status_code == 409, response.text
        assert _code(response) == "autopilot_drain_device_mismatch"
    snapshots.append(_status(api_clients))
    new_headers = rotate()
    snapshots.append(_status(api_clients))
    resumed = _resume(api_clients, key="resume-contract-0001",
                      expected_revision=snapshots[-1]["state_revision"])
    assert resumed.status_code == 200, resumed.text
    snapshots.append(_status(api_clients))

    _assert_every_change_advances_revision(snapshots)
    assert [(s["status"], s["takeover_ready"]) for s in snapshots[2:4]] == [
        ("paused", False), ("paused", True)]
    assert snapshots[3]["last_error_code"] == snapshots[2]["last_error_code"] == (
        None if pause == "researcher" else "patient_requested_pause")
    reissued = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert reissued.status_code == 200, reissued.text


def test_rotation_fence_records_only_an_undrained_pause_of_a_revoked_issuer(
        api_clients, monkeypatch):
    """直接调围栏:没吊销(床旁槽让位那条调用)、吊销的不是发行凭据、暂停不属于当前代际,
    一律不写;只有本次吊销了暂停命令的发行凭据才追加 paused→paused。返回值仍只表示
    「把运行中的场次停下了」,调用方据此决定要不要再暂停 runtime。"""
    _start_and_researcher_pause(api_clients, monkeypatch)
    issued = device_capability.token_hash(api_clients.device_headers["X-Device-Capability"])

    def fence(session, revoked: frozenset[str]) -> tuple[bool, int, int]:
        fenced = autopilot_service.fence_autonomous_scope_for_device_rotation(
            session, session_id=SESSION_ID, revoked_token_hashes=revoked)
        state = session.get(SessionAutopilotState, SESSION_ID)
        events = len(list(session.exec(select(AutopilotControlEvent))))
        return fenced, state.revision, events

    with Session(api_clients.engine) as session:
        state = session.get(SessionAutopilotState, SESSION_ID)
        revision = state.revision
        assert fence(session, frozenset()) == (False, revision, 2)
        assert fence(session, frozenset({"0" * 64})) == (False, revision, 2)
        state.control_generation += 1
        state.runner_generation += 1
        session.add(state)
        session.flush()
        assert fence(session, frozenset({issued})) == (False, revision, 2)
        session.rollback()

    with Session(api_clients.engine) as session:
        # 与 _issue_live_session_capability 同序:先吊销旧凭据、签发新凭据,再围栏。
        device_capability.create_capability(
            session, session_id=SESSION_ID, device_id=FIXTURE_DEVICE_ID)
        assert fence(session, frozenset({issued})) == (False, revision + 1, 3)
        session.commit()
    _assert_rotation_fact(api_clients)
    assert _status(api_clients)["takeover_ready"] is True


def _transient(model, row, **changes):
    return model(**{**row.model_dump(), **changes})


def test_rotation_proof_demands_the_exact_current_generation_command_and_revoked_issuer(
        api_clients, monkeypatch):
    _start_and_researcher_pause(api_clients, monkeypatch)
    new_headers = _reattach_same_device(api_clients)
    new_hash = device_capability.token_hash(new_headers["X-Device-Capability"])
    proof = autopilot_service._rotation_proves_media_terminal
    with Session(api_clients.engine) as session:
        state = session.get(SessionAutopilotState, SESSION_ID)
        rotated = session.exec(select(AutopilotControlEvent).order_by(
            AutopilotControlEvent.event_seq.desc())).first()
        command = session.get(RuntimeCommand, rotated.command_id)
        new = session.get(PatientDeviceCapability, new_hash)
        assert proof(session, event=rotated, command=command, state=state) is True

        newer_generation = _transient(
            SessionAutopilotState, state,
            control_generation=state.control_generation + 1,
            runner_generation=state.runner_generation + 1)
        assert proof(session, event=rotated, command=command, state=newer_generation) is False
        other_command = _transient(RuntimeCommand, command, id=command.id + 1000)
        assert proof(session, event=rotated, command=other_command, state=state) is False
        live_issuer = _transient(
            RuntimeCommand, command, issued_capability_token_hash=new.token_hash,
            issued_device_id_hash=new.device_id_hash)
        assert proof(session, event=rotated, command=live_issuer, state=state) is False
        foreign_source = _transient(
            AutopilotControlEvent, rotated,
            payload_json=autopilot_ledger.encode_control_event_payload(
                "pause", {"reason_code": "autopilot_device_rotated",
                          "source": "account_pause_endpoint"}))
        assert proof(session, event=foreign_source, command=command, state=state) is False
        not_a_pause = _transient(AutopilotControlEvent, rotated, event_type="resume")
        assert proof(session, event=not_a_pause, command=command, state=state) is False

        # 公开投影同样不绕过代际围栏。
        state.control_generation += 1
        state.runner_generation += 1
        session.add(state)
        session.commit()
        assert autopilot_service.get_autopilot_status(
            session, session_id=SESSION_ID).takeover_ready is False


def test_new_capability_drain_endpoints_after_reattach_keep_the_device_mismatch_contract(
        api_clients, monkeypatch):
    """新页面问 drain-target / drain-ack 仍得 409 autopilot_drain_device_mismatch,不写任何事实。

    收麦端点只认命令的发行设备(test_takeover_requires_exact_drain_and_drain_requires_
    issued_current_device 钉住的契约),本次不放宽:出口在控制台的继续/接管/裁定。
    老人端对这个 409 落「请找工作人员」告警档、研究者继续后不重探 /next,是客户端问题。
    """
    question = _start_and_researcher_pause(api_clients, monkeypatch)
    new_headers = _reattach_same_device(api_clients)
    rotated = _status(api_clients)
    events = _event_types(api_clients)
    drain_ack = (f"/sessions/{SESSION_ID}/autopilot/commands/"
                 f"{question['command_key']}/drain-ack")

    target = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/drain-target", headers=new_headers)
    assert target.status_code == 409, target.text
    assert _code(target) == "autopilot_drain_device_mismatch"
    ack = api_clients.device.post(drain_ack, headers=new_headers)
    assert ack.status_code == 409, ack.text
    assert _code(ack) == "autopilot_drain_device_mismatch"
    for response in (
            api_clients.device.get(f"/sessions/{SESSION_ID}/autopilot/drain-target",
                                   headers=api_clients.device_headers),
            api_clients.device.post(drain_ack, headers=api_clients.device_headers)):
        assert response.status_code == 401, response.text
        assert _code(response) == "device_capability_revoked"

    assert _status(api_clients) == rotated
    assert rotated["takeover_ready"] is True
    assert _event_types(api_clients) == events == ["start", "pause", "pause"]


def _ack_path(command: dict) -> str:
    return f"/sessions/{SESSION_ID}/autopilot/commands/{command['command_key']}/acks"


def _ack_ledger(clients, capability_token_hash: str) -> tuple:
    with Session(clients.engine) as session:
        state = session.get(SessionAutopilotState, SESSION_ID)
        return (
            (state.revision, state.status, state.current_command_id),
            [(row.id, row.state, row.revision) for row in session.exec(
                select(RuntimeCommand).order_by(RuntimeCommand.command_seq))],
            session.get(PatientDeviceCapability,
                        capability_token_hash).last_autopilot_event_seq,
            [(row.device_id_hash, row.device_event_seq, row.ack_type)
             for row in session.exec(
                 select(RuntimeCommandAck).order_by(RuntimeCommandAck.id))],
        )


@pytest.mark.parametrize("rotation", ["same_device_attach", "other_device_pin_pair"])
@pytest.mark.parametrize("pause", ["researcher", "patient"])
def test_first_ack_after_reattach_and_resume_must_continue_the_device_sequence(
        api_clients, monkeypatch, pause, rotation):
    """重连后「继续」,服务器这边能一路走到录音命令,前提是新页面的事件序号接着这台设备数。

    device_event_seq 按 (session_id, device_id_hash) 唯一(autopilot_contract.py 的契约、
    约束 uq_runtime_command_ack_device_seq),重放判定在一切代际检查之前;新凭据的高水位
    却从 0 起。同一台平板重连 device_id_hash 不变,新页面若从 1 重数(77b51f2 的老人端
    按凭据存 checkpoint),第一条回执就撞上旧页面用过的号:409 autopilot_ack_conflict,
    什么都不写,原样重放永远 409。另一台设备 PIN 配对,序号从 1 起。

    服务端只负责放行。重连后「继续」要走通,老人端还得做到两件事:换凭据后序号接着本场
    本机的最大号往后数(web/src/patient/autopilotAckDelivery.ts);新页面问收麦得 409
    autopilot_drain_device_mismatch(上一条测试)之后,研究者「继续」时仍要重探 /next
    (web/src/patient/autopilotHookRuntimeGate.ts;77b51f2 把这个 409 落成告警档,告警档
    不重探)。缺了这两处,重连后只有「转为人工操作」走得通。
    """
    _enable_p0a(monkeypatch)
    assert _start(api_clients).status_code == 200
    question = _device_next(api_clients)
    assert question is not None and question["kind"] == "tts"
    old_started = api_clients.device.post(
        _ack_path(question), headers=api_clients.device_headers,
        json=_ack_body(question, ack_type="tts_started",
                       ack_key="old-page-tts-started-0001", device_event_seq=1))
    assert old_started.status_code == 200, old_started.text
    paused = (api_clients.account.post(f"/sessions/{SESSION_ID}/pause")
              if pause == "researcher" else _patient_pause(api_clients))
    assert paused.status_code == 200, paused.text
    new_headers = (_reattach_same_device(api_clients) if rotation == "same_device_attach"
                   else _pin_pair(api_clients))
    new_hash = device_capability.token_hash(new_headers["X-Device-Capability"])
    resumed = _resume(api_clients, key=f"resume-first-ack-{pause}-0001",
                      expected_revision=_status(api_clients)["state_revision"])
    assert resumed.status_code == 200, resumed.text
    reissued = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert reissued.status_code == 200, reissued.text
    command = reissued.json()
    assert command["kind"] == "tts" and command["command_key"] != question["command_key"]

    restarted = _ack_body(command, ack_type="tts_started",
                          ack_key="new-page-tts-started-0001", device_event_seq=1)
    before = _ack_ledger(api_clients, new_hash)
    first = api_clients.device.post(_ack_path(command), headers=new_headers, json=restarted)
    next_seq = 2
    if rotation == "same_device_attach":
        replayed = api_clients.device.post(
            _ack_path(command), headers=new_headers, json=restarted)
        for response in (first, replayed):
            assert response.status_code == 409, response.text
            assert _code(response) == "autopilot_ack_conflict"
        assert _ack_ledger(api_clients, new_hash) == before
        first = api_clients.device.post(
            _ack_path(command), headers=new_headers, json={**restarted, "device_event_seq": 2})
        next_seq = 3
    assert first.status_code == 200, first.text
    started = first.json()
    assert (started["replayed"], started["command_state"]) == (False, "started")

    ended = api_clients.device.post(
        _ack_path(command), headers=new_headers,
        json=_ack_body(started["command"], ack_type="tts_ended",
                       ack_key="new-page-tts-ended-0001", device_event_seq=next_seq,
                       media_ended=True, media_duration_ms=900))
    assert ended.status_code == 200, ended.text
    record = ended.json()["command"]
    assert (ended.json()["status"], record["kind"]) == ("waiting_recording", "record")
    with Session(api_clients.engine) as session:
        issued = session.exec(select(RuntimeCommand).where(
            RuntimeCommand.idempotency_key == record["command_key"])).one()
        assert issued.issued_capability_token_hash == new_hash
        assert session.get(PatientDeviceCapability, new_hash).last_autopilot_event_seq == next_seq


def _to_hot_mic_record(clients) -> dict:
    tts = _device_next(clients)
    assert tts is not None and tts["kind"] == "tts"
    ended = clients.device.post(
        f"/sessions/{SESSION_ID}/autopilot/commands/{tts['command_key']}/acks",
        headers=clients.device_headers,
        json=_ack_body(tts, ack_type="tts_ended", ack_key="hot-mic-tts-ended-0001",
                       device_event_seq=1, media_ended=True, media_duration_ms=700))
    assert ended.status_code == 200, ended.text
    record = ended.json()["command"]
    assert record["kind"] == "record"
    authorized = clients.device.post(
        f"/sessions/{SESSION_ID}/autopilot/commands/{record['command_key']}"
        "/recording-authorization", headers=clients.device_headers)
    assert authorized.status_code == 200, authorized.text
    started = clients.device.post(
        f"/sessions/{SESSION_ID}/autopilot/commands/{record['command_key']}/acks",
        headers=clients.device_headers,
        json=_ack_body(record, ack_type="record_started", ack_key="hot-mic-rec-start-0001",
                       device_event_seq=2, mime_type="audio/webm"))
    assert started.status_code == 200, started.text
    return record


def _ledger(engine, raw_audio_id: str) -> tuple:
    with Session(engine) as s:
        audio = s.get(AudioAssetRow, raw_audio_id)
        state = s.get(SessionAutopilotState, SESSION_ID)
        runtime = s.get(SessionRuntimeState, SESSION_ID)
        live = s.get(LiveState, 1)
        return (
            None if audio is None else (audio.checksum, audio.byte_count,
                                        audio.uploaded_at, str(audio.status)),
            (state.revision, state.mode, state.status, state.current_command_id,
             state.last_error_code),
            (runtime.revision, runtime.status),
            (live.seq, live.cursor_json, live.patient_rec_json, live.audio_json,
             live.patient_last_seen_at),
            [(row.event_seq, row.event_type) for row in s.exec(select(AutopilotControlEvent))],
            [(row.token_hash, row.revoked_at) for row in s.exec(select(PatientDeviceCapability))],
            *(len(list(s.exec(select(model)))) for model in (
                AudioCaptureReceipt, RuntimeCommandAck, RuntimeCommand, InteractionEvent,
                PatientPauseReceipt, AttemptCaptureProcessing, AttemptEvent)),
        )


def _revoked_sweep(clients, record: dict) -> dict:
    headers = clients.device_headers
    client = clients.device
    sid = SESSION_ID
    key = record["command_key"]
    raw = record["payload"]["raw_audio_id"]
    turn = record["payload"]["turn_ref"]
    blob = b"\x1a\x45\xdf\xa3revoked-sweep"
    acks = f"/sessions/{sid}/autopilot/commands/{key}/acks"
    return {
        "POST /audio": client.post("/audio", headers=headers, json={
            "raw_audio_id": raw, "session_id": sid, "turn_key": turn,
            "is_simulation": True, "contains_direct_identifier": False}),
        "PUT blob": client.put(f"/audio/{raw}/blob",
                               headers={**headers, "content-type": "audio/webm"},
                               content=blob),
        "PUT live audioSaved": client.put("/live/state", headers=headers, json={
            "kind": "audioSaved", "payload": {
                "rawAudioId": raw, "durationSeconds": 1.0, "byteCount": len(blob),
                "checksum": "0" * 64, "turnKey": turn, "sessionId": sid,
                "containsDirectIdentifier": False}}),
        "PUT live patientRec": client.put("/live/state", headers=headers, json={
            "kind": "patientRec", "payload": {"active": False, "turnKey": turn,
                                              "sessionId": sid}}),
        "PUT live cursor": client.put("/live/state", headers=headers, json={
            "kind": "cursor", "payload": {"sessionId": sid, "screen": "present"}}),
        "ack record_stopped": client.post(acks, headers=headers, json=_ack_body(
            record, ack_type="record_stopped", ack_key="revoked-sweep-stop-0001",
            device_event_seq=50, stop_reason="silence", raw_audio_id=raw,
            receipt_server_seq=1, checksum="0" * 64, byte_count=10,
            duration_seconds=1.0)),
        "ack record_failed": client.post(acks, headers=headers, json=_ack_body(
            record, ack_type="record_failed", ack_key="revoked-sweep-fail-0001",
            device_event_seq=51, error_code="recording_upload_failed")),
        "drain-ack": client.post(
            f"/sessions/{sid}/autopilot/commands/{key}/drain-ack", headers=headers),
        "drain-target": client.get(f"/sessions/{sid}/autopilot/drain-target",
                                   headers=headers),
        "patient-pause": client.post(
            f"/sessions/{sid}/patient-pause", headers=headers,
            json={"idempotency_key": "patient_pause:" + "f" * 32}),
        "heartbeat": client.post("/live/patient-heartbeat", headers=headers,
                                 json={"session_id": sid, "screen": "record"}),
        "exact recording-authorization": client.post(
            f"/sessions/{sid}/autopilot/commands/{key}/recording-authorization",
            headers=headers),
        "generic recording-authorization": client.post(
            f"/sessions/{sid}/recording-authorization", headers=headers),
        "barge-in authorization": client.post(
            f"/sessions/{sid}/autopilot/commands/{key}/barge-in-authorization",
            headers=headers, json={"command_revision": 1, "control_generation": 1,
                                   "runner_generation": 1}),
        "command tts": client.post(
            f"/sessions/{sid}/autopilot/commands/{key}/tts", headers=headers),
        "generic tts": client.post("/tts/speak", headers=headers,
                                   json={"text": "x", "session_id": sid}),
        "rapport playback": client.put(
            f"/sessions/{sid}/rapport/playback", headers=headers, json={
                "sectionKey": "a", "questionIdx": 0, "beat": "ask", "wseq": 1,
                "outcome": "played"}),
        "GET next": client.get(f"/sessions/{sid}/autopilot/next", headers=headers),
        "GET voice-settings": client.get(
            f"/sessions/{sid}/autopilot/voice-settings", headers=headers),
        "GET live": client.get("/live/state", headers=headers),
    }


def test_revoked_bearer_lands_nothing_before_or_after_takeover(api_clients, monkeypatch):
    """录音中(record_started 已回执、麦克风开着)研究者暂停,同一台平板重连。

    被吊销的旧凭据在每个设备写口都是 401 device_capability_revoked,账本一行不动;
    转人工之后再扫一遍,结果相同。审查探针 test_review_revoked_write_paths.py 的回归钉。
    """
    _enable_p0a(monkeypatch)
    assert _start(api_clients).status_code == 200
    record = _to_hot_mic_record(api_clients)
    raw = record["payload"]["raw_audio_id"]
    assert api_clients.account.post(f"/sessions/{SESSION_ID}/pause").status_code == 200
    assert _status(api_clients)["takeover_ready"] is False
    _reattach_same_device(api_clients)
    status = _status(api_clients)
    assert status["takeover_ready"] is True
    _assert_rotation_fact(api_clients)

    for phase in ("before_takeover", "after_takeover"):
        before = _ledger(api_clients.engine, raw)
        results = _revoked_sweep(api_clients, record)
        assert {name: (response.status_code, _code(response))
                for name, response in results.items()} == {
            name: (401, "device_capability_revoked") for name in results}, phase
        assert _ledger(api_clients.engine, raw) == before, phase
        if phase == "before_takeover":
            taken = _takeover(api_clients, key="takeover-hot-mic-0001",
                              expected_revision=status["state_revision"])
            assert taken.status_code == 200, taken.text
            assert taken.json()["mode"] == "manual"
