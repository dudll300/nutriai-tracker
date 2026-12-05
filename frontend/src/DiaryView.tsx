import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiError } from './auth';
import { draftForDay, getDiary, newerRecord } from './diary';
import type { DailyRecord, DayDraft } from './diary';
import { monthDays, moveMonth } from './calendar';
import DayForm from './DayForm';
import PhotoAnalysis from './PhotoAnalysis';
import MealCard from './MealCard';
import DailyRecommendations from './DailyRecommendations';

export default function Diary({
  base,
  token,
  onBusy,
  onExpired,
  summary,
}: {
  base: string;
  token: string;
  onBusy: (busy: boolean) => void;
  onExpired: () => void;
  summary: ReactNode;
}) {
  const [records, setRecords] = useState<DailyRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [today, setToday] = useState('');
  const [timezone, setTimezone] = useState('');
  const [selected, setSelected] = useState('');
  const [month, setMonth] = useState('');
  const [drafts, setDrafts] = useState<Record<string, DayDraft>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    getDiary(base, token, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setRecords(data.records);
          setToday(data.today);
          setTimezone(data.timezone);
          setSelected((current) => current || data.today);
          setMonth((current) => current || data.today.slice(0, 7));
          setLoading(false);
        }
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof ApiError && failure.status === 401) {
          onExpired();
          return;
        }
        setError(failure instanceof Error ? failure.message : 'Не удалось загрузить дневник.');
        setLoading(false);
      });
    return () => controller.abort();
  }, [base, token, attempt, onExpired]);
  const record = records.find((item) => item.date === selected);
  const monthLabel = new Date(`${month}-01T12:00:00`).toLocaleDateString('ru-RU', {
    month: 'long',
    year: 'numeric',
  });
  const receiveRecord = useCallback((record: DailyRecord) => {
    setRecords((previous) => {
      const latest = newerRecord(
        previous.find((item) => item.date === record.date),
        record,
      );
      return [...previous.filter((item) => item.date !== record.date), latest].sort((a, b) =>
        b.date.localeCompare(a.date),
      );
    });
  }, []);
  function saved(record: DailyRecord) {
    receiveRecord(record);
    setDrafts((previous) => {
      const copy = { ...previous };
      delete copy[record.date];
      return copy;
    });
    setNotice(
      'Данные за ' +
        new Date(record.date + 'T12:00:00').toLocaleDateString('ru-RU', {
          day: 'numeric',
          month: 'long',
        }) +
        ' сохранены.',
    );
    requestAnimationFrame(() => document.getElementById('selected-day')?.focus());
  }
  function dayBusy(value: boolean) {
    setBusy(value);
    onBusy(value);
  }
  return (
    <main className="dashboard">
      <div className="dashboard-heading">
        <div>
          <p className="eyebrow">День за днём</p>
          <h1>Ваш дневник</h1>
        </div>
        <div className="diary-actions">
          <button
            className="secondary"
            disabled={busy || loading}
            onClick={() => setAttempt(attempt + 1)}
          >
            Обновить календарь
          </button>
          <button
            className="secondary"
            disabled={busy || loading}
            onClick={() => {
              setMonth(today.slice(0, 7));
              setSelected(today);
              setNotice('');
            }}
          >
            Сегодня
          </button>
        </div>
      </div>
      {summary}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {loading ? (
        <p className="status-card" role="status">
          Загружаем ваш дневник…
        </p>
      ) : error ? (
        <div className="status-card" role="alert">
          <p>{error}</p>
          <button className="secondary" onClick={() => setAttempt(attempt + 1)}>
            Попробовать снова
          </button>
        </div>
      ) : (
        <div className="diary-layout">
          <section className="calendar-card" aria-label="Календарь дневника">
            <div className="calendar-heading">
              <h2>{monthLabel}</h2>
              <div>
                <button
                  className="icon-button"
                  aria-label="Предыдущий месяц"
                  disabled={busy}
                  onClick={() => setMonth(moveMonth(month, -1))}
                >
                  ‹
                </button>
                <button
                  className="icon-button"
                  aria-label="Следующий месяц"
                  disabled={busy || month >= today.slice(0, 7)}
                  onClick={() => setMonth(moveMonth(month, 1))}
                >
                  ›
                </button>
              </div>
            </div>
            <div className="calendar-week" aria-hidden="true">
              {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map((day) => (
                <span key={day}>{day}</span>
              ))}
            </div>
            <div className="calendar-grid">
              {monthDays(month).map((day, index) =>
                day ? (
                  <button
                    key={day}
                    className={`calendar-day${selected === day ? ' selected' : ''}${day === today ? ' today' : ''}${records.some((item) => item.date === day) ? ' recorded' : ''}`}
                    disabled={busy || day > today}
                    onClick={() => {
                      setSelected(day);
                      setNotice('');
                    }}
                    aria-pressed={selected === day}
                    aria-label={`${new Date(`${day}T12:00:00`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })}${records.some((item) => item.date === day) ? ', есть запись' : ''}`}
                    aria-current={day === today ? 'date' : undefined}
                  >
                    {Number(day.slice(-2))}
                    <span className="record-dot" aria-hidden="true" />
                  </button>
                ) : (
                  <span key={`empty-${index}`} />
                ),
              )}
            </div>
            <p className="calendar-caption">
              <span aria-hidden="true" />
              Дни с записями отмечены точкой
            </p>
            <p className="field-hint">Часовой пояс календаря: {timezone}</p>
          </section>
          <section className="day-card" aria-labelledby="selected-day">
            <p className="eyebrow">{selected === today ? 'Сегодня' : 'Выбранный день'}</p>
            <h2 id="selected-day" tabIndex={-1}>
              {new Date(`${selected}T12:00:00`).toLocaleDateString('ru-RU', {
                day: 'numeric',
                month: 'long',
              })}
            </h2>
            {record ? (
              <>
                <div className="calorie-total">
                  <strong>{Math.round(record.statistics.consumed.calories)}</strong>
                  <span>ккал за день</span>
                </div>
                <dl className="day-values">
                  <div>
                    <dt>Шаги</dt>
                    <dd>{record.steps ?? '—'}</dd>
                  </div>
                  <div>
                    <dt>Вес</dt>
                    <dd>{record.weight_kg !== null ? `${record.weight_kg} кг` : '—'}</dd>
                  </div>
                  <div>
                    <dt>Средний пульс</dt>
                    <dd>{record.pulse_avg ?? '—'}</dd>
                  </div>
                </dl>
                <dl className="day-values pulse-values">
                  <div>
                    <dt>Минимальный пульс</dt>
                    <dd>{record.pulse_min ?? '—'}</dd>
                  </div>
                  <div>
                    <dt>Максимальный пульс</dt>
                    <dd>{record.pulse_max ?? '—'}</dd>
                  </div>
                </dl>
                <table className="day-balance">
                  <caption>КБЖУ выбранного дня</caption>
                  <thead>
                    <tr>
                      <th>Показатель</th>
                      <th>Факт</th>
                      <th>Норма</th>
                      <th>Остаток</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(
                      [
                        ['calories', 'ккал'],
                        ['protein', 'Белки, г'],
                        ['fat', 'Жиры, г'],
                        ['carbs', 'Углеводы, г'],
                      ] as const
                    ).map(([key, label]) => (
                      <tr key={key}>
                        <th scope="row">{label}</th>
                        <td>{Math.round(record.statistics.consumed[key])}</td>
                        <td>
                          {record.statistics.norm ? Math.round(record.statistics.norm[key]) : '—'}
                        </td>
                        <td>
                          {record.statistics.balance
                            ? Math.round(record.statistics.balance[key])
                            : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="field-hint">Отрицательный остаток означает превышение нормы.</p>
                <h3>Приёмы пищи</h3>
                {record.meals.length ? (
                  <ul className="meal-list">
                    {record.meals.map((meal) => (
                      <MealCard
                        key={`${selected}:${meal.id}`}
                        meal={meal}
                        date={selected}
                        base={base}
                        token={token}
                        locked={busy}
                        onBusy={dayBusy}
                        onSaved={receiveRecord}
                        onExpired={onExpired}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="muted">Приёмов пищи пока нет.</p>
                )}
                {record.wellbeing && <p className="wellbeing">{record.wellbeing}</p>}
              </>
            ) : (
              <div className="empty-day">
                <span aria-hidden="true">◌</span>
                <p>В этот день записей пока нет.</p>
                <p className="muted">Добавьте известные показатели этого дня.</p>
              </div>
            )}
            {drafts[selected] ? (
              <DayForm
                key={`day-form:${selected}`}
                base={base}
                token={token}
                date={selected}
                today={today}
                record={record}
                draft={drafts[selected]}
                onDraft={(draft) => setDrafts((previous) => ({ ...previous, [selected]: draft }))}
                onSaved={saved}
                onCancel={() =>
                  setDrafts((previous) => {
                    const copy = { ...previous };
                    delete copy[selected];
                    return copy;
                  })
                }
                onBusy={dayBusy}
                onExpired={onExpired}
                locked={busy}
              />
            ) : (
              <button
                className="primary"
                disabled={busy}
                onClick={() => {
                  setNotice('');
                  setDrafts((previous) => ({ ...previous, [selected]: draftForDay(record) }));
                }}
              >
                {record ? 'Редактировать день' : 'Заполнить день'}
              </button>
            )}
            <DailyRecommendations
              key={`recommendations:${selected}`}
              base={base} token={token} date={selected} record={record} locked={busy}
              unsaved={!!drafts[selected] && JSON.stringify(drafts[selected]) !== JSON.stringify(draftForDay(record))}
              onBusy={dayBusy} onExpired={onExpired}
            />
            <PhotoAnalysis
              key={`photo-analysis:${selected}`}
              base={base}
              token={token}
              date={selected}
              locked={busy}
              unsaved={
                !!drafts[selected] &&
                JSON.stringify(drafts[selected]) !== JSON.stringify(draftForDay(record))
              }
              onBusy={dayBusy}
              onRecord={receiveRecord}
              onExpired={onExpired}
            />
          </section>
        </div>
      )}
    </main>
  );
}
