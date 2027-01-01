export interface GoogleDriveStoredConfig {
  clientId: string;
  accessToken: string;
  expiresAt: number;
  userEmail?: string;
}

export interface DriveUploadFileInput {
  name: string;
  mimeType: string;
  content: Blob | Uint8Array | string;
}

export interface DriveUploadedFileResult {
  id: string;
  name: string;
  mimeType: string;
  webViewLink: string;
  updatedExisting: boolean;
}

export interface DriveListedFile {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  modifiedTime?: string;
  webViewLink: string;
}

export interface DriveRepoPushResult {
  rootFolderId: string;
  courseFolderId: string;
  sessionFolderId: string;
  homeworkFolderId: string;
  folderUrl: string;
  uploadedFiles: DriveUploadedFileResult[];
  /** Best URL to submit directly to Rikkei LMS (single file link if 1 file, else public folder link) */
  primarySubmitUrl: string;
  publicVerified: boolean;
}

export const GDRIVE_STORAGE_KEY = "tinh_hoa_gdrive_config_v1";
const GDRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const GDRIVE_ROOT_FOLDER_NAME = "TINH HOA RIKKEI - Ngoại Ngữ";

const PROGRAMMING_COURSE_RE =
  /\b(?:lập\s*trình|python|c\+\+|java\b|javascript|typescript|html|css|sql|ctdl|cấu\s*trúc\s*dữ\s*liệu|giải\s*thuật|thuật\s*toán|react|node\.?js|web|database|cơ\s*sở\s*dữ\s*liệu|hệ\s*điều\s*hành|mạng\s*máy\s*tính|kiến\s*trúc\s*máy\s*tính|git|github|pytest|kiem_tra\.py)\b/i;

const LANGUAGE_COURSE_RE =
  /(?:tiếng\s*(?:nhật|anh|hàn|trung)|ngoại\s*ngữ|japanese|english|korean|chinese|jlpt|\bn[1-5]\b|toeic|ielts|hiragana|katakana|kanji|minna\s*no\s*nihongo|にほんご|ひらがな|カタカナ|かきましょう|はなしましょう|よみましょう|ききましょう|だい\s*\d+\s*か|[\u3040-\u309F\u30A0-\u30FF]{3,})/i;

const VOICE_OR_DRIVE_PROMPT_RE =
  /(?:google\s*drive|drive\.google\.com|ghi\s*âm|thu\s*âm|file\s*(?:audio|ghi\s*âm|mp3|m4a|voice)|nộp\s*(?:voice|audio|link\s*drive)|quay\s*video\s*nói|phát\s*âm)/i;

/**
 * Automatically detects whether the current course/homework belongs to a Foreign Language course
 * (Japanese, English, Korean, Chinese, or Voice/Google Drive submission) without false positives on coding courses.
 */
export function isForeignLanguageHomework(params: {
  courseName?: string | null;
  sessionName?: string | null;
  homeworkTitle?: string | null;
  homeworkDescription?: string | null;
}): boolean {
  const course = (params.courseName || "").trim();
  const session = (params.sessionName || "").trim();
  const title = (params.homeworkTitle || "").trim();
  const desc = (params.homeworkDescription || "").slice(0, 2000);
  const header = `${course} ${session} ${title}`;

  if (LANGUAGE_COURSE_RE.test(header)) {
    return true;
  }
  if (PROGRAMMING_COURSE_RE.test(course) || PROGRAMMING_COURSE_RE.test(title)) {
    return false;
  }
  return LANGUAGE_COURSE_RE.test(desc) || VOICE_OR_DRIVE_PROMPT_RE.test(desc);
}

export function sanitizeDriveFolderName(raw: string, fallback: string): string {
  const cleaned = (raw || "")
    .replace(/[\\/:*?"<>|#%\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

export function loadStoredGoogleDriveConfig(): GoogleDriveStoredConfig {
  const envClientId =
    (typeof import.meta !== "undefined" &&
      (import.meta as unknown as { env?: Record<string, string | undefined> }).env
        ?.VITE_GOOGLE_CLIENT_ID) ||
    "";
  try {
    const raw = localStorage.getItem(GDRIVE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GoogleDriveStoredConfig>;
      return {
        clientId: (parsed.clientId || envClientId || "").trim(),
        accessToken: typeof parsed.accessToken === "string" ? parsed.accessToken : "",
        expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : 0,
        userEmail: typeof parsed.userEmail === "string" ? parsed.userEmail : undefined,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { clientId: envClientId.trim(), accessToken: "", expiresAt: 0 };
}

export function saveStoredGoogleDriveConfig(cfg: GoogleDriveStoredConfig): void {
  try {
    localStorage.setItem(GDRIVE_STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore quota errors
  }
}

let gisScriptPromise: Promise<void> | null = null;

function loadGoogleIdentityScript(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Google OAuth chỉ chạy trên trình duyệt."));
  }
  const w = window as unknown as {
    google?: { accounts?: { oauth2?: { initTokenClient?: unknown } } };
  };
  if (w.google?.accounts?.oauth2?.initTokenClient) {
    return Promise.resolve();
  }
  if (gisScriptPromise) return gisScriptPromise;
  gisScriptPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisScriptPromise = null;
      reject(new Error("Không tải được Google Identity Services (kiểm tra kết nối mạng)."));
    };
    document.head.appendChild(script);
  });
  return gisScriptPromise;
}

/**
 * Opens the official Google OAuth 2.0 popup with minimal `drive.file` scope (Phương án A).
 * Supports #11 silent refresh (`silent: true` -> `prompt: ""`) before falling back to interactive consent.
 */
export async function requestGoogleDriveAccessToken(
  clientId: string,
  options?: { silent?: boolean }
): Promise<{ accessToken: string; expiresAt: number }> {
  const cleanId = clientId.trim();
  if (!cleanId) {
    throw new Error(
      "Chưa có Google OAuth Client ID. Nhập Client ID (hoặc cấu hình VITE_GOOGLE_CLIENT_ID trên Vercel) để kết nối 1-Click."
    );
  }
  await loadGoogleIdentityScript();
  const w = window as unknown as {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (cfg: {
            client_id: string;
            scope: string;
            callback: (resp: {
              access_token?: string;
              expires_in?: number;
              error?: string;
              error_description?: string;
            }) => void;
            error_callback?: (err: { type?: string; message?: string }) => void;
          }) => { requestAccessToken: (opts?: { prompt?: string }) => void };
        };
      };
    };
  };

  if (!w.google?.accounts?.oauth2?.initTokenClient) {
    throw new Error("Google Identity Services chưa sẵn sàng.");
  }

  return new Promise((resolve, reject) => {
    const tokenClient = w.google!.accounts!.oauth2!.initTokenClient({
      client_id: cleanId,
      scope: GDRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error || !resp.access_token) {
          reject(
            new Error(
              resp.error_description ||
                resp.error ||
                "Đăng nhập Google Drive bị hủy hoặc không cấp quyền."
            )
          );
          return;
        }
        const expiresInSec = Number(resp.expires_in) || 3500;
        resolve({
          accessToken: resp.access_token,
          expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
        });
      },
      error_callback: (err) => {
        reject(new Error(err?.message || err?.type || "Popup đăng nhập Google bị đóng."));
      },
    });
    tokenClient.requestAccessToken({ prompt: options?.silent ? "" : "consent" });
  });
}

function escapeDriveQueryValue(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function driveJsonFetch<T>(
  fetchImpl: typeof fetch,
  url: string,
  accessToken: string,
  init?: RequestInit
): Promise<T> {
  const headers = new Headers(init?.headers || {});
  headers.set("Authorization", `Bearer ${accessToken}`);
  const res = await fetchImpl(url, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    let errMsg = `Google Drive API HTTP ${res.status}`;
    try {
      const j = JSON.parse(text) as { error?: { message?: string } };
      if (j?.error?.message) errMsg = j.error.message;
    } catch {
      if (text) errMsg = `${errMsg}: ${text.slice(0, 160)}`;
    }
    if (res.status === 401) {
      errMsg = "Phiên Google Drive đã hết hạn — hãy bấm Kết nối lại Google Drive.";
    }
    throw new Error(errMsg);
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}

async function findOrCreateFolder(params: {
  fetchImpl: typeof fetch;
  apiBaseUrl: string;
  accessToken: string;
  name: string;
  parentId?: string;
}): Promise<{ id: string; webViewLink: string }> {
  const { fetchImpl, apiBaseUrl, accessToken, name, parentId } = params;
  const qParts = [
    `mimeType = 'application/vnd.google-apps.folder'`,
    `name = '${escapeDriveQueryValue(name)}'`,
    `trashed = false`,
  ];
  if (parentId) {
    qParts.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
  }
  const searchUrl =
    `${apiBaseUrl}/drive/v3/files?q=${encodeURIComponent(qParts.join(" and "))}` +
    `&fields=${encodeURIComponent("files(id,name,webViewLink)")}&pageSize=1`;

  const found = await driveJsonFetch<{ files?: Array<{ id: string; webViewLink?: string }> }>(
    fetchImpl,
    searchUrl,
    accessToken
  );
  if (found.files && found.files.length > 0 && found.files[0].id) {
    const id = found.files[0].id;
    return {
      id,
      webViewLink:
        found.files[0].webViewLink || `https://drive.google.com/drive/folders/${id}?usp=sharing`,
    };
  }

  const created = await driveJsonFetch<{ id: string; webViewLink?: string }>(
    fetchImpl,
    `${apiBaseUrl}/drive/v3/files?fields=${encodeURIComponent("id,name,webViewLink")}`,
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name,
        mimeType: "application/vnd.google-apps.folder",
        ...(parentId ? { parents: [parentId] } : {}),
      }),
    }
  );
  return {
    id: created.id,
    webViewLink:
      created.webViewLink || `https://drive.google.com/drive/folders/${created.id}?usp=sharing`,
  };
}

async function setAnyoneViewerPermission(params: {
  fetchImpl: typeof fetch;
  apiBaseUrl: string;
  accessToken: string;
  fileId: string;
}): Promise<void> {
  const { fetchImpl, apiBaseUrl, accessToken, fileId } = params;
  await driveJsonFetch<unknown>(
    fetchImpl,
    `${apiBaseUrl}/drive/v3/files/${encodeURIComponent(fileId)}/permissions`,
    accessToken,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "reader", type: "anyone" }),
    }
  );
}

async function toUint8Array(content: Blob | Uint8Array | string): Promise<Uint8Array> {
  if (content instanceof Uint8Array) return content;
  if (typeof content === "string") return new TextEncoder().encode(content);
  const ab = await content.arrayBuffer();
  return new Uint8Array(ab);
}

function buildMultipartRelatedBody(
  metadata: Record<string, unknown>,
  mimeType: string,
  fileBytes: Uint8Array,
  boundary: string
): Uint8Array {
  const encoder = new TextEncoder();
  const part1 = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`
  );
  const closing = encoder.encode(`\r\n--${boundary}--`);
  const combined = new Uint8Array(part1.length + fileBytes.length + closing.length);
  combined.set(part1, 0);
  combined.set(fileBytes, part1.length);
  combined.set(closing, part1.length + fileBytes.length);
  return combined;
}

/**
 * Turns Google Drive into a structured Git-like Repo for Foreign Language courses:
 * 1. Find-or-creates: TINH HOA RIKKEI - Ngoại Ngữ / [Course] / [Session] / [Homework]
 * 2. Uploads or updates (overwrites version in-place) each file via Drive API v3 multipart
 * 3. Sets "Anyone with the link: Viewer" on folder + files so teachers never hit Access Denied
 * 4. Returns direct shareable URL ready to submit to Rikkei LMS
 */
export async function pushFilesToGoogleDriveRepo(params: {
  accessToken: string;
  courseName: string;
  sessionLabel: string;
  homeworkLabel: string;
  files: DriveUploadFileInput[];
  makePublic?: boolean;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<DriveRepoPushResult> {
  const accessToken = params.accessToken.trim();
  if (!accessToken) {
    throw new Error("Chưa kết nối Google Drive.");
  }
  if (!params.files || params.files.length === 0) {
    throw new Error("Chưa có file ghi âm hoặc bài làm nào để đẩy lên Google Drive.");
  }

  const fetchImpl = params.fetchImpl ?? fetch;
  const apiBaseUrl = (params.apiBaseUrl || "https://www.googleapis.com").replace(/\/+$/, "");
  const makePublic = params.makePublic !== false;

  const root = await findOrCreateFolder({
    fetchImpl,
    apiBaseUrl,
    accessToken,
    name: GDRIVE_ROOT_FOLDER_NAME,
  });
  const courseFolder = await findOrCreateFolder({
    fetchImpl,
    apiBaseUrl,
    accessToken,
    name: sanitizeDriveFolderName(params.courseName, "Ngoai_Ngu"),
    parentId: root.id,
  });
  const sessionFolder = await findOrCreateFolder({
    fetchImpl,
    apiBaseUrl,
    accessToken,
    name: sanitizeDriveFolderName(params.sessionLabel, "Buoi_Hoc"),
    parentId: courseFolder.id,
  });
  const homeworkFolder = await findOrCreateFolder({
    fetchImpl,
    apiBaseUrl,
    accessToken,
    name: sanitizeDriveFolderName(params.homeworkLabel, "Bai_Tap"),
    parentId: sessionFolder.id,
  });

  if (makePublic) {
    await setAnyoneViewerPermission({
      fetchImpl,
      apiBaseUrl,
      accessToken,
      fileId: homeworkFolder.id,
    });
  }

  const uploadedFiles: DriveUploadedFileResult[] = [];

  for (const file of params.files) {
    const safeName = sanitizeDriveFolderName(file.name, "bai_lam.bin");
    const mimeType = file.mimeType || "application/octet-stream";
    const fileBytes = await toUint8Array(file.content);

    // Check if file with same name already exists in homework folder (update in-place like git push)
    const q = [
      `name = '${escapeDriveQueryValue(safeName)}'`,
      `'${escapeDriveQueryValue(homeworkFolder.id)}' in parents`,
      `trashed = false`,
    ].join(" and ");
    const existingRes = await driveJsonFetch<{ files?: Array<{ id: string }> }>(
      fetchImpl,
      `${apiBaseUrl}/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1`,
      accessToken
    );
    const existingId = existingRes.files?.[0]?.id;

    const boundary = `thr_drive_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const metadata = existingId
      ? { name: safeName, mimeType }
      : { name: safeName, mimeType, parents: [homeworkFolder.id] };
    const multipartBody = buildMultipartRelatedBody(metadata, mimeType, fileBytes, boundary);

    const uploadUrl = existingId
      ? `${apiBaseUrl}/upload/drive/v3/files/${encodeURIComponent(existingId)}?uploadType=multipart&fields=${encodeURIComponent("id,name,mimeType,webViewLink")}`
      : `${apiBaseUrl}/upload/drive/v3/files?uploadType=multipart&fields=${encodeURIComponent("id,name,mimeType,webViewLink")}`;

    const uploaded = await driveJsonFetch<{
      id: string;
      name?: string;
      mimeType?: string;
      webViewLink?: string;
    }>(fetchImpl, uploadUrl, accessToken, {
      method: existingId ? "PATCH" : "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body: multipartBody as unknown as BodyInit,
    });

    if (makePublic) {
      await setAnyoneViewerPermission({
        fetchImpl,
        apiBaseUrl,
        accessToken,
        fileId: uploaded.id,
      });
    }

    uploadedFiles.push({
      id: uploaded.id,
      name: uploaded.name || safeName,
      mimeType: uploaded.mimeType || mimeType,
      webViewLink:
        uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view?usp=sharing`,
      updatedExisting: Boolean(existingId),
    });
  }

  // #13: Verify public permission is genuinely active before returning link to LMS
  let publicVerified = !makePublic;
  if (makePublic) {
    const targetId = uploadedFiles.length === 1 ? uploadedFiles[0].id : homeworkFolder.id;
    publicVerified = await verifyDrivePublicPermission({
      fetchImpl,
      apiBaseUrl,
      accessToken,
      fileId: targetId,
      autoRepair: true,
    });
  }

  // If 1 file (e.g. voice recording), submit direct file link; if multiple files (voice + photo/script), submit public folder link
  const primarySubmitUrl =
    uploadedFiles.length === 1 ? uploadedFiles[0].webViewLink : homeworkFolder.webViewLink;

  return {
    rootFolderId: root.id,
    courseFolderId: courseFolder.id,
    sessionFolderId: sessionFolder.id,
    homeworkFolderId: homeworkFolder.id,
    folderUrl: homeworkFolder.webViewLink,
    uploadedFiles,
    primarySubmitUrl,
    publicVerified,
  };
}

/**
 * #13: Verify a Drive file/folder has `type=anyone, role=reader` permission (auto-repairs if missing)
 */
export async function verifyDrivePublicPermission(params: {
  accessToken: string;
  fileId: string;
  autoRepair?: boolean;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const apiBaseUrl = (params.apiBaseUrl || "https://www.googleapis.com").replace(/\/+$/, "");
  try {
    const res = await driveJsonFetch<{
      permissions?: Array<{ type?: string; role?: string }>;
    }>(
      fetchImpl,
      `${apiBaseUrl}/drive/v3/files/${encodeURIComponent(params.fileId)}/permissions?fields=${encodeURIComponent("permissions(type,role)")}`,
      params.accessToken
    );
    const hasPublic = Boolean(
      res.permissions?.some(
        (p) =>
          p.type === "anyone" &&
          (p.role === "reader" || p.role === "commenter" || p.role === "writer")
      )
    );
    if (hasPublic) return true;
    if (params.autoRepair) {
      await setAnyoneViewerPermission({
        fetchImpl,
        apiBaseUrl,
        accessToken: params.accessToken,
        fileId: params.fileId,
      });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * #12: List all existing files inside the homework's Drive Repo folder (without creating folders)
 */
export async function listHomeworkFolderFiles(params: {
  accessToken: string;
  courseName: string;
  sessionLabel: string;
  homeworkLabel: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ folderId: string | null; folderUrl: string | null; files: DriveListedFile[] }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const apiBaseUrl = (params.apiBaseUrl || "https://www.googleapis.com").replace(/\/+$/, "");
  const findOnly = async (name: string, parentId?: string): Promise<{ id: string; url: string } | null> => {
    const qParts = [
      `mimeType = 'application/vnd.google-apps.folder'`,
      `name = '${escapeDriveQueryValue(name)}'`,
      `trashed = false`,
    ];
    if (parentId) qParts.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
    const found = await driveJsonFetch<{ files?: Array<{ id: string; webViewLink?: string }> }>(
      fetchImpl,
      `${apiBaseUrl}/drive/v3/files?q=${encodeURIComponent(qParts.join(" and "))}&fields=files(id,webViewLink)&pageSize=1`,
      params.accessToken
    );
    const f = found.files?.[0];
    if (!f?.id) return null;
    return {
      id: f.id,
      url: f.webViewLink || `https://drive.google.com/drive/folders/${f.id}?usp=sharing`,
    };
  };

  const root = await findOnly(GDRIVE_ROOT_FOLDER_NAME);
  if (!root) return { folderId: null, folderUrl: null, files: [] };
  const course = await findOnly(sanitizeDriveFolderName(params.courseName, "Ngoai_Ngu"), root.id);
  if (!course) return { folderId: null, folderUrl: null, files: [] };
  const sess = await findOnly(sanitizeDriveFolderName(params.sessionLabel, "Buoi_Hoc"), course.id);
  if (!sess) return { folderId: null, folderUrl: null, files: [] };
  const hw = await findOnly(sanitizeDriveFolderName(params.homeworkLabel, "Bai_Tap"), sess.id);
  if (!hw) return { folderId: null, folderUrl: null, files: [] };

  const q = `'${escapeDriveQueryValue(hw.id)}' in parents and trashed = false`;
  const listRes = await driveJsonFetch<{
    files?: Array<{
      id: string;
      name: string;
      mimeType: string;
      size?: string;
      modifiedTime?: string;
      webViewLink?: string;
    }>;
  }>(
    fetchImpl,
    `${apiBaseUrl}/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent("files(id,name,mimeType,size,modifiedTime,webViewLink)")}&orderBy=modifiedTime%20desc&pageSize=30`,
    params.accessToken
  );

  return {
    folderId: hw.id,
    folderUrl: hw.url,
    files: (listRes.files ?? []).map((f) => ({
      id: f.id,
      name: f.name,
      mimeType: f.mimeType,
      size: f.size ? Number(f.size) : undefined,
      modifiedTime: f.modifiedTime,
      webViewLink: f.webViewLink || `https://drive.google.com/file/d/${f.id}/view?usp=sharing`,
    })),
  };
}

/**
 * #12: Delete an unwanted file from Google Drive Repo directly from Web
 */
export async function deleteDriveFile(params: {
  accessToken: string;
  fileId: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const apiBaseUrl = (params.apiBaseUrl || "https://www.googleapis.com").replace(/\/+$/, "");
  await driveJsonFetch<unknown>(
    fetchImpl,
    `${apiBaseUrl}/drive/v3/files/${encodeURIComponent(params.fileId)}`,
    params.accessToken,
    { method: "DELETE" }
  );
}
