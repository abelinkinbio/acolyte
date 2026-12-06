import { imageKey, isImageId, statusKey, thumbKey } from "./ids";

export type ArtRecord = {
  id: string;
  prompt: string;
  style: string;
  model: string;
  created_at: string;
  requester: string;
  pinned: boolean;
  width: number;
  height: number;
  native_width: number;
  native_height: number;
  upscaled: boolean;
  status: "ready" | "pending" | "failed";
  error?: string;
};

export type StoredImage = {
  id: string;
  full: Uint8Array;
  thumb: Uint8Array;
  record: Omit<ArtRecord, "status" | "error">;
};

function metaString(meta: Record<string, string> | undefined, key: string): string {
  return meta?.[key] ?? "";
}

function metaNumber(meta: Record<string, string> | undefined, key: string): number {
  const value = Number(meta?.[key] ?? "");
  return Number.isFinite(value) ? value : 0;
}

export function recordFromMetadata(id: string, meta: Record<string, string> | undefined): ArtRecord {
  return {
    id,
    prompt: metaString(meta, "prompt"),
    style: metaString(meta, "style"),
    model: metaString(meta, "model"),
    created_at: metaString(meta, "created_at"),
    requester: metaString(meta, "requester"),
    pinned: metaString(meta, "pinned") === "1",
    width: metaNumber(meta, "width"),
    height: metaNumber(meta, "height"),
    native_width: metaNumber(meta, "native_width"),
    native_height: metaNumber(meta, "native_height"),
    upscaled: metaString(meta, "upscaled") === "1",
    status: "ready",
  };
}

function metadataOf(record: Omit<ArtRecord, "status" | "error" | "id">): Record<string, string> {
  return {
    prompt: record.prompt,
    style: record.style,
    model: record.model,
    created_at: record.created_at,
    requester: record.requester,
    pinned: record.pinned ? "1" : "0",
    width: String(record.width),
    height: String(record.height),
    native_width: String(record.native_width),
    native_height: String(record.native_height),
    upscaled: record.upscaled ? "1" : "0",
  };
}

export async function putImage(bucket: R2Bucket, image: StoredImage): Promise<void> {
  const meta = metadataOf(image.record);
  await bucket.put(imageKey(image.id), image.full, {
    httpMetadata: {
      contentType: "image/jpeg",
      cacheControl: "private, max-age=86400",
    },
    customMetadata: meta,
  });
  await bucket.put(thumbKey(image.id), image.thumb, {
    httpMetadata: {
      contentType: "image/jpeg",
      cacheControl: "private, max-age=86400",
    },
  });
}

export async function getImage(bucket: R2Bucket, id: string): Promise<R2ObjectBody | null> {
  if (!isImageId(id)) return null;
  return bucket.get(imageKey(id));
}

export async function getThumb(bucket: R2Bucket, id: string): Promise<R2ObjectBody | null> {
  if (!isImageId(id)) return null;
  return bucket.get(thumbKey(id));
}

export async function deleteImage(bucket: R2Bucket, id: string): Promise<boolean> {
  if (!isImageId(id)) return false;
  const head = await bucket.head(imageKey(id));
  if (!head) return false;
  await bucket.delete([imageKey(id), thumbKey(id), statusKey(id)]);
  return true;
}

export async function setPinned(bucket: R2Bucket, id: string, pinned: boolean): Promise<ArtRecord | null> {
  if (!isImageId(id)) return null;
  const object = await bucket.get(imageKey(id));
  if (!object) return null;
  const customMetadata = { ...object.customMetadata, pinned: pinned ? "1" : "0" };
  await bucket.put(imageKey(id), object.body, {
    httpMetadata: object.httpMetadata,
    customMetadata,
  });
  return recordFromMetadata(id, customMetadata);
}

export async function listImages(
  bucket: R2Bucket,
  limit: number,
  cursor?: string,
): Promise<{ items: ArtRecord[]; cursor?: string; hasMore: boolean }> {
  const listed = await bucket.list({
    prefix: "img/",
    limit,
    cursor: cursor || undefined,
    include: ["customMetadata"],
  });
  const items: ArtRecord[] = [];
  for (const object of listed.objects) {
    const id = object.key.slice("img/".length, -".jpg".length);
    if (!isImageId(id)) continue;
    items.push(recordFromMetadata(id, object.customMetadata));
  }
  return {
    items,
    cursor: listed.truncated ? listed.cursor : undefined,
    hasMore: listed.truncated,
  };
}

export type JobStatus = {
  id: string;
  status: "pending" | "failed" | "ready";
  prompt: string;
  style: string;
  requester: string;
  error?: string;
};

export async function putStatus(bucket: R2Bucket, status: JobStatus): Promise<void> {
  await bucket.put(statusKey(status.id), JSON.stringify(status), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function getStatus(bucket: R2Bucket, id: string): Promise<JobStatus | null> {
  if (!isImageId(id)) return null;
  const object = await bucket.get(statusKey(id));
  if (!object) return null;
  const parsed: unknown = await object.json();
  if (!parsed || typeof parsed !== "object") return null;
  return parsed as JobStatus;
}

export async function deleteStatus(bucket: R2Bucket, id: string): Promise<void> {
  if (!isImageId(id)) return;
  await bucket.delete(statusKey(id));
}
