const MAX_MS = 9_999_999_999_999;

export function newImageId(now = Date.now(), rand?: string): string {
  const clamped = Math.min(Math.max(0, now), MAX_MS);
  const inverted = (MAX_MS - clamped).toString().padStart(13, "0");
  const suffix = (rand ?? crypto.randomUUID().replaceAll("-", "")).slice(0, 12).toLowerCase();
  return `${inverted}-${suffix}`;
}

export const IMAGE_ID = /^[0-9]{13}-[a-f0-9]{12}$/;

export function isImageId(value: string): boolean {
  return IMAGE_ID.test(value);
}

export function imageKey(id: string): string {
  return `img/${id}.jpg`;
}

export function thumbKey(id: string): string {
  return `thumb/${id}.jpg`;
}

export function statusKey(id: string): string {
  return `status/${id}.json`;
}
