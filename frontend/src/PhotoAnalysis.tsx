import { useEffect, useRef, useState } from 'react';
import { ApiError } from './auth';
import {
  cancelPhotoJob,
  getJob,
  getPhotoConfig,
  isActivePhotoJob,
  listJobs,
  loadPrivatePhoto,
  mealTypes,
  newPhotoRequestId,
  sendPhotos,
  validateFiles,
} from './photos';
import type { MealType, PhotoConfig, PhotoJob } from './photos';
import type { DailyRecord } from './diary';
const labels = {
  pending: 'В очереди',
  running: 'Анализируем фото',
  succeeded: 'Анализ завершён',
  failed: 'Анализ не выполнен',
  cancelled: 'Анализ отменён',
};
function LocalPhoto({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const source = URL.createObjectURL(file);
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [file]);
  return (
    <img
      src={url || undefined}
      alt={file.name}
      onError={(event) => {
        event.currentTarget.alt = 'Не удалось показать превью: ' + file.name;
      }}
    />
  );
}
function PrivatePhoto({
  base,
  token,
  url,
  onExpired,
}: {
  base: string;
  token: string;
  url: string;
  onExpired: () => void;
}) {
  const [source, setSource] = useState(''),
    [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = '';
    loadPrivatePhoto(base, token, url, controller.signal)
      .then((blob) => {
        if (!controller.signal.aborted) {
          objectUrl = URL.createObjectURL(blob);
          setSource(objectUrl);
        }
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired();
        else setError('Фото не удалось загрузить.');
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [base, token, url, onExpired]);
  return error ? (
    <span className="field-error">{error}</span>
  ) : source ? (
    <img src={source} alt="Фото приёма пищи" />
  ) : (
    <span className="field-hint" role="status">
      Загружаем фото…
    </span>
  );
}
export default function PhotoAnalysis({
  base,
  token,
  date,
  locked,
  unsaved,
  onBusy,
  onRecord,
  onExpired,
}: {
  base: string;
  token: string;
  date: string;
  locked: boolean;
  unsaved: boolean;
  onBusy: (busy: boolean) => void;
  onRecord: (record: DailyRecord) => void;
  onExpired: () => void;
}) {
  const [config, setConfig] = useState<PhotoConfig | null>(null),
    [configError, setConfigError] = useState(''),
    [configAttempt, setConfigAttempt] = useState(0);
  const [files, setFiles] = useState<File[]>([]),
    [mealType, setMealType] = useState<MealType>('lunch'),
    [requestId, setRequestId] = useState(() => newPhotoRequestId());
  const [uploading, setUploading] = useState(false),
    [uncertain, setUncertain] = useState(false),
    [error, setError] = useState('');
  const [jobs, setJobs] = useState<PhotoJob[]>([]),
    [loading, setLoading] = useState(true),
    [pollError, setPollError] = useState(''),
    [attempt, setAttempt] = useState(0),
    [archiveOpen, setArchiveOpen] = useState(false),
    [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [cancellingId, setCancellingId] = useState<string | null>(null),
    [cancelError, setCancelError] = useState('');
  const uncertainRequest = useRef<string | null>(null);
  const input = useRef<HTMLInputElement>(null),
    upload = useRef<AbortController | null>(null),
    polling = useRef<AbortController | null>(null),
    cancellation = useRef<AbortController | null>(null),
    seen = useRef(new Map<string, string>()),
    received = useRef(onRecord);
  received.current = onRecord;
  useEffect(() => () => {
    upload.current?.abort();
    cancellation.current?.abort();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setConfigError('');
    getPhotoConfig(base, token, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setConfig(data);
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) onExpired();
        else setConfigError('Не удалось загрузить условия отправки фото.');
      });
    return () => controller.abort();
  }, [base, token, onExpired, configAttempt]);
  useEffect(() => {
    const controller = new AbortController();
    polling.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setPollError('');
    async function refresh() {
      try {
        const current = await listJobs(base, token, date, controller.signal);
        if (controller.signal.aborted) return;
        setJobs(current);
        setLoading(false);
        if (
          uncertainRequest.current &&
          current.some((job) => job.id === uncertainRequest.current)
        ) {
          uncertainRequest.current = null;
          setFiles([]);
          setUncertain(false);
          setError('');
          setRequestId(newPhotoRequestId());
          if (input.current) input.current.value = '';
        }
        const changed = current.find((job) => seen.current.get(job.id) !== job.status);
        if (changed) {
          const result = await getJob(base, token, changed.id, date, controller.signal);
          if (controller.signal.aborted) return;
          received.current(result.day);
          for (const job of current) seen.current.set(job.id, job.status);
        }
        if (current.some(isActivePhotoJob))
          timer = setTimeout(refresh, 2000);
      } catch (failure) {
        if (controller.signal.aborted) return;
        setLoading(false);
        if (failure instanceof ApiError && failure.status === 401) onExpired();
        else
          setPollError(
            'Не удалось обновить состояние анализа. Повторите проверку; отправлять фото заново не нужно.',
          );
      }
    }
    void refresh();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [base, token, date, onExpired, attempt]);
  async function cancel(id: string) {
    if (cancellation.current) return;
    const controller = new AbortController();
    cancellation.current = controller;
    setCancellingId(id);
    setCancelError('');
    try {
      const current = await cancelPhotoJob(base, token, id, controller.signal);
      if (controller.signal.aborted) return;
      polling.current?.abort();
      setJobs((previous) => previous.map((job) => (job.id === id ? current : job)));
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) onExpired();
      else setCancelError('Не удалось подтвердить отмену. Обновите статус анализа.');
    } finally {
      cancellation.current = null;
      if (!controller.signal.aborted) {
        setCancellingId(null);
        setAttempt((value) => value + 1);
      }
    }
  }
  function choose(selected: File[]) {
    if (!config || uploading || locked || uncertain) return;
    const next = [...files, ...selected];
    const problem = validateFiles(next, config);
    if (problem) {
      setError(problem);
      return;
    }
    setFiles(next);
    setRequestId(newPhotoRequestId());
    setError('');
  }
  async function submit() {
    if (!config || !config.enabled || uploading || locked || unsaved) return;
    const problem = validateFiles(files, config);
    if (problem) {
      setError(problem);
      return;
    }
    const controller = new AbortController();
    upload.current = controller;
    setUploading(true);
    onBusy(true);
    setError('');
    try {
      const job = await sendPhotos(
        base,
        token,
        date,
        files,
        mealType,
        requestId,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)]);
      setFiles([]);
      if (input.current) input.current.value = '';
      uncertainRequest.current = null;
      setUncertain(false);
      setRequestId(newPhotoRequestId());
      setAttempt((value) => value + 1);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) {
        onExpired();
        return;
      }
      setError(failure instanceof Error ? failure.message : 'Не удалось отправить фото.');
      if (failure instanceof ApiError && [0, 500, 502, 503, 504].includes(failure.status)) {
        uncertainRequest.current = requestId;
        setUncertain(true);
      }
      setAttempt((value) => value + 1);
    } finally {
      onBusy(false);
      if (!controller.signal.aborted) setUploading(false);
    }
  }
  function renderJob(job: PhotoJob) {
    return (
      <article className={`analysis-card ${job.status}`} data-job-id={job.id} key={job.id}>
        <div className="analysis-heading">
          <strong>{labels[job.status]}</strong>
          <time dateTime={job.created_at}>
            {new Date(job.created_at).toLocaleTimeString('ru-RU', {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </time>
        </div>
        <p className="field-hint">
          {mealTypes.find((item) => item.value === job.meal_type)?.label} · Фото:{' '}
          {job.photos.length}
        </p>
        {job.status === 'pending' && (
          <p className="muted">Фото сохранены. Ожидаем начала обработки.</p>
        )}
        {job.status === 'running' && (
          <p className="muted">
            Подбираем оценку блюда, порции и КБЖУ. Можно перейти к другой дате.
          </p>
        )}
        {isActivePhotoJob(job) &&
          Date.now() - Date.parse(job.created_at) > 15000 && (
            <p className="field-hint">
              Обработка занимает больше времени. Можно вернуться к этому дню позже.
            </p>
          )}
        {job.status === 'succeeded' && <p className="muted">Результат сохранён в дневнике.</p>}
        {job.status === 'cancelled' && <p className="muted">Блюда не добавлены в дневник.</p>}
        {job.status === 'failed' && (
          <p className="field-error">
            {job.error ??
              'Фото не удалось проанализировать. Для нового анализа выберите фотографии повторно.'}
          </p>
        )}
        <div className="form-actions">
          {isActivePhotoJob(job) && (
            <button
              type="button"
              className="text-button"
              disabled={cancellingId !== null}
              onClick={() => void cancel(job.id)}
            >
              {cancellingId === job.id ? 'Отменяем…' : 'Отменить анализ'}
            </button>
          )}
          <button
            className="text-button"
            onClick={() =>
              setExpanded((previous) => ({ ...previous, [job.id]: !previous[job.id] }))
            }
          >
            {expanded[job.id] ? 'Скрыть фото' : 'Показать фото'}
          </button>
        </div>
        {expanded[job.id] && (
          <div className="photo-previews stored-photos">
            {job.photos.map((photo) => (
              <PrivatePhoto
                key={photo.id}
                base={base}
                token={token}
                url={photo.url}
                onExpired={onExpired}
              />
            ))}
          </div>
        )}
      </article>
    );
  }
  const latestJob = jobs[0];
  const isArchived = (job: PhotoJob) =>
    job !== latestJob && (job.status === 'failed' || job.status === 'cancelled');
  const archivedJobs = jobs.filter(isArchived);
  const disabled = locked || uploading;
  return (
    <section className="photo-section" aria-labelledby="photo-title">
      <h3 id="photo-title">Фото приёма пищи</h3>
      <p className="muted">
        Отправьте от 1 до {config?.max_files ?? 5} фото одного приёма пищи. Оценка ИИ может быть
        неточной.
      </p>
      {configError && (
        <div role="alert">
          <p>{configError}</p>
          <button
            className="secondary"
            disabled={disabled}
            onClick={() => setConfigAttempt((value) => value + 1)}
          >
            Повторить загрузку настроек
          </button>
        </div>
      )}
      {config && !config.enabled && (
        <p className="notice">
          Распознавание сейчас недоступно. Сохранённые анализы можно просматривать.
        </p>
      )}
      {unsaved && (
        <p className="notice">Сначала сохраните или отмените изменения показателей дня.</p>
      )}
      <div className="field">
        <label htmlFor="meal-type">Приём пищи</label>
        <select
          id="meal-type"
          value={mealType}
          disabled={disabled || uncertain || !config?.enabled}
          onChange={(event) => {
            setMealType(event.target.value as MealType);
            setRequestId(newPhotoRequestId());
          }}
        >
          {mealTypes.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </select>
      </div>
      <div className="photo-picker">
        <label htmlFor="meal-photos">Выбрать фотографии</label>
        <input
          ref={input}
          id="meal-photos"
          type="file"
          accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
          multiple
          disabled={disabled || uncertain || !config?.enabled}
          onChange={(event) => {
            choose(Array.from(event.target.files ?? []));
            event.target.value = '';
          }}
        />
        <p className="field-hint">
          JPEG, PNG, WEBP
          {config ? ` · до ${Math.round(config.max_bytes / 1024 / 1024)} МБ на фото` : ''}
        </p>
      </div>
      {!!files.length && (
        <ul className="photo-previews">
          {files.map((file, index) => (
            <li key={`${file.name}-${index}`}>
              <LocalPhoto file={file} />
              <span title={file.name}>{file.name}</span>
              <button
                type="button"
                className="text-button"
                aria-label={`Удалить фото ${index + 1}`}
                disabled={disabled || uncertain}
                onClick={() => {
                  setFiles((previous) => previous.filter((_file, item) => item !== index));
                  setRequestId(newPhotoRequestId());
                  setError('');
                }}
              >
                Удалить
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {uncertain && (
        <p className="field-hint">
          Отправка могла состояться. Повторная отправка этого пакета использует тот же запрос, чтобы
          не создать второй анализ.
        </p>
      )}
      <div className="form-actions">
        <button
          className="primary"
          disabled={disabled || unsaved || !config?.enabled || !files.length}
          onClick={() => {
            void submit();
          }}
        >
          {uploading
            ? 'Отправляем фото…'
            : uncertain
              ? 'Повторить отправку'
              : 'Отправить на анализ'}
        </button>
        <button
          className="secondary"
          disabled={disabled}
          onClick={() => setAttempt((value) => value + 1)}
        >
          Обновить статус
        </button>
      </div>
      <div className="analysis-history" aria-live="polite">
        {loading && <p role="status">Загружаем анализы…</p>}
        {cancelError && <p className="form-error" role="alert">{cancelError}</p>}
        {pollError && (
          <p className="form-error" role="alert">
            {pollError}
          </p>
        )}
        {jobs.filter((job) => !isArchived(job)).map(renderJob)}
        {archivedJobs.length > 0 && (
          <details
            className="analysis-archive"
            open={archiveOpen}
            onToggle={(event) => setArchiveOpen(event.currentTarget.open)}
          >
            <summary>Неудачные и отменённые анализы ({archivedJobs.length})</summary>
            {archiveOpen && archivedJobs.map(renderJob)}
          </details>
        )}
      </div>
    </section>
  );
}
