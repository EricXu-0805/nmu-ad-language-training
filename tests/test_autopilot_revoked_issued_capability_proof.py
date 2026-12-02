"""暂停之后发行凭据被吊销:与换设备暂停同一份媒体终止证明。

2026-12-02 S2(第 2 周正式训练)07:45:05 研究者暂停,07:45:52 同一台平板整页刷新后
/device/attach 换发新凭据、吊销旧凭据。场次已是 paused,换设备围栏不再写暂停事件,
最新事实仍是研究者暂停;收麦只认命令的发行凭据,而它已吊销,新页面永远交不出证明,
takeover_ready 恒假,控制台既没有「继续 AI 自动带练」也没有「转为人工操作」,只能中止。
"""
from datetime import datetime, timedelta, timezone
import json

import pytest
from sqlmodel import Session, select

from app import autopilot_service, device_capability, patient_pairing, provider_readiness
from app.models import (
    AutopilotControlEvent, PatientDeviceCapability, RuntimeCommand,
    SessionAutopilotState,
)
from test_autopilot_adjudication_outage import _unavailable
from test_autopilot_api import (
    SESSION_ID, PATIENT_ID, TWO_ONLY_BANK, _adjudicate, _bind_api_bank,
    _device_next, _enable_p0a, _patient_pause, _resume, _start,
    api_clients as api_clients,
)

# fixture 里当面配对的那台平板;生产事故是同一台设备 /device/attach 自动跟场。
FIXTURE_DEVICE_ID = "p0a-http-device-000001"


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


def _event_types(clients) -> list[str]:
    with Session(clients.engine) as session:
        return [event.event_type for event in session.exec(
            select(AutopilotControlEvent).order_by(AutopilotControlEvent.event_seq))]


def _reattach_same_device(clients) -> dict[str, str]:
    """整页刷新后自动跟场:同一 deviceId 拿绑定令牌换新凭据,旧凭据被吊销。"""
    old_hash = device_capability.token_hash(clients.device_headers["X-Device-Capability"])
    with Session(clients.engine) as session:
        old = session.get(PatientDeviceCapability, old_hash)
        assert old is not None and old.revoked_at is None
        assert old.device_id_hash == device_capability.device_id_hash(FIXTURE_DEVICE_ID)
    binding = patient_pairing.issue_binding_token(PATIENT_ID, FIXTURE_DEVICE_ID)
    attached = clients.anonymous.post("/device/attach", json={
        "deviceId": FIXTURE_DEVICE_ID, "binding": binding})
    assert attached.status_code == 200, attached.text
    with Session(clients.engine) as session:
        old = session.get(PatientDeviceCapability, old_hash)
        new = session.get(PatientDeviceCapability, device_capability.token_hash(
            attached.json()["capability"]))
        assert old is not None and old.revoked_at is not None
        assert new is not None and new.revoked_at is None
        assert new.device_id_hash == old.device_id_hash
    return {"X-Device-Capability": attached.json()["capability"]}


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


def test_researcher_pause_then_reattach_unlocks_resume_on_the_new_capability(
        api_clients, monkeypatch):
    question = _start_and_researcher_pause(api_clients, monkeypatch)

    new_headers = _reattach_same_device(api_clients)
    status = _status(api_clients)
    assert (status["mode"], status["status"], status["takeover_ready"]) == (
        "autonomous", "paused", True)
    # 已暂停的场次换凭据不另写事件:解锁靠的是吊销事实,不是新造一条收麦记录。
    assert _event_types(api_clients) == ["start", "pause"]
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
    assert _event_types(api_clients) == ["start", "pause", "resume"]


def test_researcher_pause_then_reattach_unlocks_takeover_to_manual(
        api_clients, monkeypatch):
    _start_and_researcher_pause(api_clients, monkeypatch)
    revision = _status(api_clients)["state_revision"]
    refused = _takeover(api_clients, key="takeover-before-reattach-0001",
                        expected_revision=revision)
    assert refused.status_code == 409, refused.text
    assert _code(refused) == "autopilot_takeover_drain_required"

    _reattach_same_device(api_clients)
    taken = _takeover(api_clients, key="takeover-after-reattach-0001",
                      expected_revision=revision)
    assert taken.status_code == 200, taken.text
    assert (taken.json()["mode"], taken.json()["status"], taken.json()["takeover_ready"]) == (
        "manual", "paused", False)
    assert _event_types(api_clients) == ["start", "pause", "takeover"]


def test_researcher_pause_then_reattach_unlocks_bedside_adjudication(
        api_clients, monkeypatch):
    _bind_api_bank(api_clients, monkeypatch, TWO_ONLY_BANK)
    _start_and_researcher_pause(api_clients, monkeypatch)
    revision = _status(api_clients)["state_revision"]
    refused = _adjudicate(api_clients, key="adjudicate-before-reattach-0001",
                          expected_revision=revision, kind="skip_item",
                          reason_code="participant_declined")
    assert refused.status_code == 409, refused.text
    assert _code(refused) == "autopilot_takeover_drain_required"

    new_headers = _reattach_same_device(api_clients)
    skipped = _adjudicate(api_clients, key="adjudicate-after-reattach-0001",
                          expected_revision=revision, kind="skip_item",
                          reason_code="participant_declined")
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
    status = _status(api_clients)
    assert status["takeover_ready"] is True
    resumed = _resume(api_clients, key="resume-patient-pause-reattach-0001",
                      expected_revision=status["state_revision"])
    assert resumed.status_code == 200, resumed.text
    reissued = api_clients.device.get(
        f"/sessions/{SESSION_ID}/autopilot/next", headers=new_headers)
    assert reissued.status_code == 200, reissued.text
    assert reissued.json()["command_key"] != question["command_key"]


@pytest.mark.parametrize("pause", ["researcher", "patient"])
def test_reattach_proof_survives_a_bedside_decision_saved_during_provider_outage(
        api_clients, monkeypatch, pause):
    """供应商不可用时裁定只记录不续跑:last_error_code 改成 autopilot_adjudication_saved,
    不加控制事件。研究者之后点继续,吊销证明仍须成立,因为收麦这时同样已不可能。"""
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
    assert _event_types(api_clients) == ["start", "pause"]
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


def _transient(model, row, **changes):
    return model(**{**row.model_dump(), **changes})


def test_revoked_issuer_proof_demands_the_exact_current_generation_pause_and_command(
        api_clients, monkeypatch):
    _start_and_researcher_pause(api_clients, monkeypatch)
    new_headers = _reattach_same_device(api_clients)
    new_hash = device_capability.token_hash(new_headers["X-Device-Capability"])
    proof = autopilot_service._revoked_issuer_proves_media_terminal
    with Session(api_clients.engine) as session:
        state = session.get(SessionAutopilotState, SESSION_ID)
        pause = session.exec(select(AutopilotControlEvent).order_by(
            AutopilotControlEvent.event_seq.desc())).first()
        command = session.get(RuntimeCommand, pause.command_id)
        new = session.get(PatientDeviceCapability, new_hash)
        assert proof(session, event=pause, command=command, state=state) is True

        newer_generation = _transient(
            SessionAutopilotState, state,
            control_generation=state.control_generation + 1,
            runner_generation=state.runner_generation + 1)
        assert proof(session, event=pause, command=command, state=newer_generation) is False
        other_command = _transient(RuntimeCommand, command, id=command.id + 1000)
        assert proof(session, event=pause, command=other_command, state=state) is False
        live_issuer = _transient(
            RuntimeCommand, command, issued_capability_token_hash=new.token_hash,
            issued_device_id_hash=new.device_id_hash)
        assert proof(session, event=pause, command=live_issuer, state=state) is False
        foreign_device = _transient(RuntimeCommand, command, issued_device_id_hash="0" * 64)
        assert proof(session, event=pause, command=foreign_device, state=state) is False
        rewritten_payload = _transient(
            AutopilotControlEvent, pause,
            payload_json=json.dumps({"reason_code": "researcher_requested_pause",
                                     "source": "atomic_technical_pause"}))
        assert proof(session, event=rewritten_payload, command=command, state=state) is False
        not_a_pause = _transient(AutopilotControlEvent, pause, event_type="resume")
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
    """(e) 新页面问 drain-target / drain-ack 仍得 409 autopilot_drain_device_mismatch,不写任何事实。

    收麦端点只认命令的发行设备(test_takeover_requires_exact_drain_and_drain_requires_
    issued_current_device 钉住的契约),本次不放宽:出口在控制台的继续/接管/裁定。
    老人端对这个 409 落「请找工作人员」告警档、研究者继续后不重探 /next,是客户端问题。
    """
    question = _start_and_researcher_pause(api_clients, monkeypatch)
    new_headers = _reattach_same_device(api_clients)
    before_revision = _status(api_clients)["state_revision"]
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

    status = _status(api_clients)
    assert (status["state_revision"], status["takeover_ready"]) == (before_revision, True)
    assert _event_types(api_clients) == ["start", "pause"]
