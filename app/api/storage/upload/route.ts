import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { auth } from "../../../../auth";
import { AUTH_COOKIE_NAME } from "../../../lib/auth";
import { verifySessionToken } from "../../../lib/server/session";
import {
  TEMP_DOCUMENT_FOLDER,
  deleteFinishedTempDocuments,
  deletePreviousCards,
  getCardFolder,
  getStorageConfig,
  safeSegment,
  type StorageConfig,
} from "../../../lib/server/storage-assets";

// The account is taken from the session, never from the request, because
// uploading a card deletes that account's previous one.
async function getAccount(request: NextRequest) {
  const session = await auth();
  const microsoftId = session?.user?.email || session?.user?.name;
  if (microsoftId) {
    return { key: `microsoft:${microsoftId.toLowerCase()}`, legacyUsername: null };
  }

  const legacySession = verifySessionToken(request.cookies.get(AUTH_COOKIE_NAME)?.value);
  if (!legacySession) return null;
  return { key: `user:${legacySession.username}`, legacyUsername: legacySession.username };
}

export async function POST(request: NextRequest) {
  const account = await getAccount(request);
  if (!account) {
    return NextResponse.json(
      { error: "ログインの有効期限が切れました。再度ログインしてください。" },
      { status: 401 },
    );
  }

  let formData: FormData;

  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: "フォームデータの解析に失敗しました。" }, { status: 400 });
  }

 const fileEntry = formData.get("file");
  if (!fileEntry || typeof fileEntry === "string" || typeof fileEntry.arrayBuffer !== "function") {
    return NextResponse.json({ error: "ファイルが見つかりません。" }, { status: 400 });
  }
  const file = fileEntry as File;

  const scope = safeSegment(String(formData.get("scope") || "guest"));
  const channel = safeSegment(String(formData.get("channel") || "fax"));
  const category = safeSegment(String(formData.get("category") || "misc"));
  const extension = file.name.includes(".") ? file.name.slice(file.name.lastIndexOf(".")) : "";
  const cardFolder = getCardFolder(account.key);
  const folder =
    category === "cards"
      ? cardFolder
      : category === "documents"
      ? TEMP_DOCUMENT_FOLDER
      : `${scope}/${channel}/${category}`;
  const uploadedAt = Date.now();
  const objectPath = `${folder}/${uploadedAt}-${randomUUID()}${extension}`;

  let config: StorageConfig;
  try {
    config = getStorageConfig();
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Supabase 設定エラー" },
      { status: 500 },
    );
  }
  const fileBuffer = await file.arrayBuffer();
  const uploadHeaders = {
    Authorization: `Bearer ${config.serviceRoleKey}`,
    apikey: config.serviceRoleKey,
    "x-upsert": "true",
    "Content-Type": file.type || "application/octet-stream",
  };
  const bucketName = config.bucket;
  const uploadUrl = `${config.supabaseUrl}/storage/v1/object/${bucketName}/${objectPath}`;
  const uploadToBucket = () =>
    fetch(uploadUrl, {
      method: "POST",
      headers: uploadHeaders,
      body: fileBuffer,
    });

  try {
     let uploadResponse = await uploadToBucket();

    if (!uploadResponse.ok) {
       let latestErrorBody = await uploadResponse.text();
      let parsedError: { statusCode?: number; message?: string } | null = null;
      try {
        parsedError = JSON.parse(latestErrorBody) as { statusCode?: number; message?: string };
      } catch {
        parsedError = null;
      }

      const hasBucketNotFoundMessage = /bucket not found/i.test(
        `${latestErrorBody} ${parsedError?.message ?? ""}`,
      );
      const hasBucketNotFoundStatus =
        uploadResponse.status === 404 || parsedError?.statusCode === 404;
      const isBucketNotFound = hasBucketNotFoundStatus && hasBucketNotFoundMessage;

      if (isBucketNotFound) {
        const createBucketResponse = await fetch(`${config.supabaseUrl}/storage/v1/bucket`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.serviceRoleKey}`,
            apikey: config.serviceRoleKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            id: bucketName,
            name: bucketName,
            public: true,
          }),
        });

        if (createBucketResponse.ok || createBucketResponse.status === 409) {
          uploadResponse = await uploadToBucket();
          if (!uploadResponse.ok) {
            latestErrorBody = await uploadResponse.text();
          }
        }
      }

      if (!uploadResponse.ok) {
        return NextResponse.json(
          { error: `アップロードに失敗しました: ${latestErrorBody}` },
          { status: uploadResponse.status },
        );
      }
    }

    // The new file is already stored, so a cleanup failure must not fail the
    // upload; whatever is left is removed by the next upload.
    try {
      if (category === "cards") {
        await deletePreviousCards(config, cardFolder, uploadedAt, account.legacyUsername);
      }
    } catch (cleanupError) {
      console.error("[storage] Failed to delete old cards", cleanupError);
    }
    await deleteFinishedTempDocuments();

    const publicUrl = `${config.supabaseUrl}/storage/v1/object/public/${bucketName}/${objectPath}`;

    return NextResponse.json({
      url: publicUrl,
      path: objectPath,
      bucket: bucketName,
      contentType: file.type || "application/octet-stream",
      filename: file.name,
    });
   } catch (error) {
    const detail = error instanceof Error ? error.message : "不明なエラー";
    return NextResponse.json({ error: `アップロード中にエラーが発生しました。 (${detail})` }, { status: 500 });
  }
}
