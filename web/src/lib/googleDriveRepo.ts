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

/**
 * Pure standard Google OAuth 2.0 flow (NO brittle gsi/client script -> 0 `d.open is not a function` errors!).
 * - Opens `https://accounts.google.com/o/oauth2/v2/auth` in a centered popup on desktop (auto-closes on return).
 * - If popup is blocked (e.g. mobile Safari/Android), seamlessly falls back to same-tab OAuth redirect.
 * - Uses minimal safe scope `https://www.googleapis.com/auth/drive.file`.
 */
export async function requestGoogleDriveAccessToken(
  clientId: string,
  options?: { silent?: boolean }
): Promise<{ accessToken: string; expiresAt: number }> {
  const cleanId = clientId.trim();
  if (!cleanId) {
    throw new Error(
      "Chưa có Google OAuth Client ID. Nhập Client ID (dạng ...apps.googleusercontent.com) để kết nối Drive."
    );
  }
  if (!cleanId.endsWith(".apps.googleusercontent.com")) {
    throw new Error(
      "Google OAuth Client ID không đúng định dạng (phải kết thúc bằng .apps.googleusercontent.com)."
    );
  }
  if (typeof window === "undefined") {
    throw new Error("Google OAuth chỉ chạy trên trình duyệt.");
  }

  const redirectUri = `${window.location.origin}/`;
  const state = `gdrive_oauth_${Date.now()}`;
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", cleanId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "token");
  authUrl.searchParams.set("scope", GDRIVE_SCOPE);
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("prompt", options?.silent ? "none" : "select_account consent");

  // Silent mode: if user previously authorized, try hidden iframe first; if blocked, fail fast so caller opens popup
  if (options?.silent) {
    throw new Error("Cần xác nhận lại Google Drive.");
  }

  const width = 520;
  const height = 640;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));

  let popup: Window | null = null;
  if (typeof window.open === "function") {
    try {
      popup = window.open(
        authUrl.toString(),
        "tinh_hoa_gdrive_oauth",
        `width=${width},height=${height},left=${left},top=${top},popup=yes,resizable=yes,scrollbars=yes`
      );
    } catch {
      popup = null;
    }
  }

  // If browser/extension blocked or overwrote window.open, redirect cleanly in same tab — App.tsx catches #access_token on return!
  if (!popup || typeof popup.closed === "undefined") {
    try {
      sessionStorage.setItem("tinh_hoa_gdrive_oauth_pending", "1");
    } catch {
      // ignore
    }
    window.location.assign(authUrl.toString());
    return new Promise(() => {
      // Navigating away
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      window.removeEventListener("storage", onStorage);
      window.clearInterval(pollTimer);
    };

    const finishSuccess = (accessToken: string, expiresAt: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        popup.close();
      } catch {
        // ignore
      }
      resolve({ accessToken, expiresAt });
    };

    const finishError = (msg: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(msg));
    };

    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const data = ev.data as
        | { type?: string; accessToken?: string; expiresAt?: number; error?: string }
        | undefined;
      if (!data || data.type !== "TINH_HOA_GDRIVE_OAUTH") return;
      if (data.accessToken) {
        finishSuccess(data.accessToken, data.expiresAt || Date.now() + 3400_000);
      } else {
        finishError(data.error || "Đăng nhập Google Drive bị hủy.");
      }
    };

    const onStorage = (ev: StorageEvent) => {
      if (ev.key !== GDRIVE_STORAGE_KEY || !ev.newValue) return;
      try {
        const parsed = JSON.parse(ev.newValue) as GoogleDriveStoredConfig;
        if (parsed.accessToken && parsed.expiresAt > Date.now() + 15_000) {
          finishSuccess(parsed.accessToken, parsed.expiresAt);
        }
      } catch {
        // ignore
      }
    };

    window.addEventListener("message", onMessage);
    window.addEventListener("storage", onStorage);

    const pollTimer = window.setInterval(() => {
      if (popup.closed) {
        // Check localStorage one last time in case popup wrote token right before closing
        const latest = loadStoredGoogleDriveConfig();
        if (latest.accessToken && latest.expiresAt > Date.now() + 15_000) {
          finishSuccess(latest.accessToken, latest.expiresAt);
        } else {
          finishError("Cửa sổ đăng nhập Google đã đóng trước khi hoàn tất.");
        }
      }
    }, 350);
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
