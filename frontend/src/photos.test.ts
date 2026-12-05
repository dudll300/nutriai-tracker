import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import {
  cancelPhotoJob,
  getJob,
  getPhotoConfig,
  listJobs,
  loadPrivatePhoto,
  parseJob,
  sendPhotos,
  validateFiles,
} from './photos.ts';
import { newerRecord, parseRecord } from './diary.ts';
afterEach(() => mock.restoreAll());
const id = '11111111-1111-4111-8111-111111111111',
  photo = '22222222-2222-4222-8222-222222222222';
const config = {
  enabled: true,
  max_files: 5,
  max_bytes: 10 * 1024 * 1024,
  formats: ['image/jpeg', 'image/png', 'image/webp'],
};
const job = {
  id,
  kind: 'photos',
  status: 'pending',
  error: null,
  meal_type: 'lunch',
  created_at: '2026-11-11T10:00:00+00:00',
  finished_at: null,
  photos: [{ id: photo, url: '/photos/' + photo }],
};
const day = {
  id: 1,
  date: '2026-11-11',
  updated_at: '2026-11-11T10:00:00+00:00',
  weight_kg: null,
  steps: 0,
  pulse_min: null,
  pulse_avg: null,
  pulse_max: null,
  wellbeing: null,
  meals: [],
  statistics: {
    consumed: { calories: 0, protein: 0, fat: 0, carbs: 0 },
    norm: null,
    balance: null,
  },
};
const file = { name: 'food.png', size: 10, type: 'image/png' };
test('принимает 1–5 фото; запрещает пустой пакет и шестой файл', () => {
  assert.equal(validateFiles([file], config), null);
  assert.equal(validateFiles(Array(5).fill(file), config), null);
  assert.match(validateFiles([], config)!, /от 1 до 5/);
  assert.match(validateFiles(Array(6).fill(file), config)!, /от 1 до 5/);
});
test('отклоняет пустой, слишком большой и неподдерживаемый файл', () => {
  assert(validateFiles([{ ...file, size: 0 }], config));
  assert(validateFiles([{ ...file, size: config.max_bytes + 1 }], config));
  assert(validateFiles([{ ...file, name: 'video.jpg', type: 'image/gif' }], config));
  assert(validateFiles([{ ...file, name: 'file.gif', type: '' }], config));
  assert.equal(validateFiles([{ ...file, name: 'camera', type: 'image/jpeg' }], config), null);
  assert.equal(validateFiles([{ ...file, name: 'food.webp', type: '' }], config), null);
});
test('отправка использует multipart без ручного Content-Type и один request_id при повторе', async () => {
  let calls = 0;
  mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.equal(url, 'https://api.example/daily-records/2026-11-11/analyze-photo');
    assert.equal(init!.method, 'POST');
    assert.equal((init!.headers as Record<string, string>).Authorization, 'Bearer token');
    assert.equal((init!.headers as Record<string, string>)['Content-Type'], undefined);
    const body = init!.body as FormData;
    assert.equal(body.get('request_id'), id);
    assert.equal(body.get('meal_type'), 'lunch');
    assert.equal(body.getAll('files').length, 2);
    calls++;
    return Response.json(job);
  });
  const images = [
    new File(['image'], 'food.png', { type: 'image/png' }),
    new File(['image2'], 'food2.png', { type: 'image/png' }),
  ];
  await sendPhotos('https://api.example', 'token', day.date, images, 'lunch', id);
  await sendPhotos('https://api.example', 'token', day.date, images, 'lunch', id);
  assert.equal(calls, 2);
});
test('не принимает ответ другого запроса или фото на стороннем домене', async () => {
  assert.throws(() =>
    parseJob({ ...job, photos: [{ id: photo, url: 'https://evil.example/' + photo }] }),
  );
  mock.method(globalThis, 'fetch', async () => Response.json({ ...job, id: photo }));
  await assert.rejects(
    sendPhotos('https://api.example', 'token', day.date, [], 'lunch', id),
    /подтвердить/,
  );
});
test('история и детальный результат привязаны к выбранному дню', async () => {
  const listing = mock.method(globalThis, 'fetch', async () =>
    Response.json({ date: day.date, jobs: [job] }),
  );
  assert.deepEqual(await listJobs('https://api.example', 'token', day.date), [job]);
  listing.mock.restore();
  mock.method(globalThis, 'fetch', async () => Response.json({ ...job, day }));
  assert.deepEqual((await getJob('https://api.example', 'token', id, day.date)).day, day);
  await assert.rejects(getJob('https://api.example', 'token', id, '2026-11-10'), /другой даты/);
});
test('плохой формат статуса не считается завершённым анализом', () => {
  assert.throws(() => parseJob({ ...job, status: 'unknown' }));
  assert.throws(() => parseJob({ ...job, kind: 'recommendations' }));
});
test('отмена принимает подтверждённый или уже конечный статус той же фотозадачи', async () => {
  let result = { ...job, status: 'cancelled' };
  mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.equal(url, `https://api.example/analysis-jobs/${id}/cancel`);
    assert.equal(init?.method, 'POST');
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer token');
    return Response.json(result);
  });
  assert.equal((await cancelPhotoJob('https://api.example', 'token', id)).status, 'cancelled');
  result = { ...job, status: 'succeeded' };
  assert.equal((await cancelPhotoJob('https://api.example', 'token', id)).status, 'succeeded');
  result = job;
  await assert.rejects(cancelPhotoJob('https://api.example', 'token', id), /подтвердить отмену/);
  result = { ...job, id: photo, status: 'cancelled' };
  await assert.rejects(cancelPhotoJob('https://api.example', 'token', id), /подтвердить отмену/);
});
test('конфигурация не требует раскрывать ключ или модель', async () => {
  mock.method(globalThis, 'fetch', async () => Response.json(config));
  assert.deepEqual(await getPhotoConfig('https://api.example', 'token'), config);
});
test('фото загружается с авторизацией, сторонний адрес не получает токен', async () => {
  let calls = 0;
  mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    calls++;
    assert.equal(url, 'https://api.example/photos/' + photo);
    assert.equal((init!.headers as Record<string, string>).Authorization, 'Bearer token');
    return new Response(new Blob(['image'], { type: 'image/png' }));
  });
  assert.equal(
    (
      await loadPrivatePhoto(
        'https://api.example',
        'token',
        '/photos/' + photo,
        new AbortController().signal,
      )
    ).type,
    'image/png',
  );
  await assert.rejects(
    loadPrivatePhoto(
      'https://api.example',
      'token',
      'https://evil.example/photo',
      new AbortController().signal,
    ),
  );
  assert.equal(calls, 1);
});
test('поздний ответ анализа не перезаписывает более свежую правку дня', () => {
  const old = parseRecord(day),
    fresh = parseRecord({ ...day, steps: 5000, updated_at: '2026-11-11T10:01:00+00:00' });
  assert.equal(newerRecord(fresh, old).steps, 5000);
  assert.equal(newerRecord(old, fresh).steps, 5000);
});
