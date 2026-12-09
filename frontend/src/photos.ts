import { ApiError, requestJson } from './auth.ts';
import { parseRecord } from './diary.ts';
import type { DailyRecord } from './diary.ts';
export const mealTypes = [
  { value: 'breakfast', label: 'Завтрак' },
  { value: 'lunch', label: 'Обед' },
  { value: 'dinner', label: 'Ужин' },
  { value: 'snack', label: 'Перекус' },
] as const;
export type MealType = (typeof mealTypes)[number]['value'];
export type PhotoConfig = {
  enabled: boolean;
  max_files: number;
  max_bytes: number;
  formats: string[];
};
export type PhotoJob = {
  id: string;
  kind: 'photos';
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  error: string | null;
  meal_type: MealType;
  created_at: string;
  finished_at: string | null;
  photos: { id: string; url: string }[];
};
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const isActivePhotoJob = (job: PhotoJob) =>
  job.status === 'pending' || job.status === 'running';
export function parseJob(value: unknown): PhotoJob {
  if (
    !object(value) ||
    typeof value.id !== 'string' ||
    !uuid.test(value.id) ||
    value.kind !== 'photos' ||
    !['pending', 'running', 'succeeded', 'failed', 'cancelled'].includes(String(value.status)) ||
    !mealTypes.some((item) => item.value === value.meal_type) ||
    !(value.error === null || typeof value.error === 'string') ||
    typeof value.created_at !== 'string' ||
    !Number.isFinite(Date.parse(value.created_at)) ||
    !(value.finished_at === null || typeof value.finished_at === 'string') ||
    !Array.isArray(value.photos) ||
    !value.photos.every(
      (photo) =>
        object(photo) &&
        typeof photo.id === 'string' &&
        uuid.test(photo.id) &&
        photo.url === '/photos/' + photo.id,
    )
  )
    throw new ApiError('Не удалось прочитать состояние анализа.', 0);
  return value as PhotoJob;
}
export async function getPhotoConfig(
  base: string,
  token: string,
  signal?: AbortSignal,
): Promise<PhotoConfig> {
  const data = await requestJson(base, '/ai/config', {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (
    !object(data) ||
    typeof data.enabled !== 'boolean' ||
    typeof data.max_files !== 'number' ||
    !Number.isInteger(data.max_files) ||
    data.max_files < 1 ||
    data.max_files > 5 ||
    typeof data.max_bytes !== 'number' ||
    data.max_bytes <= 0 ||
    !Array.isArray(data.formats) ||
    !data.formats.every((value) => typeof value === 'string')
  )
    throw new ApiError('Не удалось загрузить условия отправки фото.', 0);
  return data as PhotoConfig;
}
export function validateFiles(
  files: Pick<File, 'name' | 'size' | 'type'>[],
  config: PhotoConfig,
): string | null {
  if (files.length < 1 || files.length > config.max_files)
    return `Выберите от 1 до ${config.max_files} фото.`;
  for (const file of files) {
    if (file.size === 0) return 'Пустой файл нельзя отправить.';
    if (file.size > config.max_bytes)
      return `Каждое фото должно быть не больше ${Math.round(config.max_bytes / 1024 / 1024)} МБ.`;
    if (file.type ? !config.formats.includes(file.type) : !/\.(jpe?g|png|webp)$/i.test(file.name))
      return 'Поддерживаются только JPEG, PNG и WEBP.';
  }
  return null;
}
export async function listJobs(
  base: string,
  token: string,
  date: string,
  signal?: AbortSignal,
): Promise<PhotoJob[]> {
  const data = await requestJson(base, `/daily-records/${date}/analysis-jobs`, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!object(data) || data.date !== date || !Array.isArray(data.jobs))
    throw new ApiError('Не удалось загрузить анализы выбранного дня.', 0);
  return data.jobs.map(parseJob);
}
export async function getJob(
  base: string,
  token: string,
  id: string,
  date: string,
  signal?: AbortSignal,
): Promise<{ job: PhotoJob; day: DailyRecord }> {
  const data = await requestJson(base, '/analysis-jobs/' + id, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  const job = parseJob(data);
  if (job.id !== id || !object(data)) throw new ApiError('Получен результат другого анализа.', 0);
  const day = parseRecord(data.day);
  if (day.date !== date) throw new ApiError('Получен результат другой даты.', 0);
  return { job, day };
}
export async function cancelPhotoJob(
  base: string,
  token: string,
  id: string,
  signal?: AbortSignal,
): Promise<PhotoJob> {
  const job = parseJob(
    await requestJson(base, `/analysis-jobs/${id}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal,
    }),
  );
  if (job.id !== id || isActivePhotoJob(job))
    throw new ApiError('Не удалось подтвердить отмену анализа.', 0);
  return job;
}
export async function sendPhotos(
  base: string,
  token: string,
  date: string,
  files: File[],
  mealType: MealType,
  requestId: string,
  signal?: AbortSignal,
): Promise<PhotoJob> {
  const body = new FormData();
  for (const file of files) body.append('files', file);
  body.append('meal_type', mealType);
  body.append('request_id', requestId);
  try {
    const result = parseJob(
      await requestJson(base, `/daily-records/${date}/analyze-photo`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body,
        signal,
      }),
    );
    if (result.id !== requestId)
      throw new ApiError('Не удалось подтвердить отправку этого пакета.', 0);
    return result;
  } catch (error) {
    if (error instanceof ApiError) {
      const messages: Record<number, string> = {
        400: 'Не удалось открыть фото. Выберите корректное изображение.',
        413: 'Фото превышает допустимый размер или разрешение.',
        415: 'Поддерживаются только JPEG, PNG и WEBP.',
        422: 'Проверьте количество, формат фото и тип приёма пищи.',
        409: 'Эта отправка уже связана с другим пакетом фото.',
        503: 'Анализ сейчас недоступен. Проверьте состояние отправки и попробуйте позже.',
      };
      if (messages[error.status]) throw new ApiError(messages[error.status]!, error.status);
    }
    throw error;
  }
}
export async function loadPrivatePhoto(
  base: string,
  token: string,
  url: string,
  signal: AbortSignal,
): Promise<Blob> {
  if (!/^\/photos\/[a-f0-9-]{36}$/i.test(url)) throw new ApiError('Некорректный адрес фото.', 0);
  const response = await fetch(base.replace(/\/+$/, '') + url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    cache: 'no-store',
  });
  if (!response.ok) throw new ApiError('Не удалось загрузить фото.', response.status);
  const blob = await response.blob();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(blob.type))
    throw new ApiError('Сервер вернул неверный формат фото.', 0);
  return blob;
}

export function newPhotoRequestId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
