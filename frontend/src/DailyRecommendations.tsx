import { useEffect, useRef, useState } from 'react';
import { ApiError } from './auth';
import { getPhotoConfig, newPhotoRequestId } from './photos';
import { getAdvice, requestAdvice } from './recommendations';
import type { AdviceState } from './recommendations';
import type { DailyRecord } from './diary';
export default function DailyRecommendations({
  base,
  token,
  date,
  record,
  locked,
  unsaved,
  onBusy,
  onExpired,
}: {
  base: string;
  token: string;
  date: string;
  record?: DailyRecord;
  locked: boolean;
  unsaved: boolean;
  onBusy: (busy: boolean) => void;
  onExpired: () => void;
}) {
  const [state, setState] = useState<AdviceState | null>(null),
    [enabled, setEnabled] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true),
    [sending, setSending] = useState(false),
    [error, setError] = useState(''),
    [readError, setReadError] = useState(''),
    [configError, setConfigError] = useState(''),
    [attempt, setAttempt] = useState(0);
  const id = useRef(newPhotoRequestId()),
    uncertain = useRef(false),
    upload = useRef<AbortController | null>(null);
  useEffect(() => () => upload.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    setConfigError('');
    getPhotoConfig(base, token, controller.signal)
      .then((config) => {
        if (!controller.signal.aborted) setEnabled(config.enabled);
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 401) onExpired();
        else setConfigError('Не удалось проверить доступность рекомендаций.');
      });
    return () => controller.abort();
  }, [base, token, onExpired, attempt]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setReadError('');
    if (!record) {
      setLoading(false);
      setState(null);
      return () => controller.abort();
    }
    async function refresh() {
      try {
        const current = await getAdvice(base, token, date, controller.signal);
        if (controller.signal.aborted) return;
        setState(current);
        setLoading(false);
        if (
          uncertain.current &&
          current.job &&
          (current.job.id === id.current || ['pending', 'running'].includes(current.job.status))
        ) {
          uncertain.current = false;
          id.current = newPhotoRequestId();
          setError('');
        }
        if (current.job && ['pending', 'running'].includes(current.job.status))
          timer = setTimeout(refresh, 2000);
      } catch (e) {
        if (controller.signal.aborted) return;
        setLoading(false);
        if (e instanceof ApiError && e.status === 401) onExpired();
        else setReadError('Не удалось обновить рекомендации. Повторите проверку статуса.');
      }
    }
    void refresh();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [base, token, date, record?.updated_at, onExpired, attempt]);
  const active = !!state?.job && ['pending', 'running'].includes(state.job.status);
  const canRequest =
    enabled &&
    record?.meals.length &&
    record.statistics.norm &&
    !unsaved &&
    !active &&
    !loading &&
    !readError &&
    !locked &&
    !sending;
  async function generate() {
    if (!canRequest) return;
    const controller = new AbortController();
    upload.current = controller;
    setSending(true);
    onBusy(true);
    setError('');
    try {
      const job = await requestAdvice(base, token, date, id.current, controller.signal);
      if (controller.signal.aborted) return;
      setState((previous) => (previous ? { ...previous, job } : previous));
      uncertain.current = false;
      id.current = newPhotoRequestId();
    } catch (e) {
      if (controller.signal.aborted) return;
      if (e instanceof ApiError && e.status === 401) {
        onExpired();
        return;
      }
      uncertain.current = true;
      setError(e instanceof Error ? e.message : 'Не удалось запросить рекомендации.');
    } finally {
      onBusy(false);
      if (!controller.signal.aborted) {
        setSending(false);
        setAttempt((value) => value + 1);
      }
    }
  }
  const advice = state?.recommendation;
  const stale =
    !!advice &&
    (state.stale ||
      (record && state.created_at && Date.parse(record.updated_at) > Date.parse(state.created_at)));
  return (
    <section className="recommendations-section" aria-labelledby="recommendations-title">
      <h3 id="recommendations-title">Рекомендации на день</h3>
      <p className="field-hint">
        Советы по сохранённым данным: питанию, цели и активности. Они не заменяют консультацию
        врача.
      </p>
      {!record?.meals.length && (
        <p className="muted">Добавьте хотя бы одно блюдо, чтобы получить рекомендации.</p>
      )}
      {unsaved && (
        <p className="notice">
          Сохраните или отмените изменения показателей дня перед запросом рекомендаций.
        </p>
      )}
      {enabled === false && (
        <p className="notice">
          Новые рекомендации сейчас недоступны. Сохранённые советы можно читать.
        </p>
      )}
      {loading && <p role="status">Загружаем рекомендации…</p>}
      {[configError, readError, error].filter(Boolean).map((message, index) => (
        <p className="form-error" role="alert" key={index}>
          {message}
        </p>
      ))}
      <div className="form-actions">
        <button className="primary" disabled={!canRequest} onClick={() => void generate()}>
          {sending
            ? 'Отправляем запрос…'
            : advice
              ? 'Обновить рекомендации'
              : 'Получить рекомендации'}
        </button>
        <button
          className="secondary"
          disabled={locked || sending}
          onClick={() => setAttempt((value) => value + 1)}
        >
          Проверить рекомендации
        </button>
      </div>
      <div aria-live="polite">
        {active && (
          <p role="status">
            {state?.job?.status === 'pending' ? 'Рекомендации в очереди.' : 'Готовим рекомендации…'}{' '}
            Можно вернуться позже.
          </p>
        )}
        {active && state?.job && Date.now() - Date.parse(state.job.created_at) > 15000 && (
          <p className="field-hint">
            Подготовка занимает больше времени. Результат появится после завершения обработки.
          </p>
        )}
        {state?.job?.status === 'failed' && (
          <p className="field-error">
            Не удалось подготовить новые рекомендации. Сохранённые советы остаются доступны.
          </p>
        )}
      </div>
      {advice && (
        <div className="advice-content">
          <p className="meal-source">
            {state.fallback
              ? 'Базовые советы: ИИ был недоступен'
              : state.ai_generated
                ? 'Рекомендации ИИ'
                : 'Сохранённые рекомендации'}
          </p>
          {state.created_at && (
            <p className="field-hint">
              Контекст на{' '}
              <time dateTime={state.created_at}>
                {new Date(state.created_at).toLocaleString('ru-RU')}
              </time>
            </p>
          )}
          {stale && (
            <p className="notice" role="status">
              Данные дня, профиль или цель изменились. Эти рекомендации устарели — запросите
              обновление.
            </p>
          )}
          {active && (
            <p className="field-hint">
              Ниже — ранее сохранённые рекомендации. Новый результат ещё готовится.
            </p>
          )}
          {advice.summary && <p>{advice.summary}</p>}
          {advice.nutrition_advice.length > 0 && (
            <>
              <h4>Питание</h4>
              <ul>
                {advice.nutrition_advice.map((text, index) => (
                  <li key={index}>{text}</li>
                ))}
              </ul>
            </>
          )}
          {advice.activity_advice.length > 0 && (
            <>
              <h4>Активность</h4>
              <ul>
                {advice.activity_advice.map((text, index) => (
                  <li key={index}>{text}</li>
                ))}
              </ul>
            </>
          )}
          {advice.recipes.length > 0 && (
            <>
              <h4>Идеи блюд</h4>
              <p className="field-hint">
                КБЖУ ориентировочные. Просмотр рецепта не добавляет его в дневник.
              </p>
              {advice.recipes.map((recipe, index) => (
                <details className="recipe-card" key={index}>
                  <summary>{recipe.title}</summary>
                  {recipe.description && <p>{recipe.description}</p>}
                  <p>
                    {recipe.calories} ккал · Белки {recipe.protein} г · Жиры {recipe.fat} г ·
                    Углеводы {recipe.carbs} г
                  </p>
                  {recipe.ingredients.length > 0 && (
                    <>
                      <h5>Ингредиенты</h5>
                      <ul>
                        {recipe.ingredients.map((text, i) => (
                          <li key={i}>{text}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  {recipe.steps.length > 0 && (
                    <>
                      <h5>Приготовление</h5>
                      <ol>
                        {recipe.steps.map((text, i) => (
                          <li key={i}>{text}</li>
                        ))}
                      </ol>
                    </>
                  )}
                </details>
              ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}
