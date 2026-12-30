import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FileCode2,
  Folder,
  FolderOpen,
  FolderTree,
  FlaskConical,
  Github,
  Loader2,
  Lock,
  MessageSquareText,
  Pencil,
  RefreshCw,
  Scissors,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { VsCodeEditorPane, type PyTestResultState } from "./VsCodeEditorPane";
import {
  fetchGithubFolderFilesApi,
  fetchGithubStarterApi,
  fetchSessionHomeworks,
  listGithubReposApi,
  listGithubFoldersApi,
  orderLmsHomework,
  pushGithubFilesApi,
  scanCourseHomeworks,
  solveHomeworkWithAiApi,
  submitLmsHomework,
  testPythonHomeworkApi,
} from "../api";
import type {
  AiConfig,
  ApiTraceEntry,
  ConnectionConfig,
  CourseHomeworkSessionSummary,
  GithubConfig,
  GithubFileInput,
  GithubRepoSummary,
  GithubUserInfo,
  HomeworkItem,
  HomeworkOrderOption,
  HomeworkSubmission,
  HomeworkTeacherReview,
  NormalizedCourse,
  NormalizedSession,
} from "../types";

interface HomeworkWorkspaceProps {
  config: ConnectionConfig;
  course: NormalizedCourse | null;
  courseId: string | null;
  sessions: NormalizedSession[];
  initialSessionId: string | null;
  aiConfig: AiConfig;
  isAiReady: boolean;
  githubConfig: GithubConfig;
  githubUser: GithubUserInfo | null;
  githubRepos: GithubRepoSummary[];
  onUpdateGithubRepos: (repos: GithubRepoSummary[]) => void;
  onOpenSettings: () => void;
  onTraces: (traces?: ApiTraceEntry[]) => void;
  onToast: (kind: "info" | "success" | "error", text: string) => void;
}

const CLIENT_AI_POLICY_PATTERNS: RegExp[] = [
  /\bmức\s*ai\s*[:\-]/i,
  /\bai\s*[-–—]?\s*0\b/i,
  /không\s+(?:được\s+)?(?:sử\s+dụng|dùng)\s+ai\b/i,
  /(?:cấm|nghiêm\s+cấm|tuyệt\s+đối\s+không)\s+.*?\bai\b/i,
  /(?:sử\s+dụng|dùng)\s+ai\b.*?(?:0\s*(?:đ|điểm|dd|diem)|bị\s+0|hủy\s+bài|không\s+chấm|vi\s+phạm)/i,
  /(?:phát\s+hiện|nếu)\s+.*?(?:dùng|sử\s+dụng)\s+ai\b/i,
  /tự\s+làm\s*,\s*không\s+(?:dùng|sử\s+dụng)\s+ai/i,
  /(?:do\s+not|must\s+not|forbidden\s+to)\s+use\s+ai\b/i,
  /0\s*(?:đ|điểm|dd)\b.*?\bai\b/i,
];

function computeStruckLines(markdown: string, extraPhrases: string[]) {
  const extraLower = extraPhrases.map((s) => s.trim().toLowerCase()).filter(Boolean);
  return (markdown || "").split(/\r?\n/).map((line, idx) => {
    const trimmed = line.trim();
    const struck =
      trimmed.length > 0 &&
      (CLIENT_AI_POLICY_PATTERNS.some((re) => re.test(trimmed)) ||
        extraLower.some((sub) => trimmed.toLowerCase().includes(sub)));
    return { lineNumber: idx + 1, original: line, struck };
  });
}

function formatDue(iso?: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// Instant client-side caches so switching tabs to Bài Tập & GitHub opens in 0ms
const HW_SCAN_CLIENT_CACHE = new Map<
  string,
  { expiresAt: number; sessions: CourseHomeworkSessionSummary[] }
>();
const HW_SESSION_CLIENT_CACHE = new Map<
  string,
  {
    expiresAt: number;
    items: HomeworkItem[];
    submissions: HomeworkSubmission[];
    teacherReviews: HomeworkTeacherReview[];
    sessionTeacherNote: string | null;
    orderOptions: HomeworkOrderOption[];
    sessionClosed: boolean;
    canOrder: boolean;
    defaultDueAt: string | null;
  }
>();
const HW_SESSION_INFLIGHT = new Map<
  string,
  Promise<Awaited<ReturnType<typeof fetchSessionHomeworks>>>
>();
const HW_FILES_DRAFT_CACHE = new Map<
  string,
  { files: GithubFileInput[]; repoBaseline: Record<string, string> }
>();
const HW_CLIENT_CACHE_TTL_MS = 180_000;

function readScanSessionStorage(cid: string): CourseHomeworkSessionSummary[] | null {
  try {
    const raw = sessionStorage.getItem(`hw_scan_v1_${cid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { expiresAt: number; sessions: CourseHomeworkSessionSummary[] };
    if (parsed && parsed.expiresAt > Date.now() && Array.isArray(parsed.sessions)) {
      return parsed.sessions;
    }
  } catch {
    // ignore
  }
  return null;
}

function writeScanSessionStorage(cid: string, sessions: CourseHomeworkSessionSummary[]) {
  try {
    sessionStorage.setItem(
      `hw_scan_v1_${cid}`,
      JSON.stringify({ expiresAt: Date.now() + HW_CLIENT_CACHE_TTL_MS, sessions })
    );
  } catch {
    // ignore
  }
}

export function HomeworkWorkspace({
  config,
  course,
  courseId,
  sessions,
  initialSessionId,
  aiConfig,
  isAiReady,
  githubConfig,
  githubUser,
  githubRepos,
  onUpdateGithubRepos,
  onOpenSettings,
  onTraces,
  onToast,
}: HomeworkWorkspaceProps) {
  const [scanning, setScanning] = useState(false);
  const [hwSessions, setHwSessions] = useState<CourseHomeworkSessionSummary[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(initialSessionId);

  const [loadingSessionHw, setLoadingSessionHw] = useState(false);
  const [items, setItems] = useState<HomeworkItem[]>([]);
  const [submissions, setSubmissions] = useState<HomeworkSubmission[]>([]);
  const [teacherReviews, setTeacherReviews] = useState<HomeworkTeacherReview[]>([]);
  const [sessionTeacherNote, setSessionTeacherNote] = useState<string | null>(null);
  const [orderOptions, setOrderOptions] = useState<HomeworkOrderOption[]>([]);
  const [sessionClosed, setSessionClosed] = useState(false);
  const [canOrder, setCanOrder] = useState(false);
  const [defaultDueAt, setDefaultDueAt] = useState<string | null>(null);

  const [selectedHwId, setSelectedHwId] = useState<string | null>(null);
  const selectedHwIdRef = useRef<string | null>(null);
  const selectedSessionIdRef = useRef<string | null>(initialSessionId);
  const sessionsRef = useRef<NormalizedSession[]>(sessions);
  sessionsRef.current = sessions;
  const sessionReqSeqRef = useRef(0);
  const [customStripInput, setCustomStripInput] = useState("");
  const [extraAiNote, setExtraAiNote] = useState("");

  // Code workspace (starter files + AI-generated files)
  const [files, setFiles] = useState<GithubFileInput[]>([]);
  const [repoBaseline, setRepoBaseline] = useState<Record<string, string>>({});
  const [activeFileIdx, setActiveFileIdx] = useState(0);
  const [loadingStarter, setLoadingStarter] = useState(false);
  const [loadingRepoFiles, setLoadingRepoFiles] = useState(false);
  const [readRepoBeforeAi, setReadRepoBeforeAi] = useState(true);
  const [solvingAi, setSolvingAi] = useState(false);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [testingPy, setTestingPy] = useState(false);
  const [pyTestResult, setPyTestResult] = useState<PyTestResultState | null>(null);

  // GitHub Push & LMS Submit controls
  const [repoName, setRepoName] = useState(githubConfig.defaultRepo || "");
  const [repoOwner, setRepoOwner] = useState<string>("");
  const [branch, setBranch] = useState(githubConfig.defaultBranch || "main");
  const [folderPath, setFolderPath] = useState(githubConfig.defaultFolder || "");
  const [existingLink, setExistingLink] = useState("");
  const userPickedRepoRef = useRef(Boolean(githubConfig.defaultRepo));
  const [showRepoList, setShowRepoList] = useState(false);
  const [repoFolders, setRepoFolders] = useState<string[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [showFolderList, setShowFolderList] = useState(false);
  const [folderSearch, setFolderSearch] = useState("");
  const [foldersTruncated, setFoldersTruncated] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [repoSearch, setRepoSearch] = useState("");
  const readLs = (k: string): string[] => {
    try {
      const v = JSON.parse(localStorage.getItem(k) || "[]");
      return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  };
  const [recentRepos, setRecentRepos] = useState<string[]>(() => readLs("lms_recent_repos"));
  const [starredRepos, setStarredRepos] = useState<string[]>(() => readLs("lms_star_repos"));
  const rememberRepo = (fullName: string) => {
    setRecentRepos((prev) => {
      const next = [fullName, ...prev.filter((x) => x !== fullName)].slice(0, 8);
      try {
        localStorage.setItem("lms_recent_repos", JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };
  const toggleStarRepo = (fullName: string) => {
    setStarredRepos((prev) => {
      const next = prev.includes(fullName)
        ? prev.filter((x) => x !== fullName)
        : [fullName, ...prev];
      try {
        localStorage.setItem("lms_star_repos", JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };
  const pickRepo = (r: GithubRepoSummary) => {
    setRepoOwner(r.owner);
    setRepoName(r.name);
    setBranch(r.defaultBranch || "main");
    userPickedRepoRef.current = true;
    setExistingLink(r.fullName);
    setShowRepoList(false);
    rememberRepo(r.fullName);
    onToast("info", `Sẽ cập nhật vào ${r.fullName} (${r.defaultBranch})`);
  };
  const effectiveOwner =
    repoOwner ||
    githubRepos.find((r) => r.name.toLowerCase() === repoName.trim().toLowerCase())?.owner ||
    githubUser?.login ||
    "";

  const loadRepoFolders = useCallback(async () => {
    if (!githubConfig.token.trim() || !effectiveOwner || !repoName.trim()) {
      setRepoFolders([]);
      return;
    }
    setLoadingFolders(true);
    try {
      const res = await listGithubFoldersApi(githubConfig.token, {
        owner: effectiveOwner,
        repo: repoName.trim(),
        branch: branch.trim() || undefined,
      });
      if (res.ok) {
        setRepoFolders(res.folders ?? []);
        setFoldersTruncated(Boolean(res.truncated));
      } else {
        setRepoFolders([]);
      }
    } catch {
      setRepoFolders([]);
    } finally {
      setLoadingFolders(false);
    }
  }, [githubConfig.token, effectiveOwner, repoName, branch]);

  useEffect(() => {
    const t = setTimeout(() => {
      loadRepoFolders();
    }, 500);
    return () => clearTimeout(t);
  }, [loadRepoFolders]);

  const folderChildren = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const f of repoFolders) {
      const idx = f.lastIndexOf("/");
      const parent = idx >= 0 ? f.slice(0, idx) : "";
      const arr = map.get(parent);
      if (arr) arr.push(f);
      else map.set(parent, [f]);
    }
    return map;
  }, [repoFolders]);

  const visibleTreeRows = useMemo(() => {
    const rows: Array<{ path: string; name: string; depth: number; childCount: number }> = [];
    const walk = (parent: string, depth: number) => {
      for (const p of folderChildren.get(parent) ?? []) {
        const kids = folderChildren.get(p)?.length ?? 0;
        rows.push({ path: p, name: p.slice(p.lastIndexOf("/") + 1), depth, childCount: kids });
        if (kids > 0 && expandedFolders.has(p)) walk(p, depth + 1);
      }
    };
    walk("", 0);
    return rows;
  }, [folderChildren, expandedFolders]);

  const toggleFolderExpand = (p: string) =>
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });

  const expandToCurrentFolder = () => {
    if (!folderPath) return;
    const parts = folderPath.split("/");
    const next = new Set(expandedFolders);
    for (let i = 1; i < parts.length; i += 1) next.add(parts.slice(0, i).join("/"));
    setExpandedFolders(next);
  };

  const filteredFolders = useMemo(() => {
    const q = folderSearch.trim().toLowerCase();
    return repoFolders.filter((f) => !q || f.toLowerCase().includes(q)).slice(0, 300);
  }, [repoFolders, folderSearch]);

  const filteredRepos = useMemo(() => {
    const q = (repoSearch.trim() || existingLink.trim()).toLowerCase();
    const isUrl = /^https?:\/\//i.test(q);
    const list = githubRepos.filter(
      (r) => !q || isUrl ? true : r.fullName.toLowerCase().includes(q)
    );
    const rank = (r: GithubRepoSummary) =>
      (starredRepos.includes(r.fullName) ? 0 : recentRepos.includes(r.fullName) ? 1 : 2) * 1e13 -
      (Date.parse(r.updatedAt) || 0);
    return [...list].sort((a, b) => rank(a) - rank(b)).slice(0, 40);
  }, [existingLink, repoSearch, githubRepos, starredRepos, recentRepos]);
  const [commitMessage, setCommitMessage] = useState("Complete homework solution");
  const commitEditedRef = useRef(false);
  const [showAdvancedGit, setShowAdvancedGit] = useState(false);
  const [manualSubmitUrl, setManualSubmitUrl] = useState("");
  const [pushing, setPushing] = useState(false);
  const [submittingLms, setSubmittingLms] = useState(false);
  const [orderingId, setOrderingId] = useState<string | null>(null);

  const fetchAndCacheSession = useCallback(
    async (sid: string, forceRefresh = false) => {
      if (!forceRefresh) {
        const existingInflight = HW_SESSION_INFLIGHT.get(sid);
        if (existingInflight) return existingInflight;
      }
      const p = fetchSessionHomeworks(config, sid, forceRefresh)
        .then((res) => {
          if (res.ok) {
            HW_SESSION_CLIENT_CACHE.set(sid, {
              expiresAt: Date.now() + HW_CLIENT_CACHE_TTL_MS,
              items: res.items ?? [],
              submissions: res.submissions ?? [],
              teacherReviews: res.teacherReviews ?? [],
              sessionTeacherNote: res.sessionResult?.teacherNote ?? null,
              orderOptions: res.orderOptions ?? [],
              sessionClosed: Boolean(res.sessionResult?.closedAt),
              canOrder: Boolean(res.canOrder),
              defaultDueAt: res.defaultDueAt ?? null,
            });
          }
          return res;
        })
        .finally(() => {
          HW_SESSION_INFLIGHT.delete(sid);
        });
      HW_SESSION_INFLIGHT.set(sid, p);
      return p;
    },
    [config]
  );

  const prefetchSessionHomework = useCallback(
    (sid: string) => {
      if (!sid || !config.accessToken.trim()) return;
      const cached = HW_SESSION_CLIENT_CACHE.get(sid);
      if (cached && cached.expiresAt > Date.now()) return;
      if (HW_SESSION_INFLIGHT.has(sid)) return;
      void fetchAndCacheSession(sid, false).catch(() => {});
    },
    [config.accessToken, fetchAndCacheSession]
  );

  const loadSessionHomework = useCallback(
    async (sid: string, forceRefresh = false) => {
      const seq = ++sessionReqSeqRef.current;
      selectedSessionIdRef.current = sid;
      setSelectedSessionId(sid);
      const cached = !forceRefresh ? HW_SESSION_CLIENT_CACHE.get(sid) : null;
      if (cached && cached.expiresAt > Date.now()) {
        setLoadingSessionHw(false);
        setItems(cached.items);
        setSubmissions(cached.submissions);
        setTeacherReviews(cached.teacherReviews);
        setSessionTeacherNote(cached.sessionTeacherNote);
        setOrderOptions(cached.orderOptions);
        setSessionClosed(cached.sessionClosed);
        setCanOrder(cached.canOrder);
        setDefaultDueAt(cached.defaultDueAt);
        setSelectedHwId((prev) =>
          prev && cached.items.some((i) => i.id === prev) ? prev : cached.items[0]?.id ?? null
        );
        return;
      }

      setLoadingSessionHw(true);
      try {
        const res = await fetchAndCacheSession(sid, forceRefresh);
        if (seq !== sessionReqSeqRef.current) return;
        onTraces(res.traces);
        if (res.ok) {
          const list = res.items ?? [];
          setItems(list);
          setSubmissions(res.submissions ?? []);
          setTeacherReviews(res.teacherReviews ?? []);
          setSessionTeacherNote(res.sessionResult?.teacherNote ?? null);
          setOrderOptions(res.orderOptions ?? []);
          setSessionClosed(Boolean(res.sessionResult?.closedAt));
          setCanOrder(Boolean(res.canOrder));
          setDefaultDueAt(res.defaultDueAt ?? null);
          setSelectedHwId((prev) =>
            prev && list.some((i) => i.id === prev) ? prev : list[0]?.id ?? null
          );
        } else {
          onToast("error", res.error || "Không tải được bài tập của buổi này.");
        }
      } catch (err) {
        if (seq === sessionReqSeqRef.current) {
          onToast("error", err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === sessionReqSeqRef.current) {
          setLoadingSessionHw(false);
        }
      }
    },
    [fetchAndCacheSession, onToast, onTraces]
  );

  // Silently prefetch top 4 sessions in background so switching sessions is 0ms
  useEffect(() => {
    if (hwSessions.length === 0 || !config.accessToken.trim()) return;
    const toPrefetch = hwSessions
      .filter((s) => s.sessionId !== selectedSessionId)
      .slice(0, 4);
    const timer = setTimeout(() => {
      for (const s of toPrefetch) {
        prefetchSessionHomework(s.sessionId);
      }
    }, 180);
    return () => clearTimeout(timer);
  }, [config.accessToken, hwSessions, prefetchSessionHomework, selectedSessionId]);

  const handleScanCourse = useCallback(
    async (forceRefresh = false) => {
      if (!courseId || !config.accessToken.trim()) return;

      const pickPreferred = (list: CourseHomeworkSessionSummary[]) =>
        initialSessionId && list.some((s) => s.sessionId === initialSessionId)
          ? initialSessionId
          : list.find((s) => !s.closed && s.submittedCount < s.totalCount)?.sessionId ??
            list[0]?.sessionId ??
            null;

      const memCached = !forceRefresh ? HW_SCAN_CLIENT_CACHE.get(courseId) : null;
      const diskCached =
        !forceRefresh && !memCached ? readScanSessionStorage(courseId) : null;
      const hitSessions =
        memCached && memCached.expiresAt > Date.now() ? memCached.sessions : diskCached;

      if (hitSessions) {
        HW_SCAN_CLIENT_CACHE.set(courseId, {
          expiresAt: Date.now() + HW_CLIENT_CACHE_TTL_MS,
          sessions: hitSessions,
        });
        setHwSessions(hitSessions);
        const currentSid = selectedSessionIdRef.current;
        const alreadyValid =
          currentSid && hitSessions.some((s) => s.sessionId === currentSid);
        if (!alreadyValid) {
          const preferred = pickPreferred(hitSessions);
          if (preferred) {
            await loadSessionHomework(preferred, false);
          }
        }
        return;
      }

      const fallbackUnlocked = !initialSessionId
        ? [...sessionsRef.current]
            .filter((s) => !s.locked)
            .sort((a, b) => b.position - a.position)[0]?.id ?? null
        : null;
      if (fallbackUnlocked && !selectedSessionIdRef.current) {
        void loadSessionHomework(fallbackUnlocked, false);
      }

      setScanning(true);
      try {
        const res = await scanCourseHomeworks(config, courseId, forceRefresh);
        onTraces(res.traces);
        if (res.ok && res.sessionsWithHomework) {
          HW_SCAN_CLIENT_CACHE.set(courseId, {
            expiresAt: Date.now() + HW_CLIENT_CACHE_TTL_MS,
            sessions: res.sessionsWithHomework,
          });
          writeScanSessionStorage(courseId, res.sessionsWithHomework);
          setHwSessions(res.sessionsWithHomework);
          const currentSid = selectedSessionIdRef.current;
          const keepCurrent =
            !forceRefresh &&
            currentSid &&
            currentSid !== fallbackUnlocked &&
            res.sessionsWithHomework.some((s) => s.sessionId === currentSid);
          if (!keepCurrent) {
            const preferred = pickPreferred(res.sessionsWithHomework);
            if (preferred && (forceRefresh || preferred !== currentSid)) {
              await loadSessionHomework(preferred, forceRefresh);
            }
          }
        }
      } catch (err) {
        onToast("error", err instanceof Error ? err.message : String(err));
      } finally {
        setScanning(false);
      }
    },
    [config, courseId, initialSessionId, loadSessionHomework, onToast, onTraces]
  );

  // Reset stale session/homework state immediately when switching to a different course
  const prevCourseIdRef = useRef<string | null>(courseId);
  useEffect(() => {
    if (prevCourseIdRef.current !== courseId) {
      prevCourseIdRef.current = courseId;
      selectedSessionIdRef.current = initialSessionId ?? null;
      setHwSessions([]);
      setSelectedSessionId(initialSessionId ?? null);
      setItems([]);
      setSubmissions([]);
      setTeacherReviews([]);
      setSessionTeacherNote(null);
      setSelectedHwId(null);
    }
  }, [courseId, initialSessionId]);

  useEffect(() => {
    if (initialSessionId) {
      void loadSessionHomework(initialSessionId, false);
    }
  }, [initialSessionId, loadSessionHomework]);

  useEffect(() => {
    if (courseId && config.accessToken.trim()) {
      void handleScanCourse(false);
    }
  }, [courseId, config.accessToken, handleScanCourse]);

  const selectedHw = useMemo(
    () => items.find((i) => i.id === selectedHwId) ?? items[0] ?? null,
    [items, selectedHwId]
  );

  useEffect(() => {
    selectedHwIdRef.current = selectedHw?.id ?? null;
  }, [selectedHw?.id]);

  const selectedSessionMeta = useMemo(() => {
    const fromScan = hwSessions.find((s) => s.sessionId === selectedSessionId);
    if (fromScan) return fromScan;
    const fromCourse = sessions.find((s) => s.id === selectedSessionId);
    return fromCourse
      ? {
          sessionId: fromCourse.id,
          sessionName: fromCourse.name,
          position: fromCourse.position,
          totalCount: items.length,
          submittedCount: 0,
          progressPct: 0,
          canOrder,
          defaultDueAt,
          closed: sessionClosed,
          sessionResultStatus: null,
        }
      : null;
  }, [canOrder, defaultDueAt, hwSessions, items.length, selectedSessionId, sessionClosed, sessions]);

  // Persist unsaved editor files per homework ID so switching Bài 1 <-> Bài 2 is instant & lossless
  useEffect(() => {
    const hid = selectedHwIdRef.current;
    if (!hid || files.length === 0) return;
    HW_FILES_DRAFT_CACHE.set(hid, { files, repoBaseline });
  }, [files, repoBaseline]);

  // Restore cached files or reset when switching homework item
  useEffect(() => {
    if (!selectedHw) return;
    setManualSubmitUrl(selectedHw.completion?.githubUrl || "");
    setAiSummary(null);
    setPyTestResult(null);
    const savedDraft = HW_FILES_DRAFT_CACHE.get(selectedHw.id);
    if (savedDraft) {
      setFiles(savedDraft.files);
      setRepoBaseline(savedDraft.repoBaseline);
    } else {
      setFiles([]);
      setRepoBaseline({});
    }
    setActiveFileIdx(0);
    if (!githubConfig.defaultRepo && !userPickedRepoRef.current) {
      const m = selectedHw.description.match(/([A-Za-z0-9_]+_IT\d+_Session\d+_TH\d+)/i);
      if (m?.[1]) {
        setRepoName(m[1]);
      } else {
        setRepoName(
          `LMS_S${selectedSessionMeta?.position ?? "0"}_Bai${selectedHw.position ?? "1"}`
        );
      }
    }
  }, [selectedHw?.id]);

  const extraStripPhrases = useMemo(
    () =>
      customStripInput
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    [customStripInput]
  );

  const renderedLines = useMemo(
    () => computeStruckLines(selectedHw?.description ?? "", extraStripPhrases),
    [selectedHw?.description, extraStripPhrases]
  );

  const struckCount = useMemo(
    () => renderedLines.filter((l) => l.struck).length,
    [renderedLines]
  );

  const hwSubmissions = useMemo(
    () =>
      selectedHw
        ? submissions.filter((s) => s.homeworkId === selectedHw.id)
        : [],
    [selectedHw, submissions]
  );

  const handleFetchStarter = async (url: string): Promise<GithubFileInput[]> => {
    setLoadingStarter(true);
    try {
      const res = await fetchGithubStarterApi(url, githubConfig.token || undefined);
      if (res.ok && res.files && res.files.length > 0) {
        setFiles(res.files);
        setActiveFileIdx(0);
        onToast("success", `Đã tải ${res.files.length} tệp khởi đầu từ GitHub.`);
        return res.files;
      }
      onToast("info", "Không tìm thấy tệp khởi đầu tại đường dẫn GitHub này.");
      return [];
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
      return [];
    } finally {
      setLoadingStarter(false);
    }
  };

  const isPythonTestPath = (p: string) =>
    /(?:^|\/)(?:kiem_tra[^/]*|test_[^/]+|[^/]+_test|tests?)\.py$/i.test(p);

  const hasPythonTestFile = (list: GithubFileInput[]) =>
    list.some((f) => isPythonTestPath(f.path));

  const handleRunPythonTest = async (filesOverride?: GithubFileInput[]) => {
    const targetFiles = filesOverride ?? files;
    if (targetFiles.length === 0) return;
    setTestingPy(true);
    setPyTestResult(null);
    try {
      const res = await testPythonHomeworkApi({ files: targetFiles });
      const resultObj = {
        ok: Boolean(res.ok),
        syntaxOk: res.syntaxOk,
        ranTestFile: res.ranTestFile ?? null,
        testRuns: res.testRuns ?? [],
        totalPassedItems: res.totalPassedItems ?? 0,
        totalFailedItems: res.totalFailedItems ?? 0,
        stdout: res.stdout || "",
        stderr: res.stderr || res.error || "",
        durationMs: res.durationMs,
      };
      setPyTestResult(resultObj);
      if (resultObj.ok) {
        const countInfo =
          resultObj.totalPassedItems > 0 ? ` (${resultObj.totalPassedItems} mục đạt)` : "";
        onToast(
          "success",
          resultObj.ranTestFile
            ? `Test PASS ✓${countInfo} · ${resultObj.ranTestFile} (${resultObj.durationMs ?? 0}ms)`
            : `Kiểm tra cú pháp Python PASS ✓ (${resultObj.durationMs ?? 0}ms)`
        );
      } else {
        onToast("error", "Test Python phát hiện lỗi — xem chi tiết từng mục hoặc bấm 'Gửi lỗi cho AI tự sửa'.");
      }
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setTestingPy(false);
    }
  };

  const handleLoadExistingRepoFiles = async (silent = false): Promise<GithubFileInput[]> => {
    if (!githubConfig.token.trim() || !effectiveOwner || !repoName.trim()) {
      if (!silent) onToast("error", "Hãy kết nối GitHub Token và chọn Repo trước.");
      return [];
    }
    setLoadingRepoFiles(true);
    try {
      const res = await fetchGithubFolderFilesApi(githubConfig.token, {
        owner: effectiveOwner,
        repo: repoName.trim(),
        branch: branch.trim() || undefined,
        folderPath: folderPath.trim(),
      });
      if (res.ok && res.files) {
        if (res.files.length > 0) {
          const baseMap: Record<string, string> = {};
          for (const f of res.files) baseMap[f.path] = f.content;
          setRepoBaseline(baseMap);
          let mergedAfterLoad: GithubFileInput[] = res.files;
          setFiles((prev) => {
            const map = new Map<string, GithubFileInput>();
            for (const f of res.files!) map.set(f.path, f);
            for (const pf of prev) {
              if (!map.has(pf.path)) map.set(pf.path, pf);
            }
            mergedAfterLoad = Array.from(map.values());
            return mergedAfterLoad;
          });
          setActiveFileIdx(0);
          if (!silent) {
            onToast(
              "success",
              `Đã đọc ${res.files.length} tệp có sẵn từ ${effectiveOwner}/${repoName}${folderPath ? "/" + folderPath : ""}!`
            );
            if (hasPythonTestFile(res.files)) {
              void handleRunPythonTest(res.files);
            }
          }
        } else if (!silent) {
          onToast("info", "Thư mục/repo này hiện chưa có tệp code nào.");
        }
        return res.files;
      }
      if (!silent) onToast("error", res.error || "Không đọc được tệp từ repo.");
      return [];
    } catch (err) {
      if (!silent) onToast("error", err instanceof Error ? err.message : String(err));
      return [];
    } finally {
      setLoadingRepoFiles(false);
    }
  };

  const handleAiSolveHomework = async (overrideExtraNote?: string, isFixFromTest = false) => {
    if (!selectedHw) return;
    if (!isAiReady) {
      onToast("error", "Chưa nhập AI API Key. Mở tab Cài Đặt để cấu hình trước.");
      onOpenSettings();
      return;
    }

    const targetHwId = selectedHw.id;
    setSolvingAi(true);
    setAiSummary(null);
    setPyTestResult(null);
    try {
      // 1. If fixing a failed test, pass the CURRENT editor files (exact broken code + read-only test file) so AI fixes the real error!
      // Otherwise, read existing files from the selected GitHub repo/folder first.
      let existingRepoFiles: GithubFileInput[] = [];
      if (isFixFromTest && files.length > 0) {
        existingRepoFiles = files;
      } else if (readRepoBeforeAi && githubConfig.token.trim() && effectiveOwner && repoName.trim()) {
        existingRepoFiles = await handleLoadExistingRepoFiles(true);
      }

      // 2. Only auto-fetch starter files from LMS GitHub link if repo/folder had NO files yet
      let starterForAi = existingRepoFiles.length > 0 ? [] : files;
      if (
        existingRepoFiles.length === 0 &&
        starterForAi.length === 0 &&
        selectedHw.starterUrls &&
        selectedHw.starterUrls.length > 0
      ) {
        starterForAi = await handleFetchStarter(selectedHw.starterUrls[0]);
      }

      const res = await solveHomeworkWithAiApi({
        aiConfig,
        title: selectedHw.title,
        description: selectedHw.description,
        courseName: course?.name,
        sessionName: selectedSessionMeta?.sessionName,
        sessionPosition: selectedSessionMeta?.position,
        starterFiles: starterForAi,
        existingRepoFiles: existingRepoFiles.length > 0 ? existingRepoFiles : undefined,
        extraInstruction: overrideExtraNote ?? extraAiNote,
        customStripLines: extraStripPhrases,
      });
      onTraces(res.traces);

      // Guard against switching homework tab while AI request was in flight
      if (selectedHwIdRef.current !== targetHwId) return;

      if (res.ok && res.files && res.files.length > 0) {
        // Merge: existing repo files -> starter files -> AI updated files
        // NEVER let AI overwrite an existing test file (kiem_tra.py / test_*.py) so tests stay 100% genuine!
        const mergedMap = new Map<string, GithubFileInput>();
        const protectedTestPaths = new Set<string>();
        for (const ef of existingRepoFiles) {
          if (ef.path) {
            mergedMap.set(ef.path, ef);
            if (isPythonTestPath(ef.path)) protectedTestPaths.add(ef.path.toLowerCase());
          }
        }
        for (const sf of starterForAi) {
          if (sf.path && !mergedMap.has(sf.path)) {
            mergedMap.set(sf.path, sf);
            if (isPythonTestPath(sf.path)) protectedTestPaths.add(sf.path.toLowerCase());
          }
        }
        for (const af of res.files) {
          if (af.path && !protectedTestPaths.has(af.path.toLowerCase())) {
            mergedMap.set(af.path, af);
          }
        }
        const mergedList = Array.from(mergedMap.values());
        setFiles(mergedList);
        setActiveFileIdx(0);
        if (res.suggestedRepoName && !githubConfig.defaultRepo && !userPickedRepoRef.current) {
          setRepoName(res.suggestedRepoName);
        }
        if (res.commitMessage && !commitEditedRef.current) setCommitMessage(res.commitMessage);
        setAiSummary(
          `AI (${res.usedModel}, ${((res.durationMs ?? 0) / 1000).toFixed(1)}s) đã sinh/cập nhật ${res.files.length} tệp (tổng ${mergedList.length} tệp${
            existingRepoFiles.length > 0 ? `, đã đọc ${existingRepoFiles.length} tệp cũ trong repo` : ""
          }) · Đã gạch bỏ ${res.removedPolicyLines?.length ?? 0} dòng quy định AI. ${res.summary ?? ""}`
        );
        if (hasPythonTestFile(mergedList)) {
          onToast("success", `AI đã giải xong ${res.files.length} tệp! Đang chạy file test có sẵn...`);
          void handleRunPythonTest(mergedList);
        } else {
          onToast("success", `AI đã giải xong ${res.files.length} tệp! Kiểm tra rồi bấm Push GitHub.`);
        }
      } else {
        onToast("error", res.error || "AI không giải được bài tập này.");
      }
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSolvingAi(false);
    }
  };

  const handlePushGithub = async (andSubmitToLms: boolean) => {
    if (!githubConfig.token.trim()) {
      onToast("error", "Chưa nhập GitHub Token (PAT). Mở tab Cài Đặt để nhập token GitHub.");
      onOpenSettings();
      return;
    }
    if (!repoName.trim()) {
      onToast("error", "Hãy nhập hoặc chọn tên Repository GitHub.");
      return;
    }
    if (files.length === 0) {
      onToast("error", "Chưa có tệp code nào. Hãy bấm 'AI Giải Bài Tập' hoặc thêm tệp trước.");
      return;
    }

    setPushing(true);
    try {
      const pushRes = await pushGithubFilesApi(githubConfig.token, {
        owner:
          repoOwner ||
          githubRepos.find((r) => r.name.toLowerCase() === repoName.trim().toLowerCase())?.owner ||
          githubUser?.login,
        repo: repoName.trim(),
        branch: branch.trim() || "main",
        folderPath: folderPath.trim(),
        commitMessage: commitMessage.trim() || `Submit ${selectedHw?.title ?? "homework"}`,
        files,
        createIfMissing: !repoOwner,
      });
      onTraces(pushRes.traces);

      if (!pushRes.ok || !pushRes.submitUrl) {
        onToast("error", pushRes.error || "Push lên GitHub thất bại.");
        return;
      }

      setManualSubmitUrl(pushRes.submitUrl);
      if (pushRes.owner && pushRes.repo) rememberRepo(`${pushRes.owner}/${pushRes.repo}`);
      onToast(
        "success",
        `Đã đẩy ${pushRes.pushedFiles?.length ?? files.length} tệp lên ${pushRes.owner}/${pushRes.repo}!`
      );

      // Refresh repos dropdown silently if a new repo was created
      listGithubReposApi(githubConfig.token)
        .then((r) => {
          if (r.ok && r.repos) onUpdateGithubRepos(r.repos);
        })
        .catch(() => {});

      if (andSubmitToLms && selectedHw && selectedSessionId) {
        await handleSubmitUrlToLms(pushRes.submitUrl, pushRes.branch || branch || "main");
      }
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setPushing(false);
    }
  };

  const handleSubmitUrlToLms = async (urlOverride?: string, branchOverride?: string) => {
    if (!selectedHw || !selectedSessionId) return;
    const targetUrl = (urlOverride ?? manualSubmitUrl).trim();
    if (!targetUrl) {
      onToast("error", "Hãy nhập link GitHub (hoặc bấm Push GitHub) trước khi nộp lên LMS.");
      return;
    }
    setSubmittingLms(true);
    try {
      const res = await submitLmsHomework(config, {
        sessionId: selectedSessionId,
        homeworkId: selectedHw.id,
        githubUrl: targetUrl,
        branch: branchOverride || branch || "main",
      });
      onTraces(res.traces);
      if (res.ok) {
        onToast("success", `Nộp bài "${selectedHw.title}" lên Rikkei LMS thành công! ✓`);
        await loadSessionHomework(selectedSessionId, true);
      } else {
        onToast("error", res.error || "Nộp bài lên LMS thất bại.");
      }
    } catch (err) {
      onToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingLms(false);
    }
  };

  const handleOrderExtraHw = async (homeworkId: string) => {
    if (!selectedSessionId) return;
    setOrderingId(homeworkId);
    try {
      const res = await orderLmsHomework(config, { sessionId: selectedSessionId, homeworkId });
      onTraces(res.traces);
      if (res.ok) {
        onToast("success", "Đã bốc thêm bài tập thành công!");
        await loadSessionHomework(selectedSessionId, true);
      } else {
        onToast("error", res.error || "Không bốc được bài tập.");
      }
    } finally {
      setOrderingId(null);
    }
  };

  const handleAddFileByName = (clean: string) => {
    if (!clean) return;
    setFiles((prev) => [...prev, { path: clean, content: "" }]);
    setActiveFileIdx(files.length);
  };

  const handleAiFixFromTest = () => {
    if (!pyTestResult) return;
    const failedList = (pyTestResult.testRuns ?? [])
      .flatMap((r) => r.failedItems.map((it) => `[${r.file}] ${it}`))
      .join("\n");
    const fixPrompt = [
      "Dựa vào file test có sẵn (TUYỆT ĐỐI KHÔNG sửa file test!), hãy sửa code bài làm để PASS 100% các test đang lỗi sau:",
      failedList ? `Các mục lỗi:\n${failedList}` : "",
      `Chi tiết log lỗi:\n${(pyTestResult.stdout + "\n" + pyTestResult.stderr).trim().slice(0, 2200)}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    setExtraAiNote(fixPrompt);
    handleAiSolveHomework(fixPrompt, true);
  };

  const handleAiFixFromTeacherReview = (reviewText: string, reviewerLabel?: string) => {
    const cleanText = reviewText.trim();
    if (!cleanText) return;
    const fixPrompt =
      `NHẬN XÉT CHẤM BÀI TỪ ${reviewerLabel ? reviewerLabel.toUpperCase() : "GIẢNG VIÊN"}:\n` +
      `${cleanText}\n\n` +
      `YÊU CẦU BẮT BUỘC: Hãy đọc kỹ code hiện tại, giữ nguyên các phần đã làm đúng và sửa triệt để TẤT CẢ lỗi/góp ý mà giảng viên đã nêu ở trên. Tuyệt đối KHÔNG sửa file test (nếu có).`;
    setExtraAiNote(fixPrompt);
    handleAiSolveHomework(fixPrompt, files.length > 0);
  };

  if (!courseId) {
    return (
      <div className="empty-state" style={{ height: "100%" }}>
        <FileCode2 size={34} style={{ opacity: 0.45 }} />
        <div style={{ fontSize: 14, fontWeight: 600 }}>Chọn một khóa học ở cột trái để mở Bài tập LMS</div>
        <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
          Hỗ trợ đọc đề trực tiếp, tự gạch bỏ câu quy định AI-0/0đ, sinh code đa tệp bằng AI, đẩy lên GitHub bằng PAT và nộp thẳng lên Rikkei LMS.
        </div>
      </div>
    );
  }

  return (
    <div className="hw-layout">
      {/* Top strip: sessions with homework in this course */}
      <div className="hw-sessions-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
          <span style={{ fontWeight: 700, fontSize: 13 }}>Buổi có bài tập:</span>
          <button
            type="button"
            className="btn btn-xs"
            onClick={() => handleScanCourse(true)}
            disabled={scanning}
          >
            {scanning ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
            Quét lại
          </button>
        </div>

        <div className="hw-session-chips">
          {scanning && hwSessions.length === 0 ? (
            <>
              <span style={{ fontSize: 12, color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <Loader2 size={12} className="spin" /> Đang quét nhanh BTVN...
              </span>
              {[...sessions]
                .filter((s) => !s.locked)
                .sort((a, b) => b.position - a.position)
                .slice(0, 8)
                .map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    className={`hw-session-chip ${s.id === selectedSessionId ? "active" : ""}`}
                    onMouseEnter={() => prefetchSessionHomework(s.id)}
                    onClick={() => loadSessionHomework(s.id)}
                  >
                    <span style={{ fontWeight: 700 }}>S{s.position}</span>
                    <span className="hw-chip-name">{s.name}</span>
                  </button>
                ))}
            </>
          ) : hwSessions.length === 0 ? (
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              Chưa thấy buổi mở nào có BTVN. Chọn buổi thủ công ở menu:
              <select
                className="select"
                style={{ width: 220, marginLeft: 8, display: "inline-block" }}
                value={selectedSessionId ?? ""}
                onChange={(e) => e.target.value && loadSessionHomework(e.target.value)}
              >
                <option value="">-- Chọn buổi học --</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    S{s.position} · {s.name}
                  </option>
                ))}
              </select>
            </span>
          ) : (
            hwSessions.map((hs) => {
              const active = hs.sessionId === selectedSessionId;
              const done = hs.totalCount > 0 && hs.submittedCount >= hs.totalCount;
              return (
                <button
                  key={hs.sessionId}
                  type="button"
                  className={`hw-session-chip ${active ? "active" : ""}`}
                  onMouseEnter={() => prefetchSessionHomework(hs.sessionId)}
                  onClick={() => loadSessionHomework(hs.sessionId)}
                >
                  <span style={{ fontWeight: 700 }}>S{hs.position}</span>
                  <span className="hw-chip-name">{hs.sessionName}</span>
                  <span className={`badge ${done ? "badge-success" : hs.closed ? "badge-danger" : "badge-accent"}`}>
                    {hs.submittedCount}/{hs.totalCount}
                    {hs.closed ? " 🔒" : ""}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Main 2-panel split: keep mounted when switching sessions to avoid Monaco teardown jank */}
      {loadingSessionHw && items.length === 0 ? (
        <div className="empty-state" style={{ flex: 1 }}>
          <Loader2 size={24} className="spin" style={{ color: "var(--accent)" }} />
          <div>Đang tải đề bài tập từ Rikkei LMS...</div>
        </div>
      ) : items.length === 0 ? (
        <div className="empty-state" style={{ flex: 1 }}>
          <FileCode2 size={28} style={{ opacity: 0.45 }} />
          <div>Buổi này chưa có bài tập được giao.</div>
        </div>
      ) : (
        <div className="hw-split" style={{ opacity: loadingSessionHw ? 0.65 : 1, transition: "opacity 0.12s ease" }}>
          {/* LEFT: Homework Picker + Prompt Viewer with AI-0 Striker */}
          <div className="hw-pane">
            <div className="hw-item-tabs">
              {items.map((item, idx) => {
                const isSelected = selectedHw?.id === item.id;
                const passed = item.completion?.aiDecision === "PASS";
                const submitted = (item.submissionCount ?? 0) > 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`btn btn-xs ${isSelected ? "btn-primary" : ""}`}
                    onClick={() => setSelectedHwId(item.id)}
                  >
                    Bài {item.position ?? idx + 1}
                    {item.difficultyLevel ? ` (${item.difficultyLevel})` : ""}
                    {passed ? " ✓" : submitted ? " •" : ""}
                  </button>
                );
              })}

              {canOrder && orderOptions.some((o) => !o.assigned) && (
                <select
                  className="select"
                  style={{ width: "auto", padding: "3px 8px", fontSize: 11.5 }}
                  value=""
                  disabled={orderingId !== null}
                  onChange={(e) => e.target.value && handleOrderExtraHw(e.target.value)}
                >
                  <option value="">+ Bốc thêm bài tập...</option>
                  {orderOptions
                    .filter((o) => !o.assigned)
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        [{o.difficultyLevel}] {o.title}
                      </option>
                    ))}
                </select>
              )}
            </div>

            {selectedHw && (
              <div className="hw-prompt-scroll">
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>{selectedHw.title}</h3>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                      {selectedHw.difficultyLevel && (
                        <span className="badge badge-purple">{selectedHw.difficultyLevel}</span>
                      )}
                      <span className="badge">
                        Lượt nộp: {selectedHw.submissionCount ?? 0}/{selectedHw.maxSubmissions ?? 2}
                      </span>
                      {defaultDueAt && (
                        <span className="badge badge-warning">
                          <Clock size={10} /> Hạn: {formatDue(defaultDueAt)}
                        </span>
                      )}
                      {sessionClosed && (
                        <span className="badge badge-danger">
                          <Lock size={10} /> Đã khóa nộp
                        </span>
                      )}
                    </div>
                  </div>

                  {selectedHw.starterUrls && selectedHw.starterUrls.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-xs btn-success"
                      onClick={() => handleFetchStarter(selectedHw.starterUrls![0])}
                      disabled={loadingStarter}
                    >
                      {loadingStarter ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                      Tải code mẫu GitHub
                    </button>
                  )}
                </div>

                {/* AI-0 / "sử dụng AI - 0đ" Striker Banner */}
                <div className="ai-striker-bar">
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
                    <Scissors size={13} style={{ color: "var(--danger)" }} />
                    <span>
                      Bộ lọc gạch bỏ câu quy định AI / 0đ:{" "}
                      <b style={{ color: struckCount > 0 ? "var(--success)" : "var(--text-secondary)" }}>
                        đã gạch bỏ {struckCount} dòng
                      </b>{" "}
                      trước khi gửi AI
                    </span>
                  </div>
                  <input
                    type="text"
                    className="input"
                    style={{ marginTop: 6, fontSize: 11.5, padding: "5px 8px" }}
                    placeholder="Gạch bỏ thêm cụm từ khác (phân cách bằng dấu phẩy, vd: 0đ, tự làm, cấm AI)..."
                    value={customStripInput}
                    onChange={(e) => setCustomStripInput(e.target.value)}
                  />
                </div>

                {/* Rendered Assignment Description with Visual Strikethrough */}
                <div className="hw-description-box">
                  {renderedLines.map((ln) =>
                    ln.struck ? (
                      <div key={ln.lineNumber} className="struck-ai-line" title="Đã tự động gạch bỏ khỏi prompt gửi AI">
                        <span className="struck-tag">ĐÃ GẠCH BỎ</span>
                        <del>{ln.original}</del>
                      </div>
                    ) : (
                      <div key={ln.lineNumber} className="hw-desc-line">
                        {ln.original || "\u00A0"}
                      </div>
                    )
                  )}
                </div>

                {/* Teacher Reviews & 1-Click Send to AI Fix */}
                {(() => {
                  const relevantReviews = teacherReviews.filter(
                    (r) => !r.homeworkId || !selectedHw || r.homeworkId === selectedHw.id
                  );
                  const hasSessionNote = Boolean(sessionTeacherNote && sessionTeacherNote.trim());
                  if (relevantReviews.length === 0 && !hasSessionNote) return null;

                  const combinedFeedback = [
                    ...(hasSessionNote ? [`[Nhận xét chung buổi học]: ${sessionTeacherNote!.trim()}`] : []),
                    ...relevantReviews.map(
                      (r) =>
                        `[${r.reviewerName}${r.score !== undefined ? ` · Điểm ${r.score}` : ""}${r.status ? ` · ${r.status}` : ""}]: ${r.comment}`
                    ),
                  ]
                    .filter(Boolean)
                    .join("\n");

                  return (
                    <div
                      style={{
                        marginTop: 14,
                        padding: "12px 14px",
                        borderRadius: 12,
                        background:
                          "linear-gradient(135deg, rgba(245, 158, 11, 0.1) 0%, rgba(18, 22, 32, 0.92) 70%)",
                        border: "1px solid rgba(245, 158, 11, 0.4)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          flexWrap: "wrap",
                          marginBottom: 8,
                        }}
                      >
                        <div
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            fontWeight: 700,
                            fontSize: 12.5,
                            color: "#fbbf24",
                          }}
                        >
                          <MessageSquareText size={14} />
                          Nhận xét của Giảng viên ({relevantReviews.length + (hasSessionNote ? 1 : 0)})
                        </div>
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          disabled={solvingAi}
                          onClick={() => handleAiFixFromTeacherReview(combinedFeedback, "GIẢNG VIÊN")}
                          title="Gửi toàn bộ nhận xét giảng viên + code hiện tại cho AI tự sửa"
                        >
                          {solvingAi ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                          Gửi nhận xét GV cho AI sửa code
                        </button>
                      </div>

                      {hasSessionNote && (
                        <div
                          className="sub-history-card"
                          style={{ borderColor: "rgba(245, 158, 11, 0.3)", marginBottom: 6 }}
                        >
                          <div style={{ fontSize: 11, fontWeight: 700, color: "#fde68a", marginBottom: 3 }}>
                            Nhận xét chung buổi học
                          </div>
                          <div style={{ fontSize: 12, color: "var(--text-primary)", whiteSpace: "pre-wrap" }}>
                            {sessionTeacherNote}
                          </div>
                        </div>
                      )}

                      {relevantReviews.map((rev) => (
                        <div
                          key={rev.id}
                          className="sub-history-card"
                          style={{ borderColor: "rgba(245, 158, 11, 0.25)", marginBottom: 6 }}
                        >
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 6,
                              flexWrap: "wrap",
                            }}
                          >
                            <span style={{ fontWeight: 700, fontSize: 12, color: "#fde68a" }}>
                              {rev.reviewerName}
                            </span>
                            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                              {rev.score !== undefined && (
                                <span className="badge badge-warning">Điểm: {rev.score}</span>
                              )}
                              {rev.status && <span className="badge">{rev.status}</span>}
                              {rev.createdAt && (
                                <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                  {formatDue(rev.createdAt)}
                                </span>
                              )}
                            </div>
                          </div>
                          {rev.comment && (
                            <div
                              style={{
                                fontSize: 12,
                                color: "var(--text-primary)",
                                marginTop: 5,
                                whiteSpace: "pre-wrap",
                                lineHeight: 1.5,
                              }}
                            >
                              {rev.comment}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })()}

                {/* Past Submissions & AI Grader Feedback */}
                {hwSubmissions.length > 0 && (
                  <div style={{ marginTop: 14 }}>
                    <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
                      Lịch sử nộp bài ({hwSubmissions.length})
                    </div>
                    {hwSubmissions.map((sub) => (
                      <div key={sub._id} className="sub-history-card">
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                          <span className="badge">Lần #{sub.attemptNo ?? 1}</span>
                          {sub.aiScore !== undefined && (
                            <span
                              className={`badge ${
                                sub.aiDecision === "PASS" ? "badge-success" : "badge-danger"
                              }`}
                            >
                              AI chấm: {sub.aiScore}/{sub.aiMaxScore ?? 100} ({sub.aiDecision})
                            </span>
                          )}
                          {sub.githubUrl && (
                            <a
                              href={sub.githubUrl}
                              target="_blank"
                              rel="noreferrer"
                              style={{ color: "var(--accent)", fontSize: 11.5, display: "inline-flex", alignItems: "center", gap: 4 }}
                            >
                              Mở GitHub <ExternalLink size={11} />
                            </a>
                          )}
                        </div>
                        {sub.aiSummary && (
                          <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginTop: 5 }}>
                            {sub.aiSummary}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* RIGHT: AI Code Generator + Multi-File Editor + GitHub Push + LMS Submit */}
          <div className="hw-pane hw-right-pane">
            <div className="hw-action-header">
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", width: "100%" }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => handleAiSolveHomework()}
                  disabled={solvingAi || !selectedHw}
                >
                  {solvingAi ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                  {solvingAi ? "AI đang viết tiếp..." : "AI Giải Bài Tập (Viết tiếp file repo)"}
                </button>

                {hasPythonTestFile(files) && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => handleRunPythonTest()}
                    disabled={testingPy || solvingAi}
                    title="Chạy đúng file test có sẵn trong thư mục (kiem_tra.py, test_*.py...)"
                  >
                    {testingPy ? <Loader2 size={14} className="spin" /> : <FlaskConical size={14} />}
                    {testingPy ? "Đang chạy test..." : "Chạy file test"}
                  </button>
                )}

                <button
                  type="button"
                  className="btn"
                  onClick={() => handleLoadExistingRepoFiles(false)}
                  disabled={loadingRepoFiles || !repoName.trim() || !githubConfig.token.trim()}
                  title="Đọc toàn bộ file hiện có trong repo/folder đang chọn vào trình soạn thảo"
                >
                  {loadingRepoFiles ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
                  Đọc file repo
                </button>
              </div>

              <label className="check-pill" style={{ fontSize: 11.5 }}>
                <input
                  type="checkbox"
                  checked={readRepoBeforeAi}
                  onChange={() => setReadRepoBeforeAi((v) => !v)}
                />
                Đọc file có sẵn trong repo/folder rồi viết tiếp phần thiếu (giữ nguyên code cũ)
              </label>

              <input
                type="text"
                className="input"
                style={{ fontSize: 12 }}
                placeholder="Ghi chú thêm cho AI (tùy chọn, vd: Dùng Python 3.11, viết PHAN_TICH.md thật chi tiết...)"
                value={extraAiNote}
                onChange={(e) => setExtraAiNote(e.target.value)}
              />

              {aiSummary && (
                <div className="alert alert-success" style={{ padding: "7px 10px", fontSize: 12 }}>
                  <Bot size={14} style={{ flexShrink: 0 }} />
                  <span>{aiSummary}</span>
                </div>
              )}
            </div>

            {/* VS Code Mini Workbench (Monaco Editor + Explorer + Diff + Integrated Terminal) */}
            <VsCodeEditorPane
              files={files}
              activeFileIdx={activeFileIdx}
              repoBaseline={repoBaseline}
              isTestFile={isPythonTestPath}
              hasTestFiles={hasPythonTestFile(files)}
              testingPy={testingPy}
              solvingAi={solvingAi}
              pyTestResult={pyTestResult}
              onSelectFile={setActiveFileIdx}
              onChangeFileContent={(idx, content) => {
                setFiles((prev) =>
                  prev.map((item, i) => (i === idx ? { ...item, content } : item))
                );
              }}
              onDeleteFile={(idx) => {
                setFiles((prev) => prev.filter((_, i) => i !== idx));
                setActiveFileIdx(0);
              }}
              onAddFile={handleAddFileByName}
              onRunTests={() => handleRunPythonTest()}
              onAiFixFromTest={handleAiFixFromTest}
            />

            {/* GitHub Push & LMS Submit Box — Progressive Disclosure (UI/UX Pro Max) */}
            <div className="hw-submit-box">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 12.5 }}>
                  <Github size={14} style={{ color: "var(--purple)" }} />
                  Đẩy GitHub & Nộp LMS
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className={`btn btn-xs ${showAdvancedGit ? "btn-primary" : ""}`}
                    onClick={() => setShowAdvancedGit((v) => !v)}
                    title="Mở ô chỉnh tay Tên Repo / Thư mục / Branch"
                  >
                    <SlidersHorizontal size={11} />
                    Tùy chỉnh Repo/Branch
                  </button>
                  {githubUser ? (
                    <span className="badge badge-success">@{githubUser.login}</span>
                  ) : (
                    <button type="button" className="btn btn-xs btn-primary" onClick={onOpenSettings}>
                      Nhập GitHub Token
                    </button>
                  )}
                </div>
              </div>

              {showAdvancedGit && (
              <div className="hw-gh-grid">
                <div className="field">
                  <label className="field-label" htmlFor="hw-repo-input">
                    Tên Repo (chọn repo có sẵn hoặc tự tạo public nếu chưa có)
                  </label>
                  <input
                    id="hw-repo-input"
                    list="gh-repos-datalist"
                    type="text"
                    className="input mono"
                    placeholder="vd: KS25_IT301_Session22_TH01"
                    value={repoName}
                    onChange={(e) => {
                      const nextName = e.target.value;
                      setRepoName(nextName);
                      userPickedRepoRef.current = nextName.trim().length > 0;
                      setRepoOwner("");
                      const matched = githubRepos.find(
                        (r) =>
                          r.name.toLowerCase() === nextName.trim().toLowerCase() ||
                          r.fullName.toLowerCase() === nextName.trim().toLowerCase()
                      );
                      if (matched?.defaultBranch) {
                        setBranch(matched.defaultBranch);
                      }
                    }}
                  />
                  <datalist id="gh-repos-datalist">
                    {githubRepos.map((r) => (
                      <option key={r.id} value={r.name}>
                        {r.fullName} ({r.isPrivate ? "private" : "public"})
                      </option>
                    ))}
                  </datalist>
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="hw-folder-input">
                    Thư mục con (tùy chọn)
                  </label>
                  <input
                    id="hw-folder-input"
                    type="text"
                    className="input mono"
                    placeholder="vd: bai-01"
                    value={folderPath}
                    onChange={(e) => setFolderPath(e.target.value)}
                  />
                </div>

                <div className="field">
                  <label className="field-label" htmlFor="hw-branch-input">
                    Branch
                  </label>
                  <input
                    id="hw-branch-input"
                    type="text"
                    className="input mono"
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                  />
                </div>
              </div>
              )}

              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <label
                  htmlFor="hw-commit-input"
                  style={{ fontSize: 12, fontWeight: 600, whiteSpace: "nowrap", color: "var(--text-secondary)", display: "inline-flex", alignItems: "center", gap: 4 }}
                >
                  <Pencil size={12} /> Commit
                </label>
                <input
                  id="hw-commit-input"
                  type="text"
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="Nhập nội dung commit theo ý bạn (vd: Hoàn thành btvn5 - bài 3)"
                  value={commitMessage}
                  onChange={(e) => {
                    commitEditedRef.current = true;
                    setCommitMessage(e.target.value);
                  }}
                />
                {commitMessage && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={() => {
                      commitEditedRef.current = true;
                      setCommitMessage("");
                    }}
                    title="Xóa nội dung commit"
                    aria-label="Xóa nội dung commit"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div style={{ display: "flex", gap: 6, alignItems: "center", position: "relative" }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    setShowFolderList((v) => !v);
                    if (!showFolderList) {
                      loadRepoFolders();
                      expandToCurrentFolder();
                    }
                  }}
                  disabled={!repoName.trim()}
                  title="Xem toàn bộ thư mục con trong repo để chọn nơi cập nhật"
                >
                  {loadingFolders ? <Loader2 size={13} className="spin" /> : <FolderTree size={13} />}
                  Chọn thư mục con ({repoFolders.length})
                </button>
                <span className="mono" style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                  Đích: {effectiveOwner && repoName ? `${effectiveOwner}/${repoName}` : "(chưa chọn repo)"}
                  {folderPath ? ` / ${folderPath}` : " (thư mục gốc)"}
                </span>
                {folderPath && (
                  <button
                    type="button"
                    className="btn btn-xs"
                    style={{ color: "var(--danger)" }}
                    onClick={() => setFolderPath("")}
                    title="Bỏ thư mục con, đẩy ra thư mục gốc"
                  >
                    ✕ Bỏ thư mục
                  </button>
                )}
                {showFolderList && (
                  <div
                    style={{ position: "fixed", inset: 0, zIndex: 55 }}
                    onClick={() => setShowFolderList(false)}
                  />
                )}
                {showFolderList && (
                  <div
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: "calc(100% + 4px)",
                      zIndex: 60,
                      maxHeight: 320,
                      overflowY: "auto",
                      background: "var(--bg-elevated)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: 8,
                      boxShadow: "0 12px 32px rgba(0,0,0,0.5)",
                    }}
                  >
                    <div
                      style={{
                        position: "sticky",
                        top: 0,
                        zIndex: 1,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "7px 10px",
                        background: "var(--bg-elevated)",
                        borderBottom: "1px solid var(--border-strong)",
                      }}
                    >
                      <Search size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      <input
                        autoFocus
                        type="text"
                        className="input"
                        style={{ flex: 1, padding: "4px 8px", fontSize: 12 }}
                        placeholder={`Tìm trong ${repoFolders.length} thư mục (vd: btvn5, bai-03)...`}
                        value={folderSearch}
                        onChange={(e) => setFolderSearch(e.target.value)}
                      />
                      <button type="button" className="btn btn-xs" onClick={loadRepoFolders}>
                        <RefreshCw size={11} />
                      </button>
                    </div>
                    <div
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setFolderPath("");
                        setShowFolderList(false);
                      }}
                      style={{ padding: "6px 10px", cursor: "pointer", fontSize: 12, borderBottom: "1px solid var(--border)", color: "var(--accent)" }}
                    >
                      📁 (Thư mục gốc của repo)
                    </div>
                    {folderSearch.trim() && !repoFolders.includes(folderSearch.trim()) && (
                      <div
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setFolderPath(folderSearch.trim().replace(/^\/+|\/+$/g, ""));
                          setShowFolderList(false);
                        }}
                        style={{ padding: "6px 10px", cursor: "pointer", fontSize: 12, borderBottom: "1px solid var(--border)", color: "var(--success)" }}
                      >
                        ➕ Tạo thư mục mới: <b className="mono">{folderSearch.trim()}</b>
                      </div>
                    )}
                    {repoFolders.length === 0 && !loadingFolders && (
                      <div style={{ padding: 10, fontSize: 12, color: "var(--text-muted)" }}>
                        Repo chưa có thư mục con (hoặc repo/branch chưa tồn tại).
                      </div>
                    )}
                    {folderSearch.trim() ? (
                      filteredFolders.map((f) => (
                        <div
                          key={f}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setFolderPath(f);
                            setShowFolderList(false);
                          }}
                          style={{
                            padding: "6px 10px",
                            cursor: "pointer",
                            fontSize: 12.5,
                            borderBottom: "1px solid var(--border)",
                            background: f === folderPath ? "var(--accent-bg)" : undefined,
                          }}
                        >
                          <div style={{ fontWeight: 600 }}>📁 {f.slice(f.lastIndexOf("/") + 1)}</div>
                          {f.includes("/") && (
                            <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                              {f.slice(0, f.lastIndexOf("/"))}
                            </div>
                          )}
                        </div>
                      ))
                    ) : (
                      visibleTreeRows.map((row) => {
                        const open = expandedFolders.has(row.path);
                        const selected = row.path === folderPath;
                        return (
                          <div
                            key={row.path}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 4,
                              padding: "3px 8px",
                              paddingLeft: 8 + row.depth * 18,
                              fontSize: 12.5,
                              background: selected ? "var(--accent-bg)" : undefined,
                              borderLeft: selected ? "2px solid var(--accent)" : "2px solid transparent",
                            }}
                          >
                            {row.childCount > 0 ? (
                              <button
                                type="button"
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  toggleFolderExpand(row.path);
                                }}
                                style={{
                                  width: 20,
                                  height: 20,
                                  flexShrink: 0,
                                  display: "inline-flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  background: "var(--bg-hover)",
                                  border: "1px solid var(--border-strong)",
                                  borderRadius: 4,
                                  color: "var(--text-primary)",
                                  cursor: "pointer",
                                  fontSize: 11,
                                  padding: 0,
                                }}
                                title={open ? "Thu gọn" : "Mở rộng"}
                              >
                                {open ? "▼" : "▶"}
                              </button>
                            ) : (
                              <span style={{ width: 20, flexShrink: 0 }} />
                            )}
                            <span
                              onMouseDown={(e) => {
                                e.preventDefault();
                                setFolderPath(row.path);
                                setShowFolderList(false);
                              }}
                              style={{
                                flex: 1,
                                cursor: "pointer",
                                padding: "3px 4px",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                fontWeight: row.depth === 0 ? 600 : 400,
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                              }}
                              title={row.path}
                            >
                              {open ? (
                                <FolderOpen size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                              ) : (
                                <Folder size={13} style={{ color: "var(--warning)", flexShrink: 0 }} />
                              )}
                              {row.name}
                            </span>
                            {row.childCount > 0 && (
                              <span className="badge" style={{ flexShrink: 0 }}>
                                {row.childCount}
                              </span>
                            )}
                          </div>
                        );
                      })
                    )}
                    {foldersTruncated && (
                      <div style={{ padding: 8, fontSize: 11, color: "var(--warning)" }}>
                        Repo rất lớn, danh sách bị cắt bớt — có thể gõ tên thư mục thủ công.
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 6, alignItems: "center", position: "relative" }}>
                <input
                  type="text"
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="Gõ để tìm repo trong danh sách Token, hoặc dán link repo/folder (vd: https://github.com/user/repo/tree/main/bai-01)"
                  value={existingLink}
                  onFocus={() => setShowRepoList(true)}
                  onChange={(e) => {
                    const v = e.target.value;
                    setShowRepoList(true);
                    setExistingLink(v);
                    const m = v
                      .trim()
                      .match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s#?]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/\s]+)(?:\/([^\s#?]*))?)?\/?$/i);
                    if (m) {
                      setRepoOwner(m[1]);
                      setRepoName(m[2]);
                      userPickedRepoRef.current = true;
                      if (m[3]) setBranch(decodeURIComponent(m[3]));
                      setFolderPath(m[4] ? decodeURIComponent(m[4]).replace(/\/+$/, "") : "");
                      onToast("info", `Sẽ cập nhật vào ${m[1]}/${m[2]}${m[4] ? "/" + m[4] : ""}`);
                      rememberRepo(`${m[1]}/${m[2]}`);
                      setShowRepoList(false);
                    }
                  }}
                />
                {(existingLink || repoOwner || repoName) && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ color: "var(--danger)", borderColor: "var(--danger-border)" }}
                    onClick={() => {
                      setExistingLink("");
                      setRepoSearch("");
                      setRepoOwner("");
                      setRepoName(githubConfig.defaultRepo || "");
                      setBranch(githubConfig.defaultBranch || "main");
                      setFolderPath(githubConfig.defaultFolder || "");
                      setRepoFolders([]);
                      userPickedRepoRef.current = Boolean(githubConfig.defaultRepo);
                      setShowRepoList(false);
                      onToast("info", "Đã hủy chọn repo — quay về mặc định (tự tạo repo mới theo tên bài).");
                    }}
                    title="Hủy repo/link đã chọn và quay về mặc định"
                  >
                    ✕ Hủy chọn
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => setShowRepoList((v) => !v)}
                  title="Tìm repo trong danh sách GitHub của Token"
                >
                  <Search size={13} />
                  Tìm repo
                </button>
                {showRepoList && (
                  <div
                    style={{ position: "fixed", inset: 0, zIndex: 55 }}
                    onClick={() => setShowRepoList(false)}
                  />
                )}
                {showRepoList && githubRepos.length === 0 && (
                  <div
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: "calc(100% + 4px)",
                      zIndex: 60,
                      padding: 12,
                      fontSize: 12,
                      background: "var(--bg-elevated)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: 8,
                    }}
                  >
                    Chưa có danh sách repo — vào tab Cài Đặt, nhập GitHub Token và bấm "Kiểm tra & Tải danh sách Repo".
                  </div>
                )}
                {showRepoList && githubRepos.length > 0 && (
                  <div
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: "calc(100% + 4px)",
                      zIndex: 60,
                      maxHeight: 300,
                      overflowY: "auto",
                      background: "var(--bg-elevated)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: 8,
                      boxShadow: "0 12px 32px rgba(0,0,0,0.5)",
                    }}
                  >
                    <div
                      style={{
                        position: "sticky",
                        top: 0,
                        zIndex: 1,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "7px 10px",
                        background: "var(--bg-elevated)",
                        borderBottom: "1px solid var(--border-strong)",
                      }}
                    >
                      <Search size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      <input
                        autoFocus
                        type="text"
                        className="input"
                        style={{ flex: 1, padding: "4px 8px", fontSize: 12 }}
                        placeholder={`Tìm trong ${githubRepos.length} repo (gõ tên, vd: it301, session20)...`}
                        value={repoSearch}
                        onChange={(e) => setRepoSearch(e.target.value)}
                      />
                      {repoSearch && (
                        <button type="button" className="btn btn-xs" onClick={() => setRepoSearch("")}>
                          Xóa
                        </button>
                      )}
                      <span style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                        {filteredRepos.length} kết quả
                      </span>
                    </div>
                    {filteredRepos.length === 0 && (
                      <div style={{ padding: 10, fontSize: 12, color: "var(--text-muted)" }}>
                        Không có repo khớp — có thể dán link GitHub đầy đủ.
                      </div>
                    )}
                    {filteredRepos.map((r) => {
                      const starred = starredRepos.includes(r.fullName);
                      const recent = recentRepos.includes(r.fullName);
                      return (
                        <div
                          key={r.id}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            pickRepo(r);
                          }}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 10px",
                            cursor: "pointer",
                            fontSize: 12,
                            borderBottom: "1px solid var(--border)",
                          }}
                        >
                          <span
                            title={starred ? "Bỏ ghim" : "Ghim để nhớ"}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              toggleStarRepo(r.fullName);
                            }}
                            style={{ color: starred ? "var(--warning)" : "var(--text-muted)", fontSize: 14 }}
                          >
                            {starred ? "★" : "☆"}
                          </span>
                          <span className="mono" style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {r.fullName}
                          </span>
                          {recent && <span className="badge badge-accent">gần đây</span>}
                          <span className="badge">{r.isPrivate ? "private" : "public"}</span>
                          <span className="badge badge-purple">{r.defaultBranch}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div style={{ display: "none" }}>
                {false && (
                  <div
                    style={{
                      position: "absolute",
                      left: 0,
                      right: 0,
                      bottom: "calc(100% + 4px)",
                      zIndex: 60,
                      maxHeight: 300,
                      overflowY: "auto",
                      background: "var(--bg-elevated)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: 8,
                      boxShadow: "0 12px 32px rgba(0,0,0,0.5)",
                    }}
                  >
                    <div
                      style={{
                        position: "sticky",
                        top: 0,
                        zIndex: 1,
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "7px 10px",
                        background: "var(--bg-elevated)",
                        borderBottom: "1px solid var(--border-strong)",
                      }}
                    >
                      <Search size={13} style={{ color: "var(--accent)", flexShrink: 0 }} />
                      <input
                        autoFocus
                        type="text"
                        className="input"
                        style={{ flex: 1, padding: "4px 8px", fontSize: 12 }}
                        placeholder={`Tìm trong ${githubRepos.length} repo (gõ tên, vd: it301, session20)...`}
                        value={repoSearch}
                        onChange={(e) => setRepoSearch(e.target.value)}
                      />
                      {repoSearch && (
                        <button type="button" className="btn btn-xs" onClick={() => setRepoSearch("")}>
                          Xóa
                        </button>
                      )}
                      <span style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                        {filteredRepos.length} kết quả
                      </span>
                    </div>
                    {filteredRepos.length === 0 && (
                      <div style={{ padding: 10, fontSize: 12, color: "var(--text-muted)" }}>
                        Không có repo khớp — có thể dán link GitHub đầy đủ.
                      </div>
                    )}
                    {filteredRepos.map((r) => {
                      const starred = starredRepos.includes(r.fullName);
                      const recent = recentRepos.includes(r.fullName);
                      return (
                        <div
                          key={r.id}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            pickRepo(r);
                          }}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 10px",
                            cursor: "pointer",
                            fontSize: 12,
                            borderBottom: "1px solid var(--border)",
                          }}
                        >
                          <span
                            title={starred ? "Bỏ ghim" : "Ghim để nhớ"}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              toggleStarRepo(r.fullName);
                            }}
                            style={{ color: starred ? "var(--warning)" : "var(--text-muted)", fontSize: 14 }}
                          >
                            {starred ? "★" : "☆"}
                          </span>
                          <span className="mono" style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {r.fullName}
                          </span>
                          {recent && <span className="badge badge-accent">gần đây</span>}
                          <span className="badge">{r.isPrivate ? "private" : "public"}</span>
                          <span className="badge badge-purple">{r.defaultBranch}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  type="text"
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="Link GitHub nộp lên LMS (tự điền sau khi Push GitHub)..."
                  value={manualSubmitUrl}
                  onChange={(e) => setManualSubmitUrl(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => handlePushGithub(false)}
                  disabled={pushing || files.length === 0}
                >
                  {pushing ? <Loader2 size={13} className="spin" /> : <Github size={13} />}
                  Push GitHub
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => handleSubmitUrlToLms()}
                  disabled={submittingLms || !manualSubmitUrl.trim() || sessionClosed}
                >
                  {submittingLms ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
                  Nộp lên LMS
                </button>
              </div>

              {sessionClosed && (
                <div style={{ fontSize: 11.5, color: "var(--danger)", display: "flex", alignItems: "center", gap: 5 }}>
                  <AlertCircle size={12} />
                  Buổi này đã khóa nộp bài trên LMS (lớp đã điểm danh buổi sau).
                </div>
              )}
              {selectedHw?.completion?.githubUrl && (
                <div style={{ fontSize: 11.5, color: "var(--success)", display: "flex", alignItems: "center", gap: 5 }}>
                  <CheckCircle2 size={12} />
                  Link đã nộp gần nhất:{" "}
                  <a
                    href={selectedHw.completion.githubUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{ color: "var(--accent)" }}
                  >
                    {selectedHw.completion.githubUrl}
                  </a>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
