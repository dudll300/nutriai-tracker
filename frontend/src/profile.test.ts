import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import {
  getGoal,
  getProfile,
  isComplete,
  parseProfile,
  updateGoal,
  updateProfile,
  validateProfile,
} from './profile.ts';
import type { ProfileDraft } from './profile.ts';
afterEach(() => mock.restoreAll());
const valid: ProfileDraft = {
  age: '21',
  height_cm: '178',
  weight_kg: '72.5',
  lifestyle: 'moderate',
};
const profile = { age: 21, height_cm: 178, weight_kg: 72.5, lifestyle: 'moderate' };
const norm = { calories: 2200, protein: 145, fat: 60, carbs: 270, estimated: true };

test('рост и вес с десятичной запятой уходят в API числами', () => {
  assert.deepEqual(validateProfile({ ...valid, height_cm: '178,5', weight_kg: '72,5' }), {
    value: { age: 21, height_cm: 178.5, weight_kg: 72.5, lifestyle: 'moderate' },
    errors: {},
  });
});
for (const field of ['age', 'height_cm', 'weight_kg', 'lifestyle'] as const) {
  test(`пустое поле ${field} отклоняется без подстановки нуля`, () => {
    const result = validateProfile({ ...valid, [field]: '' });
    assert.equal(result.value, null);
    assert(result.errors[field]);
  });
}

test('границы согласованных диапазонов включены', () => {
  assert(validateProfile({ ...valid, age: '1', height_cm: '50', weight_kg: '20' }).value);
  assert(validateProfile({ ...valid, age: '120', height_cm: '250', weight_kg: '300' }).value);
});

test('UT-06: дробный возраст отклоняется без округления', () => {
  const result = validateProfile({ ...valid, age: '21.5' });

  assert.equal(result.value, null);
  assert.equal(result.errors.age, 'Возраст должен быть целым числом.');
});

test('неположительные и выходящие за диапазон значения не принимаются', () => {
  for (const [field, value] of [
    ['age', '0'],
    ['age', '121'],
    ['height_cm', '49.9'],
    ['height_cm', '250.1'],
    ['weight_kg', '-1'],
    ['weight_kg', '19.9'],
    ['weight_kg', '300.1'],
    ['weight_kg', 'NaN'],
    ['height_cm', 'Infinity'],
    ['height_cm', '1e2'],
    ['age', 'abc'],
  ]) {
    assert.equal(validateProfile({ ...valid, [field]: value }).value, null, `${field}=${value}`);
  }
});

test('неполный профиль не пропускает первичное заполнение', () => {
  assert.equal(
    isComplete({ age: 21, height_cm: null, weight_kg: 72.5, lifestyle: 'moderate' }),
    false,
  );
  assert.equal(
    isComplete({ age: 21, height_cm: 178, weight_kg: 72.5, lifestyle: 'moderate' }),
    true,
  );
});

test('профиль и расчёт читаются с сервера без клиентской формулы', async () => {
  mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.equal(url, 'https://api.example/profile');
    assert.equal((init!.headers as Record<string, string>).Authorization, 'Bearer token');
    return Response.json({ profile, norm });
  });
  assert.deepEqual(await getProfile('https://api.example', 'token'), { profile, norm });
});

test('сохранение отправляет все четыре поля и получает подтверждённые значения', async () => {
  mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    assert.equal(init!.method, 'PUT');
    assert.deepEqual(JSON.parse(init!.body as string), profile);
    return Response.json({ profile, norm });
  });
  const value = validateProfile(valid).value!;
  assert.deepEqual(await updateProfile('https://api.example', 'token', value), { profile, norm });
});

test('запрет доступа и сбой сохранения не выдаются за успех', async () => {
  const denied = mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }));
  await assert.rejects(
    getProfile('https://api.example', 'expired'),
    (error) => (error as { status: number }).status === 401,
  );
  denied.mock.restore();
  mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  await assert.rejects(
    updateProfile('https://api.example', 'token', validateProfile(valid).value!),
    /временно недоступен/,
  );
});

test('известная цель сохраняется отдельно, отсутствие цели сохраняет шаг выбора', async () => {
  const empty = mock.method(globalThis, 'fetch', async () => Response.json({ active_goal: null }));
  assert.equal(await getGoal('https://api.example', 'token'), null);
  empty.mock.restore();
  mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.equal(url, 'https://api.example/goals');
    assert.equal(init!.method, 'POST');
    assert.deepEqual(JSON.parse(init!.body as string), { goal_type: 'lose_weight' });
    return Response.json({ id: 12, goal_type: 'lose_weight' });
  });
  assert.deepEqual(await updateGoal('https://api.example', 'token', 'lose_weight'), {
    id: 12,
    goal_type: 'lose_weight',
  });
});

test('некорректные ответы сервера не превращаются в готовый профиль или цель', async () => {
  for (const data of [
    {},
    { profile: { ...profile, age: '21' }, norm },
    { profile: { ...profile, lifestyle: 'unknown' }, norm },
    { profile, norm: { ...norm, calories: -1 } },
  ]) {
    assert.throws(() => parseProfile(data));
  }
  mock.method(globalThis, 'fetch', async () =>
    Response.json({ active_goal: { id: 1, goal_type: 'unknown' } }),
  );
  await assert.rejects(getGoal('https://api.example', 'token'), /прочитать цель/);
});
