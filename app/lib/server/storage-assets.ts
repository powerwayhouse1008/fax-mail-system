import { createHash } from "crypto";
import { supabaseRestRequest } from "./supabase-rest";
import { readUsers } from "./user-store";

const DEFAULT_BUCKET = "fax-assets";
const LIST_LIMIT = 1000;
const MAX_CLEANUP_ROUNDS = 5;

// Files here are only needed until the fax is sent, by this server or by the
// desktop agent, which downloads them from its queue later.
export const TEMP_DOCUMENT_FOLDER = "temp-documents";
const TEMP_DOCUMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FINISHED_JOB_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

export type StorageConfig = { supabaseUrl: string; serviceRoleKey: string; bucket: string };

export function getStorageConfig(): StorageConfig {
  const rawSupabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;

  if (!rawSupabaseUrl || !serviceRoleKey) {
    throw new Error(
      "Missing Supabase environment variables. Set SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY).",
    );
  }

  const supabaseUrl = rawSupabaseUrl.trim().replace(/^"|"$/g, "").replace(/\/$/, "");
  if (!/^https?:\/\//i.test(supabaseUrl)) {
    throw new Error("SUPABASE_URL は http:// または https:// で始まる必要があります。");
  }

  const bucket = (process.env.SUPABASE_STORAGE_BUCKET || DEFAULT_BUCKET)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return { supabaseUrl, serviceRoleKey: serviceRoleKey.trim(), bucket: bucket || DEFAULT_BUCKET };
}

export const safeSegment = (value: string) =>
  value.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60) || "unknown";

// safeSegment() is lossy ("田中" and "佐藤" both become "--"), so the hash is
// what keeps one account from ever deleting another account's card.
export const getCardFolder = (accountKey: string) => {
  const hash = createHash("sha256").update(accountKey).digest("hex").slice(0, 16);
  return `accounts/${hash}/cards`;
};

async function storageRequest(config: StorageConfig, method: string, path: string, body: unknown) {
  const response = await fetch(`${config.supabaseUrl}/storage/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.serviceRoleKey}`,
      apikey: config.serviceRoleKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Supabase Storage request failed (${response.status}): ${await response.text()}`);
  }
  return response.json();
}

const deleteObjects = (config: StorageConfig, paths: string[]) =>
  storageRequest(config, "DELETE", `/object/${config.bucket}`, { prefixes: paths });

const toObjectPath = (config: StorageConfig, url: unknown) => {
  const publicPrefix = `${config.supabaseUrl}/storage/v1/object/public/${config.bucket}/`;
  return typeof url === "string" && url.trim().startsWith(publicPrefix)
    ? url.trim().slice(publicPrefix.length)
    : null;
};

async function getJobDocumentPaths(config: StorageConfig, filter: string) {
  const jobs = await supabaseRestRequest<{ document_url: string }[]>(
    `/desktop_fax_jobs?select=document_url&document_url=not.is.null&${filter}`,
  );
  return new Set(jobs.map((job) => toObjectPath(config, job.document_url)));
}

const getQueuedDocumentPaths = (config: StorageConfig) =>
  getJobDocumentPaths(config, "status=in.(pending,processing)");

// Object names start with their upload time: `${Date.now()}-${uuid}.ext`.
async function deleteMatchingObjects(
  config: StorageConfig,
  folder: string,
  shouldDelete: (path: string, uploadedAt: number) => boolean,
) {
  for (let round = 0; round < MAX_CLEANUP_ROUNDS; round += 1) {
    const entries = (await storageRequest(config, "POST", `/object/list/${config.bucket}`, {
      prefix: folder,
      limit: LIST_LIMIT,
      offset: 0,
      sortBy: { column: "name", order: "asc" },
    })) as { name: string; id: string | null }[];

    const paths = entries
      .filter((entry) => {
        const uploadedAt = Number(entry.name.match(/^(\d{13})-/)?.[1]);
        return entry.id && uploadedAt > 0 && shouldDelete(`${folder}/${entry.name}`, uploadedAt);
      })
      .map((entry) => `${folder}/${entry.name}`);

    if (paths.length === 0) return;
    await deleteObjects(config, paths);
    if (entries.length < LIST_LIMIT) return;
  }
}

// Folder used before cards were stored per account. Skipped when the folder
// could also belong to somebody else.
async function getLegacyCardFolder(username: string) {
  const segment = safeSegment(username);
  if (segment === "guest" || segment === "unknown") return null;
  const users = await readUsers();
  const isShared = users.some(
    (user) => user.username !== username && safeSegment(user.username) === segment,
  );
  return isShared ? null : `${segment}/fax/cards`;
}

/**
 * Keeps only the card uploaded at `uploadedAt` (or later) for this account.
 * A card that a queued desktop fax still needs is left for the next upload.
 */
export async function deletePreviousCards(
  config: StorageConfig,
  cardFolder: string,
  uploadedAt: number,
  legacyUsername: string | null,
) {
  const queued = await getQueuedDocumentPaths(config);
  const isPrevious = (path: string, time: number) => time < uploadedAt && !queued.has(path);

  await deleteMatchingObjects(config, cardFolder, isPrevious);
  if (legacyUsername) {
    const legacyFolder = await getLegacyCardFolder(legacyUsername);
    if (legacyFolder) await deleteMatchingObjects(config, legacyFolder, isPrevious);
  }
}

/**
 * Removes documents whose desktop fax jobs are all finished, and documents
 * older than a day that no queued job needs. Never throws.
 */
export async function deleteFinishedTempDocuments() {
  try {
    const config = getStorageConfig();
    const now = Date.now();
    const since = new Date(now - FINISHED_JOB_LOOKBACK_MS).toISOString();
    // Queued jobs are read last, so a job created meanwhile still protects its file.
    const finished = await getJobDocumentPaths(
      config,
      `status=in.(sent,failed)&completed_at=gte.${since}`,
    );
    const queued = await getQueuedDocumentPaths(config);

    await deleteMatchingObjects(
      config,
      TEMP_DOCUMENT_FOLDER,
      (path, uploadedAt) =>
        !queued.has(path) && (finished.has(path) || uploadedAt < now - TEMP_DOCUMENT_MAX_AGE_MS),
    );
  } catch (error) {
    console.error("[storage] Failed to delete finished documents", error);
  }
}

/** Removes temporary documents once the server has read them. Never throws. */
export async function deleteTempDocumentsByUrl(urls: unknown[]) {
  try {
    if (!urls.some(Boolean)) return;
    const config = getStorageConfig();
    const paths = urls
      .map((url) => toObjectPath(config, url))
      .filter((path): path is string => Boolean(path && /^temp-documents\/[^/?#]+$/.test(path)));
    if (paths.length > 0) await deleteObjects(config, paths);
  } catch (error) {
    console.error("[storage] Failed to delete sent documents", error);
  }
}
