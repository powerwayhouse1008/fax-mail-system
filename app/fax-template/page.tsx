"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

type FaxTemplatePageProps = {
  searchParams?: {
    channel?: string;
  };
};
type FaxTemplateContent = {
  to: string;
  faxNumber: string;
  recipientEmails: string;
  from: string;
  greeting: string;
  cc: string;
  bcc: string;
  subject: string;
  request: string;
  messageBody: string;
  signature: string;
  contact: string;
  propertyName: string;
  preferredDate: string;
  preferredTime: string;
  companyName: string;
  address: string;
  phoneAndFax: string;
};

type SavedDraft = {
  content?: Partial<FaxTemplateContent>;
  messageBodyHtml?: string;
  gmailAttachments?: {
    name: string;
    type: string;
    url?: string;
    dataUrl?: string;
  }[];
  uploadedCard?: {
    name: string;
    type: string;
    url?: string;
    dataUrl?: string;
  };
  savedAt?: string;
};
type SessionResponse = {
  authenticated?: boolean;
  user?: {
    username?: string;
  };
};
const IMAGE_EXTENSION_PATTERN = /\.(png|jpe?g|gif|bmp|webp|svg|heic|heif)$/i;
const OLD_DEFAULT_EMAIL = "mai@powerway.jp";
const NEW_DEFAULT_EMAIL = "nifo@powerway.house";

const replaceDefaultEmail = (value: string) => value.replaceAll(OLD_DEFAULT_EMAIL, NEW_DEFAULT_EMAIL);

const isLikelyImageAttachment = (fileName: string, mimeType: string) => {
  if (mimeType.startsWith("image/")) {
    return true;
  }
  return IMAGE_EXTENSION_PATTERN.test(fileName.trim());
};

const CARD_IMAGE_MAX_SIZE = 1600;
const CARD_JPEG_QUALITY = 0.9;

// The card is printed at about 740x340px on the fax, so phone photos are
// scaled down before they are stored.
const convertImageToJpegFile = async (file: File): Promise<File> => {
  if (typeof window === "undefined" || !file.type.startsWith("image/")) {
    return file;
  }
  const isJpeg = file.type === "image/jpeg" || file.type === "image/jpg";
  const objectUrl = URL.createObjectURL(file);

  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error("load image failed"));
      node.src = objectUrl;
    });

    const sourceWidth = image.naturalWidth || image.width;
    const sourceHeight = image.naturalHeight || image.height;
    const scale = Math.min(1, CARD_IMAGE_MAX_SIZE / Math.max(sourceWidth, sourceHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(sourceWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) {
      return file;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    const jpegBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/jpeg", CARD_JPEG_QUALITY);
    });
    if (!jpegBlob || (isJpeg && jpegBlob.size >= file.size)) {
      return file;
    }

    const normalizedName = file.name.replace(/\.[^./\\]+$/, "") || "fax-image";
    return new File([jpegBlob], `${normalizedName}.jpg`, { type: "image/jpeg" });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
};
const channelLabels: Record<string, string> = {
  fax: "FAX一括送信",
  gmail: "Gmail配信",
};
const HOUR_OPTIONS = Array.from({ length: 13 }, (_, index) => String(index + 8).padStart(2, "0"));
const MINUTE_OPTIONS = ["00", "30"];

const normalizeDateForInput = (value: string) => {
  if (!value) {
    return "";
  }
  return value.replaceAll("/", "-");
};

const parsePreferredTime = (value: string) => {
  const match = value.match(/(\d{1,2})\D+(\d{1,2})/);
  if (!match) {
    return { hour: "", minute: "" };
  }
  return {
    hour: match[1].padStart(2, "0"),
    minute: match[2].padStart(2, "0"),
  };
};
const faxTemplateContent: FaxTemplateContent = {
  to: "有限会社 栄商事 御中 / ご担当者様",
  faxNumber: "",
  recipientEmails: "",
  from: "株式会社パワーウェイ / マイ",
   cc: "",
  bcc: "",
  subject: "【内見申込】杉並ハイツ 101",
  greeting: "貴社いよいよご清栄のこととお喜び申し上げます。",
  request: "さて、下記物件の内見申込をさせて頂きますので、宜しくお願いします。",
  messageBody: "何卒よろしくお願いいたします。",
  signature:
    "株式会社パワーウェイ\n〒101-0041 東京都千代田区神田須田町2-23-1 老崎ビル4F\nTEL: 03-5207-2378 FAX: 03-5207-2768\nEmail: nifo@powerway.house",
  contact: "090-6659-1306",
  propertyName: "杉並ハイツ 101",
  preferredDate: "2025/12/02",
  preferredTime: "18 時 30 〜",
  companyName: "株式会社パワーウェイ",
  address: "〒101-0041 東京都千代田区神田須田町2-23-1 老崎ビル 4F",
  phoneAndFax: "TEL: 03-5207-2378 FAX: 03-5207-2768",
};

export default function FaxTemplatePage({ searchParams }: FaxTemplatePageProps) {
  const router = useRouter();
  const channel = searchParams?.channel ?? "fax";
  const [content, setContent] = useState<FaxTemplateContent>(faxTemplateContent);
  const [uploadedCardName, setUploadedCardName] = useState("");
  const [uploadedCardUrl, setUploadedCardUrl] = useState("");
  const [uploadedCardType, setUploadedCardType] = useState("");
   const [gmailAttachments, setGmailAttachments] = useState<
    { name: string; type: string; url: string }[]
  >([]);
  const [messageBodyHtml, setMessageBodyHtml] = useState(faxTemplateContent.messageBody);
  const gmailBodyEditorRef = useRef<HTMLDivElement | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [storageScope, setStorageScope] = useState("guest");
  const channelLabel = useMemo(() => channelLabels[channel] ?? "FAX一括送信", [channel]);
   const sentAtDate = useMemo(() => {
    return new Intl.DateTimeFormat("ja-JP", {
      year: "2-digit",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  }, []);
  const isFaxChannel = channel === "fax";

  const updateField = <K extends keyof FaxTemplateContent>(key: K, value: FaxTemplateContent[K]) => {
    setContent((prev) => ({ ...prev, [key]: value }));
  };
     const isGmailChannel = channel === "gmail";

  const uploadFileToSupabase = async (file: File, category: "cards" | "gmail" | "inline") => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("channel", channel);
    formData.append("scope", storageScope);
    formData.append("category", category);

    const response = await fetch("/api/storage/upload", {
      method: "POST",
      body: formData,
    });

    const data = (await response.json()) as { url?: string; error?: string };
    if (!response.ok) {
      throw new Error(data.error || "upload failed");
    }

    if (!data.url) {
      throw new Error("invalid upload response");
    }

    return data.url;
  };

  const addInlineImageToBody = (imageUrl: string) => {
    if (!gmailBodyEditorRef.current) {
      return;
    }
    const editor = gmailBodyEditorRef.current;
    const selection = window.getSelection();
    const imageNode = document.createElement("img");
    imageNode.src = imageUrl;
    imageNode.alt = "貼り付け画像";
    imageNode.style.maxWidth = "100%";
    imageNode.style.height = "auto";
    imageNode.style.margin = "0.35rem 0";
    imageNode.style.borderRadius = "8px";

    if (!selection || selection.rangeCount === 0 || !editor.contains(selection.anchorNode)) {
      editor.appendChild(imageNode);
      editor.appendChild(document.createElement("br"));
      setMessageBodyHtml(editor.innerHTML);
      return;
    }

    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(imageNode);
    range.setStartAfter(imageNode);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    setMessageBodyHtml(editor.innerHTML);
  };

  useEffect(() => {
    let mounted = true;

    const loadDraft = async () => {
      let userScope = "guest";

       try {
        const response = await fetch("/api/auth/session", { cache: "no-store" });
        if (response.ok) {
          const session = (await response.json()) as SessionResponse;
          userScope = session.user?.username?.trim() || "guest";
        }
      } catch {
        userScope = "guest";
      }
    
   if (!mounted) {
        return;
      }
    
      setStorageScope(userScope);
      const storageKey = `fax-template-draft:${userScope}:${channel}`;
      const savedDraft = window.localStorage.getItem(storageKey);
      if (!savedDraft) {
        return;
      }
    
      try {
        const parsed = JSON.parse(savedDraft) as SavedDraft;
        if (parsed.content) {
          setContent((prev) => ({
            ...prev,
            ...parsed.content,
            signature: parsed.content?.signature ? replaceDefaultEmail(parsed.content.signature) : prev.signature,
          }));
        }
        if (parsed.messageBodyHtml) {
          setMessageBodyHtml(replaceDefaultEmail(parsed.messageBodyHtml));
        } else if (parsed.content?.messageBody) {
          setMessageBodyHtml(parsed.content.messageBody);
        }
        if (parsed.uploadedCard) {
          setUploadedCardName(parsed.uploadedCard.name);
          setUploadedCardType(parsed.uploadedCard.type);
          setUploadedCardUrl(parsed.uploadedCard.url ?? parsed.uploadedCard.dataUrl ?? "");
        }
        if (parsed.gmailAttachments) {
          const normalizedAttachments = parsed.gmailAttachments
            .filter((item) => item?.name && (item.url || item.dataUrl))
            .map((item) => ({
              name: item.name,
              type: item.type || "application/octet-stream",
              url: item.url ?? item.dataUrl ?? "",
            }))
            .filter((item) => Boolean(item.url));
          setGmailAttachments(normalizedAttachments);
        }
        if (parsed.savedAt) {
          const formatted = new Intl.DateTimeFormat("ja-JP", {
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          }).format(new Date(parsed.savedAt));
          setSaveMessage(`保存済みデータを読み込みました（${formatted}）。`);
        }
      } catch {
        setSaveMessage("保存済みデータの読み込みに失敗しました。");
     }
    };

    loadDraft();

    return () => {
      mounted = false;
    };
  }, [channel]);
    
useEffect(() => {
    if (!isGmailChannel || !gmailBodyEditorRef.current) {
      return;
    }
    if (gmailBodyEditorRef.current.innerHTML !== messageBodyHtml) {
      gmailBodyEditorRef.current.innerHTML = messageBodyHtml;
    }
  }, [isGmailChannel, messageBodyHtml]);

  const persistDraft = () => {
    const storageKey = `fax-template-draft:${storageScope}:${channel}`;
    const savedAt = new Date().toISOString();

    try {
      window.localStorage.setItem(
        storageKey,
        JSON.stringify({
          content,
          messageBodyHtml,
          uploadedCard: uploadedCardUrl
            ? {
                name: uploadedCardName,
                type: uploadedCardType,
                 url: uploadedCardUrl,
              }
            : null,
          gmailAttachments,
          savedAt,
        }),
      );
    } catch {
      return null;
    }

    return new Intl.DateTimeFormat("ja-JP", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(savedAt));
 };

  const handleSaveDraft = () => {
    const formatted = persistDraft();
 if (!formatted) {
      setSaveMessage("保存に失敗しました。添付ファイルが大きすぎる可能性があります。");
      return;
    }
    setSaveMessage(`入力内容を保存しました（${formatted}）。`);
  };
  const handleMoveToRecipientList = () => {
      const formatted = persistDraft();
      if (!formatted) {
      setSaveMessage("下書き保存に失敗したため、保存せず送信リストへ移動します。");
    }
    router.push(`/recipient-list?channel=${channel}`);
  };

  // The previous card no longer exists on the server, so a saved draft must
  // point to the new one even if the user leaves without saving.
  const updateSavedCard = (uploadedCard: { name: string; type: string; url: string }) => {
    const storageKey = `fax-template-draft:${storageScope}:${channel}`;
    try {
      const savedDraft = window.localStorage.getItem(storageKey);
      if (!savedDraft) return;
      window.localStorage.setItem(storageKey, JSON.stringify({ ...JSON.parse(savedDraft), uploadedCard }));
    } catch {
      // The draft is written again when the user saves.
    }
  };

  const handleBusinessCardChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      setUploadedCardName("");
      setUploadedCardType("");
      setUploadedCardUrl("");
      return;
    }

       try {
      const faxReadyFile = await convertImageToJpegFile(file);
      const uploadedUrl = await uploadFileToSupabase(faxReadyFile, "cards");
      setUploadedCardName(faxReadyFile.name);
      setUploadedCardType(faxReadyFile.type);
     setUploadedCardUrl(uploadedUrl);
      updateSavedCard({ name: faxReadyFile.name, type: faxReadyFile.type, url: uploadedUrl });
    } catch (error) {
      setSaveMessage(
        `名刺ファイルのアップロードに失敗しました。${error instanceof Error ? ` (${error.message})` : ""}`,
      );
    }
  };
const handleGmailAttachmentChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    if (!files.length) {
      setGmailAttachments([]);
      return;
    }

    Promise.all(
      files.map(
        async (file) => {
          const uploadedUrl = await uploadFileToSupabase(file, "gmail");
          return { name: file.name, type: file.type, url: uploadedUrl };
        },
      ),
    )
      .then((attachments) => setGmailAttachments(attachments))
      .catch(() => setSaveMessage("添付ファイルのアップロードに失敗しました。"));
  };

  const handleGmailBodyPaste = async (event: React.ClipboardEvent<HTMLDivElement>) => {
    const items = Array.from(event.clipboardData.items);
    const imageItem = items.find((item) => item.type.startsWith("image/"));
    if (!imageItem) {
      return;
    }
    event.preventDefault();
    const file = imageItem.getAsFile();
    if (!file) {
      return;
    }
     try {
      const uploadedUrl = await uploadFileToSupabase(file, "inline");
      addInlineImageToBody(uploadedUrl);
    } catch {
      setSaveMessage("貼り付け画像のアップロードに失敗しました。");
    }
  };

  return (
    <main className="template-shell">
      <article className="fax-sheet fax-editor">
        <div className="editor-heading">
          <p>Live editor</p>
          <h2>入力フォーム</h2>
        </div>
        {isFaxChannel && (
            <label className="field field-full" htmlFor="business-card-file">
              <span>名刺ファイル（画像/PDF）</span>
              <input
                id="business-card-file"
                type="file"
                accept="image/*,.pdf"
                onChange={handleBusinessCardChange}
              />
              {uploadedCardName && <small>選択中: {uploadedCardName}</small>}
            </label>
          )}
          {isGmailChannel ? (
          <div className="gmail-editor">
            <label className="field">
              <span>宛先</span>
              <input value={content.to} onChange={(e) => updateField("to", e.target.value)} />
            </label>
            <div className="gmail-row-inline">
              <label className="field">
                <span>Cc</span>
                <input value={content.cc} onChange={(e) => updateField("cc", e.target.value)} />
              </label>
              <label className="field">
                <span>Bcc</span>
                <input value={content.bcc} onChange={(e) => updateField("bcc", e.target.value)} />
              </label>
            </div>
            <label className="field">
              <span>件名</span>
              <input value={content.subject} onChange={(e) => updateField("subject", e.target.value)} />
            </label>
            <label className="field">
              <span>本文</span>
              <div
                ref={gmailBodyEditorRef}
                className="gmail-body-editor"
                contentEditable
                suppressContentEditableWarning
                onInput={(e) => {
                  const nextHtml = e.currentTarget.innerHTML;
                  setMessageBodyHtml(nextHtml);
                  updateField("messageBody", e.currentTarget.innerText);
                }}
                onPaste={handleGmailBodyPaste}
              />
              <small>テキスト入力＋画像の貼り付け（Ctrl/Cmd + V）に対応。</small>
            </label>
            <label className="field field-full" htmlFor="gmail-attachments">
              <span>添付ファイル</span>
              <input
                id="gmail-attachments"
                type="file"
                accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt"
                multiple
                onChange={handleGmailAttachmentChange}
              />
              {gmailAttachments.length > 0 ? (
                <small>{gmailAttachments.length} 件の添付ファイルを選択中</small>
              ) : (
                <small>未添付</small>
              )}
            </label>
            <label className="field">
              <span>署名（固定情報）</span>
              <textarea
                value={content.signature}
                onChange={(e) => updateField("signature", e.target.value)}
                rows={6}
              />
            </label>
          </div>
        ) : (
          <div className="editor-grid">
         <label className="field field-required">
              <span className="field-required-label">TO</span>
              <input required value={content.to} onChange={(e) => updateField("to", e.target.value)} />
            </label>
            <label className="field">
              <span>FROM</span>
              <input value={content.from} onChange={(e) => updateField("from", e.target.value)} />
            </label>
            <label className="field">
              <span>連絡事項</span>
              <input value={content.contact} onChange={(e) => updateField("contact", e.target.value)} />
            </label>
            required
             <label className="field field-required">
              <span className="field-required-label">物件名 / 室</span>
              <input
                value={content.propertyName}
                onChange={(e) => updateField("propertyName", e.target.value)}
              />
            </label>
            <label className="field field-required">
              <span className="field-required-label">内見希望日</span>
              <input
                type="date"
                required
                value={normalizeDateForInput(content.preferredDate)}
                onChange={(e) => updateField("preferredDate", e.target.value)}
              />
            </label>
            <label className="field field-required field-time-emphasis">
              <span className="field-required-label">内見希望時間</span>
              <div style={{ display: "flex", gap: "8px" }}>
                <select
                  required
                  value={parsePreferredTime(content.preferredTime).hour}
                  onChange={(e) => {
                    const minute = parsePreferredTime(content.preferredTime).minute || "00";
                    updateField("preferredTime", `${e.target.value} 時 ${minute} 分`);
                  }}
                >
                  <option value="">時</option>
                  {HOUR_OPTIONS.map((hour) => (
                    <option key={hour} value={hour}>
                      {hour}
                    </option>
                  ))}
                </select>
                <select
                  required
                  value={parsePreferredTime(content.preferredTime).minute}
                  onChange={(e) => {
                    const hour = parsePreferredTime(content.preferredTime).hour || "08";
                    updateField("preferredTime", `${hour} 時 ${e.target.value} 分`);
                  }}
                >
                  <option value="">分</option>
                  {MINUTE_OPTIONS.map((minute) => (
                    <option key={minute} value={minute}>
                      {minute}
                    </option>
                  ))}
                </select>
              </div>
            </label>
            <label className="field field-full">
              <span>挨拶文</span>
              <textarea
                value={content.greeting}
                onChange={(e) => updateField("greeting", e.target.value)}
                rows={3}
              />
            </label>
            <label className="field field-full">
              <span>依頼文</span>
              <textarea
                value={content.request}
                onChange={(e) => updateField("request", e.target.value)}
                rows={3}
              />
            </label>
            <label className="field field-full">
              <span>会社名</span>
              <input value={content.companyName} onChange={(e) => updateField("companyName", e.target.value)} />
            </label>
            <label className="field field-full">
              <span>住所</span>
              <input value={content.address} onChange={(e) => updateField("address", e.target.value)} />
            </label>
            <label className="field field-full">
              <span>電話/FAX</span>
              <input value={content.phoneAndFax} onChange={(e) => updateField("phoneAndFax", e.target.value)} />
            </label>
          </div>
        )}
        <div className="editor-actions">
          <button type="button" className="btn btn-secondary" onClick={handleSaveDraft}>
            入力内容を保存
          </button>
          <button type="button" className="btn btn-primary" onClick={handleMoveToRecipientList}>
            順次送信リスト
         </button>
        </div>
        {saveMessage ? (
          <p className="send-notice send-notice-success" role="status" aria-live="polite">
            {saveMessage}
          </p>
        ) : null}
      </article>
      
      <article className="fax-sheet">
        {isGmailChannel ? (
          <section className="gmail-preview">
            <header className="gmail-preview-header">
              <h1>新規メッセージ</h1>
              <p>配信種別：{channelLabel}</p>
            </header>
            <div className="gmail-preview-meta">
              <p>
                <strong>宛先:</strong> {content.to}
              </p>
              <p>
                <strong>Cc:</strong> {content.cc || "（なし）"}
              </p>
              <p>
                <strong>Bcc:</strong> {content.bcc || "（なし）"}
              </p>
              <p>
                <strong>件名:</strong> {content.subject}
              </p>
            </div>
            <div className="gmail-preview-body">
              <div
                className="gmail-preview-message"
                dangerouslySetInnerHTML={{ __html: messageBodyHtml || "<p></p>" }}
              />
              <hr />
              <pre>{content.signature}</pre>
               <div className="gmail-attachments-preview">
                <strong>添付ファイル:</strong>
                {gmailAttachments.length > 0 ? (
                  <ul>
                    {gmailAttachments.map((file, index) => {
                      const showImage = isLikelyImageAttachment(file.name, file.type);
                      return (
                        <li key={`${file.name}-${index}`}>
                          {showImage ? (
                            <img src={file.url} alt={file.name} style={{ maxWidth: "220px", height: "auto" }} />
                          ) : null}
                          <a href={file.url} target="_blank" rel="noreferrer">
                            {file.name}
                          </a>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  "（なし）"
                )}
              </div>
            </div>
          </section>
        ) : (
          <>
            <header className="fax-header">
              <h1>見送付状</h1>
              <div className="meta">
                <p>送信日時：{sentAtDate}</p>
                <p>送信枚数：1 枚</p>
                <p>配信種別：{channelLabel}</p>
              </div>
            </header>


        <section className="fax-party">
          <div>
            <strong>TO:</strong> {content.to}
          {content.faxNumber?.trim() ? (
              <div>
                <strong>FAX:</strong> {content.faxNumber}
              </div>
            ) : null}
          </div>
          <div>
           <strong>FROM:</strong> {content.from}
            {content.recipientEmails?.trim() ? (
              <div>
                <strong>Gmail配信先:</strong> {content.recipientEmails}
              </div>
            ) : null}
          </div>
        </section>

        <section className="fax-body">
          <p>{content.greeting}</p>
          <p>{content.request}</p>
          <p>連絡事項：{content.contact}</p>
        </section>

        <table className="fax-table">
          <tbody>
            <tr>
              <th>物件名 / 室</th>
               <td>{content.propertyName}</td>
            </tr>
            <tr>
              <th>内見希望日</th>
              <td>{content.preferredDate}</td>
            </tr>
            <tr>
              <th>内見希望時間</th>
              <td>{content.preferredTime}</td>
            </tr>
             <tr>
              <th>名刺</th>
              <td>
                {uploadedCardUrl ? (
                  <div className="business-card-preview">
                    {isLikelyImageAttachment(uploadedCardName, uploadedCardType) ? (
                      <img src={uploadedCardUrl} alt="名刺プレビュー" />
                    ) : (
                      <a href={uploadedCardUrl} target="_blank" rel="noreferrer">
                        {uploadedCardName}
                      </a>
                    )}
                  </div>
                ) : (
                  "未添付"
                )}
              </td>
            </tr>
          </tbody>
        </table>

       <section className="fax-signature">
              <h2>{content.companyName}</h2>
              <p>{content.address}</p>
              <p>{content.phoneAndFax}</p>
            </section>
          </>
        )}
      </article>
    </main>
  );
}
