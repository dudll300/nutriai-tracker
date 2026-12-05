"""Run with NUTRIAI_INTEGRATION=1 against disposable PostgreSQL and Redis.

Each module run creates a separate database, applies Alembic, and drops only that
owned database on exit. No existing application tables are cleared.
"""

import io
import json
import os
import uuid
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session
from app import ai
from app.config import Settings
from app.main import create_app
from app.models import AnalysisJob
from app.analysis_tasks import process_job

pytestmark = pytest.mark.integration


@pytest.fixture(scope="module")
def database_settings():
    if os.getenv("NUTRIAI_INTEGRATION") != "1":
        pytest.skip("set NUTRIAI_INTEGRATION=1 for isolated domain database tests")
    base = Settings(_env_file=None)
    name = "nutriai_test_" + uuid.uuid4().hex[:12]
    admin = create_engine(
        base.database_url.set(database="postgres"), isolation_level="AUTOCOMMIT"
    )
    with admin.connect() as connection:
        connection.execute(text("CREATE DATABASE " + name))
    old = os.environ.get("POSTGRES_DB")
    os.environ["POSTGRES_DB"] = name
    try:
        cfg = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
        command.upgrade(cfg, "head")
        yield Settings(
            _env_file=None,
            secret_key="integration-only-key-" + "x" * 32,
            ai_api_key="test-key",
            ai_model="test-vision",
        )
    finally:
        if old is None:
            os.environ.pop("POSTGRES_DB", None)
        else:
            os.environ["POSTGRES_DB"] = old
        with admin.connect() as connection:
            connection.execute(text("DROP DATABASE " + name + " WITH (FORCE)"))
        admin.dispose()


@pytest.fixture
def domain(database_settings, tmp_path, monkeypatch):
    settings = database_settings.model_copy(update={"media_root": tmp_path / "media"})

    # Preserve publication semantics without a background worker racing unit scenarios.
    class Producer:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def send_task(self, *args, **kwargs):
            return SimpleNamespace(id=kwargs["task_id"])

    monkeypatch.setattr("app.celery_config.create_celery", lambda settings: Producer())
    with TestClient(create_app(settings)) as client:
        email = uuid.uuid4().hex + "@example.com"
        assert (
            client.post(
                "/auth/register", json={"email": email, "password": "Password123!"}
            ).status_code
            == 200
        )
        login = client.post(
            "/auth/login", data={"username": email, "password": "Password123!"}
        )
        headers = {"Authorization": "Bearer " + login.json()["access_token"]}
        assert (
            client.put(
                "/profile",
                headers=headers,
                json={
                    "age": 25,
                    "height_cm": 180,
                    "weight_kg": 80,
                    "lifestyle": "moderate",
                },
            ).status_code
            == 200
        )
        assert (
            client.post(
                "/goals", headers=headers, json={"goal_type": "maintain"}
            ).status_code
            == 200
        )
        day = date.today().isoformat()
        assert (
            client.post(
                "/daily-records",
                headers=headers,
                json={
                    "date": day,
                    "steps": 0,
                    "pulse_min": 55,
                    "pulse_avg": 70,
                    "pulse_max": 100,
                },
            ).status_code
            == 200
        )
        yield client, headers, day, settings


def image():
    output = io.BytesIO()
    Image.new("RGB", (8, 8), (40, 90, 30)).save(output, format="PNG")
    return output.getvalue()


def add_meal(client, headers, day):
    response = client.post(
        f"/daily-records/{day}/meals",
        headers=headers,
        json={
            "dish_name": "Salad",
            "meal_type": "snack",
            "weight_g": 200,
            "calories": 300,
            "protein": 10,
            "fat": 10,
            "carbs": 30,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def upload(client, headers, day, count=2):
    return client.post(
        f"/daily-records/{day}/analyze-photo",
        headers=headers,
        files=[("files", ("food.png", image(), "image/png")) for _ in range(count)],
    )


def fake_analysis(paths, context, settings):
    assert len(paths) == 2
    assert context["steps"] == 0
    return [
        {
            "dish": "AI salad",
            "weight_g": 200,
            "calories": 250,
            "protein": 10,
            "fat": 10,
            "carbs": 30,
        }
    ], '{"test":true}'


def test_auth_duplicates_and_unknown_password(domain):
    client, headers, day, settings = domain
    email = "duplicate-" + uuid.uuid4().hex + "@example.com"
    payload = {"email": email, "password": "Password123!"}
    assert client.post("/auth/register", json=payload).status_code == 200
    assert client.post("/auth/register", json=payload).status_code == 409
    assert (
        client.post(
            "/auth/login", data={"username": email, "password": "wrong"}
        ).status_code
        == 401
    )
    assert client.get("/profile").status_code == 401
    assert (
        client.put("/profile", headers=headers, json={"weight_kg": 301}).status_code
        == 422
    )


def test_partial_pulse_validation_and_future_day(domain):
    client, headers, day, settings = domain
    assert (
        client.put(
            f"/daily-records/{day}", headers=headers, json={"pulse_min": 101}
        ).status_code
        == 422
    )
    record = client.get(f"/daily-records/{day}", headers=headers).json()
    assert record["pulse_min"] == 55
    assert record["steps"] == 0
    assert (
        client.post(
            "/daily-records",
            headers=headers,
            json={"date": (date.today() + timedelta(days=3)).isoformat()},
        ).status_code
        == 400
    )


def test_manual_correction_updates_full_statistics_and_history(domain):
    client, headers, day, settings = domain
    meal = add_meal(client, headers, day)["meal"]
    result = client.put(
        "/meals/" + str(meal["id"]),
        headers=headers,
        json={"calories": 125, "weight_g": 100},
    ).json()
    assert result["statistics"]["consumed"]["calories"] == 125
    assert result["statistics"]["balance"]["calories"] == round(
        result["statistics"]["norm"]["calories"] - 125, 1
    )
    assert result["meal"]["is_manual"] is True
    history = client.get("/daily-records", headers=headers).json()["records"]
    assert any(
        r["date"] == day and r["statistics"]["consumed"]["calories"] == 125
        for r in history
    )
    assert (
        client.delete("/meals/" + str(meal["id"]), headers=headers).json()[
            "statistics"
        ]["consumed"]["calories"]
        == 0
    )


def test_other_users_cannot_read_or_correct_meals(domain):
    client, headers, day, settings = domain
    meal = add_meal(client, headers, day)["meal"]
    email = uuid.uuid4().hex + "@example.com"
    client.post("/auth/register", json={"email": email, "password": "Password123!"})
    token = client.post(
        "/auth/login", data={"username": email, "password": "Password123!"}
    ).json()["access_token"]
    other = {"Authorization": "Bearer " + token}
    assert (
        client.put(
            "/meals/" + str(meal["id"]), headers=other, json={"calories": 0}
        ).status_code
        == 404
    )
    assert client.get(f"/daily-records/{day}", headers=other).status_code == 404


def test_upload_limits_and_formats_are_checked_before_queue(domain):
    client, headers, day, settings = domain
    assert upload(client, headers, day, 6).status_code == 422
    assert (
        client.post(
            f"/daily-records/{day}/analyze-photo",
            headers=headers,
            files=[("files", ("bad.png", b"not an image", "image/png"))],
        ).status_code
        == 400
    )
    assert not settings.media_root.exists()


def test_multi_photo_analysis_is_private_and_idempotent(domain, monkeypatch):
    client, headers, day, settings = domain
    response = upload(client, headers, day)
    assert response.status_code == 202, response.text
    job = response.json()
    assert job["status"] == "pending"
    assert len(job["photos"]) == 2
    url = job["photos"][0]["url"]
    assert client.get(url).status_code == 401
    assert client.get(url, headers=headers).status_code == 200
    email = uuid.uuid4().hex + "@example.com"
    client.post("/auth/register", json={"email": email, "password": "Password123!"})
    token = client.post(
        "/auth/login", data={"username": email, "password": "Password123!"}
    ).json()["access_token"]
    assert (
        client.get(url, headers={"Authorization": "Bearer " + token}).status_code == 404
    )
    assert (
        client.get(
            "/analysis-jobs/" + job["id"], headers={"Authorization": "Bearer " + token}
        ).status_code
        == 404
    )
    monkeypatch.setattr(ai, "analyze_photos", fake_analysis)
    process_job(job["id"], settings)
    process_job(job["id"], settings)
    result = client.get("/analysis-jobs/" + job["id"], headers=headers).json()
    assert result["status"] == "succeeded"
    assert result["day"]["statistics"]["consumed"]["calories"] == 250
    assert len(result["day"]["meals"]) == 1
    completed = client.post("/analysis-jobs/" + job["id"] + "/cancel", headers=headers)
    assert completed.status_code == 200
    assert completed.json()["status"] == "succeeded"
    client.put(
        "/meals/" + str(result["day"]["meals"][0]["id"]),
        headers=headers,
        json={"calories": 99},
    )
    process_job(job["id"], settings)
    assert (
        client.get(f"/daily-records/{day}", headers=headers).json()["statistics"][
            "consumed"
        ]["calories"]
        == 99
    )


def test_ai_failure_preserves_upload_for_manual_entry(domain, monkeypatch):
    client, headers, day, settings = domain
    job = upload(client, headers, day).json()

    def fail(*args):
        raise ai.AIServiceError("private provider details", 504, reason="timeout")

    monkeypatch.setattr(ai, "analyze_photos", fail)
    process_job(job["id"], settings)
    result = client.get("/analysis-jobs/" + job["id"], headers=headers).json()
    assert result["status"] == "failed"
    assert "не ответил вовремя" in result["error"]
    assert "private provider details" not in result["error"]
    assert not result["day"]["meals"]
    assert client.get(job["photos"][0]["url"], headers=headers).status_code == 200
    add_meal(client, headers, day)


def test_cancel_pending_photo_job_is_private_idempotent_and_skips_provider(domain, monkeypatch):
    client, headers, day, settings = domain
    job = upload(client, headers, day).json()
    cancel_url = f"/analysis-jobs/{job['id']}/cancel"
    assert client.post(cancel_url).status_code == 401
    email = uuid.uuid4().hex + "@example.com"
    client.post("/auth/register", json={"email": email, "password": "Password123!"})
    token = client.post("/auth/login", data={"username": email, "password": "Password123!"}).json()[
        "access_token"
    ]
    assert client.post(cancel_url, headers={"Authorization": "Bearer " + token}).status_code == 404

    response = client.post(cancel_url, headers=headers)
    assert response.status_code == 200
    cancelled = response.json()
    assert cancelled["status"] == "cancelled"
    assert cancelled["finished_at"] is not None
    assert cancelled["photos"] == job["photos"]
    assert client.post(cancel_url, headers=headers).json() == cancelled

    from unittest.mock import Mock

    provider = Mock(side_effect=fake_analysis)
    monkeypatch.setattr(ai, "analyze_photos", provider)
    process_job(job["id"], settings)
    provider.assert_not_called()
    history = client.get(f"/daily-records/{day}/analysis-jobs", headers=headers).json()
    assert history["jobs"] == [cancelled]
    assert client.get(job["photos"][0]["url"], headers=headers).status_code == 200


@pytest.mark.parametrize("provider_fails", [False, True])
def test_cancel_running_photo_job_discards_late_provider_result(domain, monkeypatch, provider_fails):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    client, headers, day, settings = domain
    job = upload(client, headers, day).json()
    job_url = f"/analysis-jobs/{job['id']}"
    provider_entered = Event()
    release_provider = Event()

    def blocked_provider(*args):
        provider_entered.set()
        if not release_provider.wait(timeout=10):
            raise RuntimeError("Test did not release the provider")
        if provider_fails:
            raise ai.AIServiceError("test provider error")
        return fake_analysis(*args)

    monkeypatch.setattr(ai, "analyze_photos", blocked_provider)
    with ThreadPoolExecutor(max_workers=1) as pool:
        worker = pool.submit(process_job, job["id"], settings)
        try:
            assert provider_entered.wait(timeout=5)
            assert client.get(job_url, headers=headers).json()["status"] == "running"
            result = client.post(job_url + "/cancel", headers=headers)
            assert result.status_code == 200
            assert result.json()["status"] == "cancelled"
            assert not worker.done()
        finally:
            release_provider.set()
        worker.result(timeout=5)

    current = client.get(job_url, headers=headers).json()
    assert current["status"] == "cancelled"
    assert current["error"] is None
    assert current["day"]["meals"] == []


def test_recommendations_are_invalidated_by_profile_and_meal_changes(
    domain, monkeypatch
):
    client, headers, day, settings = domain
    add_meal(client, headers, day)
    monkeypatch.setattr(
        ai,
        "generate_recommendations",
        lambda *args: {
            "content": {"summary": "advice"},
            "model_name": "test",
            "raw_response": "{}",
        },
    )
    job = client.post("/recommendations", params={"date": day}, headers=headers).json()
    process_job(job["id"], settings)
    result = client.get(
        "/recommendations", params={"date": day}, headers=headers
    ).json()
    assert result["stale"] is False
    assert result["ai_generated"] is True
    client.put("/profile", headers=headers, json={"weight_kg": 79})
    assert (
        client.get("/recommendations", params={"date": day}, headers=headers).json()[
            "stale"
        ]
        is True
    )


def test_deleting_day_removes_jobs_and_protected_photos(domain):
    client, headers, day, settings = domain
    job = upload(client, headers, day).json()
    assert client.delete(f"/daily-records/{day}", headers=headers).status_code == 200
    assert client.get("/analysis-jobs/" + job["id"], headers=headers).status_code == 404
    assert client.get(job["photos"][0]["url"], headers=headers).status_code == 404
    assert list(settings.media_root.iterdir()) == []
    process_job(job["id"], settings)  # queued delivery after deletion is harmless


def test_removed_hardware_routes_do_not_exist(domain):
    client, headers, day, settings = domain
    paths = client.get("/openapi.json").json()["paths"]
    assert (
        not set(["/snacks", "/snack-check", "/snack-status", "/snack-issues"])
        & paths.keys()
    )
    assert "/health/db" in paths


def test_broker_outage_is_persisted_as_failed_job(domain, monkeypatch):
    client, headers, day, settings = domain

    class Offline:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def send_task(self, *args, **kwargs):
            raise ConnectionError("private credentials must not leak")

    monkeypatch.setattr("app.celery_config.create_celery", lambda settings: Offline())
    response = upload(client, headers, day)
    assert response.status_code == 503
    assert "private credentials" not in response.text
    engine = create_engine(settings.database_url)
    with Session(engine) as db:
        jobs = db.query(AnalysisJob).order_by(AnalysisJob.created_at.desc()).all()
        assert jobs[0].status == "failed"
    engine.dispose()


def test_real_celery_worker_analyzes_photo_batch_via_redis(
    domain, monkeypatch, tmp_path
):
    """Actual process + Redis + PostgreSQL; only the paid external AI is simulated."""
    import subprocess
    import sys
    import threading
    import time
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    client, headers, day, settings = domain
    requests = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(payload)
            body = json.dumps(
                {
                    "id": "test-completion",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "test-vision",
                    "choices": [
                        {
                            "index": 0,
                            "message": {
                                "role": "assistant",
                                "content": json.dumps(
                                    {
                                        "dish": "Rice",
                                        "weight_g": 200,
                                        "calories": 250,
                                        "protein": 10,
                                        "fat": 10,
                                        "carbs": 30,
                                    }
                                ),
                            },
                            "finish_reason": "stop",
                        }
                    ],
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    settings = Settings(
        _env_file=None,
        **{
            **settings.model_dump(),
            "ai_base_url": f"http://127.0.0.1:{server.server_port}/v1",
            "celery_broker_url": os.getenv(
                "NUTRIAI_TEST_BROKER", "redis://localhost:56389/13"
            ),
            "celery_result_backend": os.getenv(
                "NUTRIAI_TEST_RESULTS", "redis://localhost:56389/14"
            ),
        },
    )
    client.app.state.settings = settings
    # Celery's environment variables override the producer constructor's URLs.
    # Keep the test producer and its worker on the same isolated broker/backend.
    monkeypatch.setenv(
        "CELERY_BROKER_URL", settings.celery_broker_url.get_secret_value()
    )
    monkeypatch.setenv(
        "CELERY_RESULT_BACKEND", settings.celery_result_backend.get_secret_value()
    )
    # Undo this fixture's producer stub for the end-to-end check.
    import importlib

    module = importlib.reload(
        __import__("app.celery_config", fromlist=["create_celery"])
    )
    monkeypatch.setattr(module, "create_celery", module.create_celery)
    env = {
        **os.environ,
        "MEDIA_ROOT": str(settings.media_root),
        "AI_API_KEY": "test-key",
        "AI_MODEL": "test-vision",
        "AI_BASE_URL": settings.ai_base_url,
        "CELERY_BROKER_URL": settings.celery_broker_url.get_secret_value(),
        "CELERY_RESULT_BACKEND": settings.celery_result_backend.get_secret_value(),
    }
    log = (tmp_path / "worker.log").open("w")
    worker = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "celery",
            "-A",
            "app.worker:celery_app",
            "worker",
            "--pool=solo",
            "--concurrency=1",
            "--queues=nutriai",
            "--without-gossip",
            "--without-mingle",
            "--without-heartbeat",
        ],
        cwd=Path(__file__).resolve().parents[1],
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )
    try:
        response = upload(client, headers, day)
        assert response.status_code == 202, response.text
        job = response.json()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            result = client.get("/analysis-jobs/" + job["id"], headers=headers).json()
            if result["status"] in ("succeeded", "failed"):
                break
            assert worker.poll() is None, "Celery worker exited"
            time.sleep(0.2)
        assert result["status"] == "succeeded", result
        assert result["day"]["statistics"]["consumed"]["calories"] == 250
        assert len(requests) == 1
        content = requests[0]["messages"][0]["content"]
        assert sum(item["type"] == "image_url" for item in content) == 2
        assert "Контекст дня" in content[0]["text"]
    finally:
        worker.terminate()
        try:
            worker.wait(timeout=10)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.wait(timeout=5)
        log.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_oidc_callback_requires_browser_state_and_keeps_local_identity(
    domain, monkeypatch
):
    from urllib.parse import parse_qs, urlparse
    from app import oidc

    client, headers, day, settings = domain
    client.app.state.settings = settings.model_copy(
        update={"oidc_issuer": "https://identity.example", "oidc_client_id": "nutriai"}
    )
    monkeypatch.setattr(
        oidc,
        "discovery",
        lambda s: {"authorization_endpoint": "https://identity.example/authorize"},
    )
    email = uuid.uuid4().hex + "@example.com"
    monkeypatch.setattr(
        oidc,
        "verified_claims",
        lambda *args: {"sub": "external-" + email, "email": email},
    )
    response = client.get("/auth/external", follow_redirects=False)
    state = parse_qs(urlparse(response.headers["location"]).query)["state"][0]
    assert (
        client.get(
            "/auth/external/callback", params={"code": "code", "state": "wrong"}
        ).status_code
        == 401
    )
    success = client.get(
        "/auth/external/callback", params={"code": "code", "state": state}
    )
    assert success.status_code == 200, success.text
    assert (
        client.get(
            "/profile",
            headers={"Authorization": "Bearer " + success.json()["access_token"]},
        ).status_code
        == 200
    )
    assert (
        client.get(
            "/auth/external/callback", params={"code": "code", "state": state}
        ).status_code
        == 401
    )
    local_email = uuid.uuid4().hex + "@example.com"
    client.post(
        "/auth/register", json={"email": local_email, "password": "Password123!"}
    )
    monkeypatch.setattr(
        oidc,
        "verified_claims",
        lambda *args: {"sub": "unrelated-subject", "email": local_email},
    )
    response = client.get("/auth/external", follow_redirects=False)
    state = parse_qs(urlparse(response.headers["location"]).query)["state"][0]
    assert (
        client.get(
            "/auth/external/callback", params={"code": "code", "state": state}
        ).status_code
        == 409
    )


def test_photo_submission_retry_is_idempotent_and_content_bound(domain):
    client, headers, day, settings = domain
    request_id = str(uuid.uuid4())

    def send(contents=image(), meal_type="lunch"):
        return client.post(
            f"/daily-records/{day}/analyze-photo",
            headers=headers,
            data={"request_id": request_id, "meal_type": meal_type},
            files=[("files", ("food.png", contents, "image/png"))],
        )

    first = send()
    assert first.status_code == 202, first.text
    second = send()
    assert second.status_code == 202, second.text
    assert first.json()["id"] == second.json()["id"] == request_id
    history = client.get(f"/daily-records/{day}/analysis-jobs", headers=headers).json()
    assert len(history["jobs"]) == 1
    assert send(meal_type="dinner").status_code == 409
    output = io.BytesIO()
    Image.new("RGB", (8, 8), (250, 30, 30)).save(output, format="PNG")
    assert send(output.getvalue()).status_code == 409


def test_job_history_is_private_and_timestamps_are_utc(domain):
    client, headers, day, settings = domain
    job = upload(client, headers, day).json()
    assert job["created_at"].endswith("+00:00")
    email = uuid.uuid4().hex + "@example.com"
    client.post("/auth/register", json={"email": email, "password": "Password123!"})
    token = client.post(
        "/auth/login", data={"username": email, "password": "Password123!"}
    ).json()["access_token"]
    other = {"Authorization": "Bearer " + token}
    assert (
        client.get(f"/daily-records/{day}/analysis-jobs", headers=other).json()["jobs"]
        == []
    )
    assert client.get("/analysis-jobs/" + job["id"], headers=other).status_code == 404
    own = client.get("/analysis-jobs/" + job["id"], headers=headers).json()
    assert own["day"]["updated_at"].endswith("+00:00")


def test_storage_failure_is_safe_and_does_not_enqueue(domain, monkeypatch):
    client, headers, day, settings = domain

    def full(*args):
        raise OSError("private storage path")

    monkeypatch.setattr("app.api.save_image", full)
    response = upload(client, headers, day)
    assert response.status_code == 503
    assert "private storage" not in response.text
    assert (
        client.get(f"/daily-records/{day}/analysis-jobs", headers=headers).json()[
            "jobs"
        ]
        == []
    )


def test_meal_edit_response_contains_consistent_day_without_losing_context(domain):
    client, headers, day, settings = domain
    first = add_meal(client, headers, day)["meal"]
    second = add_meal(client, headers, day)["meal"]
    before = client.get(f"/daily-records/{day}", headers=headers).json()
    values = {
        "weight_g": 125.5,
        "calories": 0,
        "protein": 0,
        "fat": 0.5,
        "carbs": 10.25,
    }
    response = client.put(f"/meals/{first['id']}", headers=headers, json=values)
    assert response.status_code == 200
    result = response.json()
    record = result["day"]
    assert record["date"] == day
    assert record["statistics"] == result["statistics"]
    assert record["updated_at"] > before["updated_at"]
    assert record["steps"] == before["steps"] == 0
    assert record["weight_kg"] == before["weight_kg"]
    edited = next(m for m in record["meals"] if m["id"] == first["id"])
    assert edited == result["meal"]
    assert edited["is_manual"] is True
    for key, value in values.items():
        assert edited[key] == value
    assert next(m for m in record["meals"] if m["id"] == second["id"]) == second
    assert client.get(f"/daily-records/{day}", headers=headers).json() == record
    for bad in [{"weight_g": 0}, {"calories": -1}, {"protein": 1001}, {"carbs": None}]:
        assert (
            client.put(f"/meals/{first['id']}", headers=headers, json=bad).status_code
            == 422
        )
    assert client.get(f"/daily-records/{day}", headers=headers).json() == record


def test_recommendation_requests_reuse_id_and_active_job(domain, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    client, headers, day, settings = domain
    add_meal(client, headers, day)
    ids = [str(uuid.uuid4()), str(uuid.uuid4())]

    def request_job(request_id):
        response = client.post(
            "/recommendations",
            params={"date": day, "request_id": request_id},
            headers=headers,
        )
        assert response.status_code == 202, response.text
        return response.json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = list(pool.map(request_job, ids))
    assert jobs[0]["id"] == jobs[1]["id"]
    accepted = jobs[0]["id"]
    assert request_job(accepted)["id"] == accepted
    state = client.get("/recommendations", params={"date": day}, headers=headers).json()
    assert state["job"]["id"] == accepted
    assert state["recommendation"] is None
    assert state["context_updated_at"].endswith("Z") or state[
        "context_updated_at"
    ].endswith("+00:00")
    monkeypatch.setattr(
        ai,
        "generate_recommendations",
        lambda *args: {"content": {"summary": "совет"}, "raw_response": "{}"},
    )
    process_job(accepted, settings)
    assert request_job(accepted)["status"] == "succeeded"
    assert request_job(str(uuid.uuid4()))["id"] != accepted
    assert (
        client.post(
            "/recommendations",
            params={"date": day, "request_id": "bad"},
            headers=headers,
        ).status_code
        == 422
    )


def test_recommendation_fallback_and_stale_snapshot_are_explicit(domain, monkeypatch):
    client, headers, day, settings = domain
    meal = add_meal(client, headers, day)["meal"]

    def failed_provider(*args):
        raise ai.AIServiceError("test provider unavailable", 502)

    monkeypatch.setattr(ai, "generate_recommendations", failed_provider)
    job = client.post("/recommendations", params={"date": day}, headers=headers).json()
    process_job(job["id"], settings)
    state = client.get("/recommendations", params={"date": day}, headers=headers).json()
    assert state["fallback"] is True
    assert state["ai_generated"] is False
    assert state["recommendation"]["recipes"]
    assert state["created_at"] is not None
    assert state["stale"] is False
    client.put(f"/meals/{meal['id']}", headers=headers, json={"calories": 100})
    assert (
        client.get("/recommendations", params={"date": day}, headers=headers).json()[
            "stale"
        ]
        is True
    )

    def changing_provider(*args):
        client.put(f"/daily-records/{day}", headers=headers, json={"steps": 1234})
        return {"content": {"summary": "old snapshot"}, "raw_response": "{}"}

    monkeypatch.setattr(ai, "generate_recommendations", changing_provider)
    job = client.post("/recommendations", params={"date": day}, headers=headers).json()
    process_job(job["id"], settings)
    assert (
        client.get("/recommendations", params={"date": day}, headers=headers).json()[
            "stale"
        ]
        is True
    )
