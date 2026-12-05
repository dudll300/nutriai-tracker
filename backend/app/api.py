"""Nutrition REST API. Domain operations use PostgreSQL; AI runs in Celery."""

import uuid
import hashlib
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from typing import Annotated
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from app import schemas as s
from app.models import (
    User,
    Profile,
    Goal,
    DailyRecord,
    Meal,
    Recommendation,
    AnalysisJob,
    Photo,
    now_utc,
)
from app.dependencies import get_current_user, get_db, get_settings
from app.security import password_hash, DUMMY_HASH, create_access_token
from app.nutrition import (
    get_record,
    get_or_create_record,
    get_active_goal,
    parse_date,
    local_midnight,
    calculate_daily_norm,
    totals_for_record,
    balance_for,
    meal_to_dict,
)
from app.media import validate_image, save_image, photo_path

router = APIRouter()
DB = Annotated[Session, Depends(get_db)]
CurrentUser = Annotated[User, Depends(get_current_user)]
SettingsDep = Annotated[object, Depends(get_settings)]


def checked_date(value, settings):
    result = parse_date(value)
    if result > datetime.now(ZoneInfo(settings.app_timezone)).date():
        raise HTTPException(400, "Нельзя вносить данные за будущую дату")
    return result


def owned_record(db, user, day, settings, create=False):
    day = checked_date(day, settings)
    record = (
        get_or_create_record(db, user.id, day)
        if create
        else get_record(db, user.id, day)
    )
    if record is None:
        raise HTTPException(404, "Запись за эту дату не найдена")
    return record


def statistics(db, user, record):
    norm = calculate_daily_norm(user.profile, get_active_goal(db, user.id), record)
    totals = totals_for_record(record)
    return {"norm": norm, "consumed": totals, "balance": balance_for(norm, totals)}


def record_response(db, user, record):
    return {
        "id": record.id,
        "date": record.date.date().isoformat(),
        "updated_at": record.updated_at.replace(tzinfo=timezone.utc),
        **{
            key: getattr(record, key)
            for key in (
                "weight_kg",
                "steps",
                "pulse_avg",
                "pulse_min",
                "pulse_max",
                "wellbeing",
            )
        },
        "meals": [meal_to_dict(meal) for meal in record.meals],
        "statistics": statistics(db, user, record),
    }


def check_pulse(record, values):
    pulse = {
        key: values.get(key, getattr(record, key, None))
        for key in ("pulse_min", "pulse_avg", "pulse_max")
    }
    pairs = [
        ("pulse_min", "pulse_avg"),
        ("pulse_avg", "pulse_max"),
        ("pulse_min", "pulse_max"),
    ]
    if any(
        pulse[a] is not None and pulse[b] is not None and pulse[a] > pulse[b]
        for a, b in pairs
    ):
        raise HTTPException(422, "Пульс: минимальный <= средний <= максимальный")


@router.get("/auth/me", response_model=s.UserResponse, tags=["Auth"])
def current_account(user: CurrentUser):
    return user


@router.get("/auth/config", tags=["Auth"])
def auth_config(settings: SettingsDep):
    return {
        "external_login_enabled": bool(settings.oidc_issuer and settings.oidc_client_id)
    }


@router.post("/auth/register", response_model=s.UserResponse, tags=["Auth"])
def register(data: s.UserCreate, db: DB):
    user = User(
        email=data.email.lower(), hashed_password=password_hash.hash(data.password)
    )
    user.profile = Profile()
    db.add(user)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "Пользователь с таким email уже существует") from None
    return user


@router.post("/auth/login", tags=["Auth"])
def login(
    db: DB, settings: SettingsDep, form: Annotated[OAuth2PasswordRequestForm, Depends()]
):
    user = db.query(User).filter(User.email == form.username.strip().lower()).first()
    valid = password_hash.verify(
        form.password,
        user.hashed_password if user and user.hashed_password else DUMMY_HASH,
    )
    if not user or not user.hashed_password or not valid:
        raise HTTPException(401, "Неверный email или пароль")
    return {
        "access_token": create_access_token(user, settings),
        "token_type": "bearer",
        "user_id": user.id,
        "email": user.email,
    }


@router.get("/profile", tags=["Profile"])
def get_profile(user: CurrentUser, db: DB):
    return {
        "profile": {
            key: getattr(user.profile, key)
            for key in ("age", "height_cm", "weight_kg", "lifestyle")
        },
        "norm": calculate_daily_norm(user.profile, get_active_goal(db, user.id)),
    }


@router.put("/profile", tags=["Profile"])
def update_profile(data: s.ProfileUpdate, user: CurrentUser, db: DB):
    values = data.model_dump(exclude_unset=True)
    if any(
        values.get(key, getattr(user.profile, key)) is None
        for key in ("age", "height_cm", "weight_kg", "lifestyle")
    ):
        raise HTTPException(422, "Заполните возраст, рост, вес и образ жизни")
    for key, value in values.items():
        setattr(user.profile, key, value)
    # Serialize cache invalidation and in-flight recommendation saves on the user.
    user.profile.updated_at = now_utc()
    db.commit()
    return get_profile(user, db)


@router.get("/goals", tags=["Goals"])
def get_goals(user: CurrentUser, db: DB):
    goal = get_active_goal(db, user.id)
    return {
        "active_goal": {"id": goal.id, "goal_type": goal.goal_type} if goal else None
    }


@router.post("/goals", tags=["Goals"])
def set_goal(data: s.GoalUpdate, user: CurrentUser, db: DB):
    db.query(User).filter(User.id == user.id).with_for_update().one()
    db.query(Goal).filter(Goal.user_id == user.id, Goal.is_active.is_(True)).update(
        {"is_active": False}
    )
    goal = Goal(user_id=user.id, goal_type=data.goal_type)
    db.add(goal)
    user.profile.updated_at = now_utc()
    db.commit()
    return {"id": goal.id, "goal_type": goal.goal_type}


@router.post("/daily-records", tags=["Daily Records"])
def create_record(
    data: s.DailyRecordCreate, user: CurrentUser, db: DB, settings: SettingsDep
):
    day = checked_date(data.date, settings)
    existing = get_record(db, user.id, day)
    values = data.model_dump(exclude_unset=True, exclude={"date"})
    check_pulse(existing, values)
    record = existing or DailyRecord(user_id=user.id, date=local_midnight(day))
    for key, value in values.items():
        setattr(record, key, value)
    record.updated_at = now_utc()
    db.add(record)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            409, "Запись уже создана параллельным запросом, повторите обновление"
        ) from None
    return record_response(db, user, record)


@router.put("/daily-records/{date}", tags=["Daily Records"])
def update_record(
    date: str,
    data: s.DailyRecordUpdate,
    user: CurrentUser,
    db: DB,
    settings: SettingsDep,
):
    record = owned_record(db, user, date, settings)
    values = data.model_dump(exclude_unset=True)
    check_pulse(record, values)
    for key, value in values.items():
        setattr(record, key, value)
    record.updated_at = now_utc()
    db.commit()
    return record_response(db, user, record)


@router.get("/daily-records", tags=["Daily Records"])
def list_records(user: CurrentUser, db: DB, settings: SettingsDep):
    records = (
        db.query(DailyRecord)
        .filter(DailyRecord.user_id == user.id)
        .order_by(DailyRecord.date.desc())
        .all()
    )
    return {
        "records": [record_response(db, user, record) for record in records],
        "today": datetime.now(ZoneInfo(settings.app_timezone)).date().isoformat(),
        "timezone": settings.app_timezone,
    }


@router.get("/daily-records/{date}", tags=["Daily Records"])
def get_daily_record(date: str, user: CurrentUser, db: DB, settings: SettingsDep):
    return record_response(db, user, owned_record(db, user, date, settings))


@router.delete("/daily-records/{date}", tags=["Daily Records"])
def delete_record(date: str, user: CurrentUser, db: DB, settings: SettingsDep):
    record = owned_record(db, user, date, settings)
    # Row lock coordinates deletion with worker result persistence.
    db.query(DailyRecord).filter(DailyRecord.id == record.id).with_for_update().one()
    paths = [
        p.path
        for p in db.query(Photo)
        .join(AnalysisJob)
        .filter(AnalysisJob.daily_record_id == record.id)
    ]
    db.query(Recommendation).filter(
        Recommendation.daily_record_id == record.id
    ).delete()
    db.query(AnalysisJob).filter(AnalysisJob.daily_record_id == record.id).delete()
    db.delete(record)
    db.commit()
    for path in paths:
        (settings.media_root / path).unlink(missing_ok=True)
    return {"status": "deleted"}


def owned_meal(db, user, meal_id):
    meal = (
        db.query(Meal)
        .join(DailyRecord)
        .filter(Meal.id == meal_id, DailyRecord.user_id == user.id)
        .first()
    )
    if not meal:
        raise HTTPException(404, "Блюдо не найдено")
    return meal


@router.post("/daily-records/{date}/meals", tags=["Meals"])
def add_meal(
    date: str, data: s.MealCreate, user: CurrentUser, db: DB, settings: SettingsDep
):
    record = owned_record(db, user, date, settings, True)
    meal = Meal(
        daily_record_id=record.id,
        **data.model_dump(exclude={"photo_url"}),
        is_manual=True,
    )
    db.add(meal)
    record.updated_at = now_utc()
    db.commit()
    db.expire(record, ["meals"])
    return {"meal": meal_to_dict(meal), "statistics": statistics(db, user, record)}


@router.put("/meals/{meal_id}", tags=["Meals"])
def update_meal(meal_id: int, data: s.MealManualUpdate, user: CurrentUser, db: DB):
    meal = owned_meal(db, user, meal_id)
    for key, value in data.model_dump(exclude_unset=True).items():
        if value is None and key != "meal_type":
            raise HTTPException(422, "Значение блюда не может быть null")
        setattr(meal, key, value)
    meal.is_manual = True
    record = meal.daily_record
    record.updated_at = now_utc()
    db.commit()
    db.expire(record, ["meals"])
    day = record_response(db, user, record)
    return {
        "meal": meal_to_dict(meal),
        "statistics": day["statistics"],
        "day": day,
    }


@router.delete("/meals/{meal_id}", tags=["Meals"])
def delete_meal(meal_id: int, user: CurrentUser, db: DB):
    meal = owned_meal(db, user, meal_id)
    record = meal.daily_record
    db.delete(meal)
    record.updated_at = now_utc()
    db.commit()
    db.expire(record, ["meals"])
    return {"status": "deleted", "statistics": statistics(db, user, record)}


def enqueue_job(db, job, settings):
    from app.celery_config import create_celery

    db.add(job)
    db.commit()
    try:
        with create_celery(settings) as producer:
            producer.send_task("nutriai.analyze", args=[job.id], task_id=job.id)
    except Exception:
        job = db.get(AnalysisJob, job.id, populate_existing=True, with_for_update=True)
        if job is None:
            raise HTTPException(503, "Очередь недоступна, повторите отправку") from None
        if job.status != "pending":
            return job_response(job)
        job.status = "failed"
        job.error = "Очередь недоступна, повторите отправку"
        job.finished_at = now_utc()
        db.commit()
        raise HTTPException(503, job.error) from None
    return job_response(job)


def job_response(job):
    return {
        "id": job.id,
        "kind": job.kind,
        "meal_type": job.meal_type,
        "status": job.status,
        "error": job.error,
        "photos": [
            {"id": photo.id, "url": "/photos/" + photo.id} for photo in job.photos
        ],
        "created_at": job.created_at.replace(tzinfo=timezone.utc),
        "finished_at": job.finished_at.replace(tzinfo=timezone.utc)
        if job.finished_at
        else None,
    }


@router.get("/ai/config", tags=["AI Analysis"])
def analysis_config(user: CurrentUser, settings: SettingsDep):
    return {
        "enabled": bool(settings.ai_api_key.get_secret_value() and settings.ai_model),
        "max_files": 5,
        "max_bytes": settings.max_upload_mb * 1024 * 1024,
        "formats": ["image/jpeg", "image/png", "image/webp"],
    }


@router.get("/daily-records/{date}/analysis-jobs", tags=["AI Analysis"])
def list_photo_jobs(date: str, user: CurrentUser, db: DB, settings: SettingsDep):
    day = checked_date(date, settings)
    record = get_record(db, user.id, day)
    jobs = (
        []
        if record is None
        else db.query(AnalysisJob)
        .filter(
            AnalysisJob.user_id == user.id,
            AnalysisJob.daily_record_id == record.id,
            AnalysisJob.kind == "photos",
        )
        .order_by(AnalysisJob.created_at.desc())
        .limit(50)
        .all()
    )
    return {"date": day.isoformat(), "jobs": [job_response(job) for job in jobs]}


@router.post(
    "/daily-records/{date}/analyze-photo", status_code=202, tags=["AI Analysis"]
)
def upload_photos(
    date: str,
    user: CurrentUser,
    db: DB,
    settings: SettingsDep,
    files: Annotated[list[UploadFile], File()],
    meal_type: Annotated[str, Form()] = "lunch",
    request_id: Annotated[str | None, Form(max_length=36)] = None,
):
    if not settings.ai_api_key.get_secret_value() or not settings.ai_model:
        raise HTTPException(503, "ИИ не настроен")
    if not 1 <= len(files) <= 5:
        raise HTTPException(422, "Отправьте от 1 до 5 фотографий")
    if meal_type not in ("breakfast", "lunch", "dinner", "snack"):
        raise HTTPException(422, "Неизвестный тип приёма пищи")
    # Validate all files before saving any. Read sizes are bounded.
    validated = []
    for file in files:
        content = file.file.read(settings.max_upload_mb * 1024 * 1024 + 1)
        validated.append((content, validate_image(content, settings)))
    try:
        job_id = str(uuid.UUID(request_id)) if request_id else str(uuid.uuid4())
    except ValueError:
        raise HTTPException(422, "Некорректный идентификатор отправки") from None
    record = owned_record(db, user, date, settings, True)
    # Serialize retries for this request ID. Lock after get_or_create_record,
    # whose first creation commits its own transaction.
    lock_key = int.from_bytes(
        hashlib.sha256(("upload:" + job_id).encode()).digest()[:8], signed=True
    )
    db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_key})
    existing = db.get(AnalysisJob, job_id)
    if existing is not None:
        if (
            existing.user_id != user.id
            or existing.daily_record_id != record.id
            or existing.kind != "photos"
            or existing.meal_type != meal_type
        ):
            raise HTTPException(409, "Идентификатор уже использован другой отправкой")
        try:
            old_hashes = sorted(
                hashlib.sha256(
                    photo_path(photo.path, settings).read_bytes()
                ).hexdigest()
                for photo in existing.photos
            )
        except (HTTPException, OSError):
            raise HTTPException(
                409, "Не удалось восстановить прежнюю отправку"
            ) from None
        new_hashes = sorted(
            hashlib.sha256(content).hexdigest() for content, _extension in validated
        )
        if old_hashes != new_hashes:
            raise HTTPException(
                409, "Идентификатор уже использован другим пакетом фото"
            )
        return job_response(existing)
    job = AnalysisJob(
        id=job_id,
        user_id=user.id,
        daily_record_id=record.id,
        kind="photos",
        meal_type=meal_type,
        status="pending",
    )
    try:
        for content, extension in validated:
            job.photos.append(
                Photo(
                    id=str(uuid.uuid4()), path=save_image(content, extension, settings)
                )
            )
        return enqueue_job(db, job, settings)
    except Exception as failure:
        # Retain persisted queue failures, but clean files from an uncommitted upload.
        if job not in db:
            for photo in job.photos:
                try:
                    (settings.media_root / photo.path).unlink(missing_ok=True)
                except OSError:
                    pass
        if isinstance(failure, OSError):
            raise HTTPException(
                503, "Не удалось сохранить фотографии. Попробуйте позже."
            ) from None
        raise


@router.get("/analysis-jobs/{job_id}", tags=["AI Analysis"])
def get_job(job_id: str, user: CurrentUser, db: DB):
    job = (
        db.query(AnalysisJob)
        .filter(AnalysisJob.id == job_id, AnalysisJob.user_id == user.id)
        .first()
    )
    if not job:
        raise HTTPException(404, "Задание не найдено")
    record = db.get(DailyRecord, job.daily_record_id)
    return {**job_response(job), "day": record_response(db, user, record)}


@router.post("/analysis-jobs/{job_id}/cancel", tags=["AI Analysis"])
def cancel_photo_job(job_id: str, user: CurrentUser, db: DB):
    job = (
        db.query(AnalysisJob)
        .filter(
            AnalysisJob.id == job_id,
            AnalysisJob.user_id == user.id,
            AnalysisJob.kind == "photos",
        )
        .with_for_update()
        .first()
    )
    if job is None:
        raise HTTPException(404, "Задание не найдено")
    if job.status in ("pending", "running"):
        job.status = "cancelled"
        job.error = None
        job.finished_at = now_utc()
    result = job_response(job)
    db.commit()
    return result


@router.get("/photos/{photo_id}", tags=["Meals"])
def get_photo(photo_id: str, user: CurrentUser, db: DB, settings: SettingsDep):
    photo = (
        db.query(Photo)
        .join(AnalysisJob)
        .filter(Photo.id == photo_id, AnalysisJob.user_id == user.id)
        .first()
    )
    if not photo:
        raise HTTPException(404, "Фото не найдено")
    return FileResponse(
        photo_path(photo.path, settings), headers={"Cache-Control": "private, no-store"}
    )


@router.post("/recommendations", status_code=202, tags=["Recommendations"])
def request_recommendations(
    date: str,
    user: CurrentUser,
    db: DB,
    settings: SettingsDep,
    request_id: uuid.UUID | None = None,
):
    if not settings.ai_api_key.get_secret_value() or not settings.ai_model:
        raise HTTPException(503, "ИИ не настроен")
    record = owned_record(db, user, date, settings)
    job_id = str(request_id or uuid.uuid4())
    # Share the request-ID lock with photo uploads: both use the same job primary key.
    lock_key = int.from_bytes(
        hashlib.sha256(("upload:" + job_id).encode()).digest()[:8], signed=True
    )
    db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_key})
    db.query(DailyRecord).filter(DailyRecord.id == record.id).with_for_update().one()
    existing = db.get(AnalysisJob, job_id)
    if existing:
        if (
            existing.user_id != user.id
            or existing.daily_record_id != record.id
            or existing.kind != "recommendations"
        ):
            raise HTTPException(409, "Идентификатор уже использован другой отправкой")
        return job_response(existing)
    active = (
        db.query(AnalysisJob)
        .filter(
            AnalysisJob.daily_record_id == record.id,
            AnalysisJob.kind == "recommendations",
            AnalysisJob.status.in_(("pending", "running")),
        )
        .order_by(AnalysisJob.created_at.desc())
        .first()
    )
    if active:
        return job_response(active)
    if (
        not record.meals
        or calculate_daily_norm(user.profile, get_active_goal(db, user.id), record)
        is None
    ):
        raise HTTPException(422, "Заполните профиль и добавьте приёмы пищи")
    return enqueue_job(
        db,
        AnalysisJob(
            id=job_id,
            user_id=user.id,
            daily_record_id=record.id,
            kind="recommendations",
            status="pending",
        ),
        settings,
    )


@router.get("/recommendations", tags=["Recommendations"])
def get_recommendations(date: str, user: CurrentUser, db: DB, settings: SettingsDep):
    import json

    record = owned_record(db, user, date, settings)
    latest = (
        db.query(Recommendation)
        .filter(
            Recommendation.user_id == user.id,
            Recommendation.daily_record_id == record.id,
        )
        .order_by(Recommendation.created_at.desc())
        .first()
    )
    context_updated_at = (
        max(record.updated_at, user.profile.updated_at)
        if user.profile
        else record.updated_at
    )
    stale = bool(latest and latest.created_at < context_updated_at)
    latest_job = (
        db.query(AnalysisJob)
        .filter(
            AnalysisJob.user_id == user.id,
            AnalysisJob.daily_record_id == record.id,
            AnalysisJob.kind == "recommendations",
        )
        .order_by(AnalysisJob.created_at.desc())
        .first()
    )
    return {
        "date": date,
        "recommendation": json.loads(latest.content) if latest else None,
        "stale": stale,
        "ai_generated": bool(latest and not latest.is_fallback),
        "fallback": bool(latest and latest.is_fallback),
        "created_at": latest.created_at.replace(tzinfo=timezone.utc)
        if latest
        else None,
        "context_updated_at": context_updated_at.replace(tzinfo=timezone.utc),
        "job": job_response(latest_job) if latest_job else None,
    }
