import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  Code2,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  FlaskConical,
  GitCompare,
  Github,
  Globe,
  History,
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
  Wrench,
  X,
} from "lucide-react";
import { HomeworkDescriptionView } from "./HomeworkDescriptionView";
import { LanguageDriveStudio } from "./LanguageDriveStudio";
import { VsCodeEditorPane, type PyTestResultState } from "./VsCodeEditorPane";
import { isForeignLanguageHomework } from "../lib/googleDriveRepo";
import {
  analyzeTeacherReviewWithAiApi,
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
  AnalyzeReviewResult,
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
const HW_SWR_MAX_AGE_MS = 30 * 60_000;

function readScanPersistentCache(
  cid: string
): { sessions: CourseHomeworkSessionSummary[]; fresh: boolean } | null {
  try {
    const raw =
      localStorage.getItem(`hw_scan_v2_${cid}`) ||
      sessionStorage.getItem(`hw_scan_v1_${cid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      savedAt?: number;
      expiresAt?: number;
      sessions?: CourseHomeworkSessionSummary[];
    };
    if (!parsed || !Array.isArray(parsed.sessions)) return null;
    const now = Date.now();
    const savedAt = parsed.savedAt ?? (parsed.expiresAt ? parsed.expiresAt - HW_CLIENT_CACHE_TTL_MS : 0);
    if (now - savedAt > HW_SWR_MAX_AGE_MS) return null;
    const fresh = (parsed.expiresAt ?? savedAt + HW_CLIENT_CACHE_TTL_MS) > now;
    return { sessions: parsed.sessions, fresh };
  } catch {
    return null;
  }
}

function writeScanPersistentCache(cid: string, sessions: CourseHomeworkSessionSummary[]) {
  try {
    const now = Date.now();
    localStorage.setItem(
      `hw_scan_v2_${cid}`,
      JSON.stringify({
        savedAt: now,
        expiresAt: now + HW_CLIENT_CACHE_TTL_MS,
        sessions,
      })
    );
  } catch {
    // ignore storage quota
  }
}

interface FixComparisonFileSummary {
  path: string;
  isNew: boolean;
  addedCount: number;
  removedCount: number;
  previewLines: Array<{ type: "same" | "del" | "add"; lineNo: number; text: string }>;
}

function computeFixComparison(
  beforeFiles: GithubFileInput[],
  afterFiles: GithubFileInput[]
): FixComparisonFileSummary[] {
  const beforeMap = new Map(beforeFiles.map((f) => [f.path, f.content]));
  const result: FixComparisonFileSummary[] = [];

  for (const af of afterFiles) {
    const oldContent = beforeMap.get(af.path);
    if (oldContent === af.content) continue;
    const isNew = oldContent === undefined;
    const oldLines = isNew ? [] : oldContent.replace(/\r\n/g, "\n").split("\n");
    const newLines = af.content.replace(/\r\n/g, "\n").split("\n");

    let addedCount = 0;
    let removedCount = 0;
    const previewLines: FixComparisonFileSummary["previewLines"] = [];
    const maxLen = Math.max(oldLines.length, newLines.length);

    for (let i = 0; i < maxLen; i += 1) {
      const o = oldLines[i];
      const n = newLines[i];
      if (o === n) continue;
      if (o !== undefined) {
        removedCount += 1;
        if (previewLines.length < 10) {
          previewLines.push({ type: "del", lineNo: i + 1, text: o });
        }
      }
      if (n !== undefined) {
        addedCount += 1;
        if (previewLines.length < 10) {
          previewLines.push({ type: "add", lineNo: i + 1, text: n });
        }
      }
    }

    if (addedCount > 0 || removedCount > 0) {
      result.push({ path: af.path, isNew, addedCount, removedCount, previewLines });
    }
  }
  return result;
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
  const [hwStatusFilter, setHwStatusFilter] = useState<
    "all" | "unsubmitted" | "submitted" | "passed" | "failed"
  >("all");
  const [workspaceModeOverride, setWorkspaceModeOverride] = useState<
    "auto" | "language" | "code"
  >("auto");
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
  const [leftTab, setLeftTab] = useState<"prompt" | "review" | "history">("prompt");
  const [analyzingReview, setAnalyzingReview] = useState(false);
  const [reviewAnalysisMap, setReviewAnalysisMap] = useState<
    Record<string, AnalyzeReviewResult>
  >({});
  const [fixComparisonMap, setFixComparisonMap] = useState<
    Record<string, FixComparisonFileSummary[]>
  >({});
  const [diffRequestKey, setDiffRequestKey] = useState(0);
  const autoAnalyzedIdsRef = useRef<Set<string>>(new Set());

  // Code workspace (starter files + AI-generated files)
  const [files, setFiles] = useState<GithubFileInput[]>([]);
  const [filesOwnerHwId, setFilesOwnerHwId] = useState<string | null>(null);
  const [repoBaseline, setRepoBaseline] = useState<Record<string, string>>({});
  const [activeFileIdx, setActiveFileIdx] = useState(0);
  const [loadingStarter, setLoadingStarter] = useState(false);
  const [loadingRepoFiles, setLoadingRepoFiles] = useState(false);
  const [readRepoBeforeAi, setReadRepoBeforeAi] = useState(true);
  const [solvingAi, setSolvingAi] = useState(false);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [testingPy, setTestingPy] = useState(false);
  const [pyTestResult, setPyTestResult] = useState<PyTestResultState | null>(null);
  const [dismissedGeminiNotice, setDismissedGeminiNotice] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem("dismiss_hw_gemini_notice_v1") === "1";
    } catch {
      return false;
    }
  });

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
      void fetchAndCacheSession(sid, false).catch(() => { });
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
          const list = [...(res.items ?? [])].sort(
            (a, b) => (a.position ?? 0) - (b.position ?? 0)
          );
          const subs = res.submissions ?? [];
          setItems(list);
          setSubmissions(subs);
          setTeacherReviews(res.teacherReviews ?? []);
          setSessionTeacherNote(res.sessionResult?.teacherNote ?? null);
          setOrderOptions(res.orderOptions ?? []);
          setSessionClosed(Boolean(res.sessionResult?.closedAt));
          setCanOrder(Boolean(res.canOrder));
          setDefaultDueAt(res.defaultDueAt ?? null);
          setSelectedHwId((prev) =>
            prev && list.some((i) => i.id === prev) ? prev : list[0]?.id ?? null
          );
          let freshPassed = 0;
          let freshFailed = 0;
          let freshPending = 0;
          let freshUnsubmitted = 0;
          const reviewsList = res.teacherReviews ?? [];
          for (const it of list) {
            const itSubs = subs.filter((s) => s.homeworkId === it.id);
            const itSubmitted =
              (it.submissionCount ?? 0) > 0 ||
              Boolean(it.completion?.githubUrl) ||
              itSubs.length > 0;
            const dec = String(
              it.completion?.aiDecision ?? itSubs[0]?.aiDecision ?? ""
            )
              .trim()
              .toUpperCase();
            const hasFailReview = reviewsList.some(
              (r) =>
                (!r.homeworkId || r.homeworkId === it.id) &&
                /fail|incomplete|not.?pass|reject|không đạt|chưa đạt/i.test(
                  `${r.status ?? ""} ${r.comment ?? ""}`
                )
            );
            if (dec === "PASS" || dec === "PASSED") {
              freshPassed += 1;
            } else if (
              (dec && /(?:FAIL|REJECT|INCOMPLETE|REVISION|NOT_PASS|ERROR)/.test(dec)) ||
              (itSubmitted && hasFailReview)
            ) {
              freshFailed += 1;
            } else if (itSubmitted) {
              freshPending += 1;
            } else {
              freshUnsubmitted += 1;
            }
          }
          const freshSubmitted = freshPassed + freshFailed + freshPending;
          setHwSessions((prev) => {
            const exists = prev.some((hs) => hs.sessionId === sid);
            if (exists) {
              return prev.map((hs) =>
                hs.sessionId === sid
                  ? {
                    ...hs,
                    totalCount: list.length,
                    submittedCount: freshSubmitted,
                    passedCount: freshPassed,
                    failedCount: freshFailed,
                    pendingCount: freshPending,
                    unsubmittedCount: freshUnsubmitted,
                    progressPct:
                      list.length > 0
                        ? Math.round((freshSubmitted / list.length) * 100)
                        : hs.progressPct,
                    closed: Boolean(res.sessionResult?.closedAt),
                  }
                  : hs
              );
            }
            if (list.length === 0) return prev;
            const matchS = sessionsRef.current.find((s) => s.id === sid);
            const inserted: CourseHomeworkSessionSummary = {
              sessionId: sid,
              sessionName: matchS?.name ?? "Buổi học",
              position: matchS?.position ?? 0,
              totalCount: list.length,
              submittedCount: freshSubmitted,
              passedCount: freshPassed,
              failedCount: freshFailed,
              pendingCount: freshPending,
              unsubmittedCount: freshUnsubmitted,
              progressPct: Math.round((freshSubmitted / list.length) * 100),
              canOrder: Boolean(res.canOrder),
              defaultDueAt: res.defaultDueAt ?? null,
              closed: Boolean(res.sessionResult?.closedAt),
              sessionResultStatus: res.sessionResult?.status ?? null,
            };
            return [...prev, inserted].sort((a, b) => a.position - b.position);
          });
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
      const diskHit = !forceRefresh && !memCached ? readScanPersistentCache(courseId) : null;
      const hitSessions =
        memCached && memCached.expiresAt > Date.now()
          ? memCached.sessions
          : diskHit?.sessions ?? null;
      const hitIsFresh =
        Boolean(memCached && memCached.expiresAt > Date.now()) || Boolean(diskHit?.fresh);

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
            void loadSessionHomework(preferred, false);
          }
        }
        // If cache is still fresh, stop in 0ms; if stale (SWR), silently revalidate in background without blocking UI!
        if (hitIsFresh) return;
      }

      const courseMatchesSessions =
        sessionsRef.current.length > 0 &&
        sessionsRef.current.every((s) => !s.courseId || s.courseId === courseId);
      const unlockedKnown = courseMatchesSessions
        ? [...sessionsRef.current]
          .filter((s) => !s.locked)
          .map((s) => ({ id: s.id, name: s.name, position: s.position }))
        : [];

      const fallbackUnlocked = !initialSessionId && !hitSessions && unlockedKnown.length > 0
        ? [...unlockedKnown].sort((a, b) => a.position - b.position)[0]?.id ?? null
        : null;
      if (fallbackUnlocked && !selectedSessionIdRef.current) {
        void loadSessionHomework(fallbackUnlocked, false);
      }

      if (!hitSessions) setScanning(true);
      try {
        const res = await scanCourseHomeworks(
          config,
          courseId,
          forceRefresh,
          unlockedKnown.length > 0 ? unlockedKnown : undefined
        );
        // Guard against switching course while scan request was in flight
        if (prevCourseIdRef.current !== courseId) return;
        onTraces(res.traces);
        if (res.ok && res.sessionsWithHomework) {
          const sortedScanned = [...res.sessionsWithHomework].sort(
            (a, b) => a.position - b.position
          );
          if (sortedScanned.length > 0) {
            HW_SCAN_CLIENT_CACHE.set(courseId, {
              expiresAt: Date.now() + HW_CLIENT_CACHE_TTL_MS,
              sessions: sortedScanned,
            });
            writeScanPersistentCache(courseId, sortedScanned);
          }
          setHwSessions(sortedScanned);
          const currentSid = selectedSessionIdRef.current;
          const keepCurrent =
            !forceRefresh &&
            currentSid &&
            currentSid !== fallbackUnlocked &&
            sortedScanned.some((s) => s.sessionId === currentSid);
          if (!keepCurrent) {
            const preferred = pickPreferred(sortedScanned);
            if (preferred && (forceRefresh || preferred !== currentSid)) {
              await loadSessionHomework(preferred, forceRefresh);
            }
          }
        }
      } catch (err) {
        if (!hitSessions) {
          onToast("error", err instanceof Error ? err.message : String(err));
        }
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
      setWorkspaceModeOverride("auto");
      setExtraAiNote("");
      commitEditedRef.current = false;
      setCommitMessage("Complete homework solution");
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
    // Reset per-homework AI note & commit message so context from a previous homework NEVER leaks into the new one!
    setExtraAiNote("");
    commitEditedRef.current = false;
    setCommitMessage(selectedHw?.title ? `Complete ${selectedHw.title}` : "Complete homework solution");
  }, [selectedHw?.id, selectedHw?.title]);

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
    setFilesOwnerHwId(selectedHw.id);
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

  const selectedSubState = useMemo(() => {
    if (!selectedHw) {
      return {
        isSubmitted: false,
        submittedCount: 0,
        maxSubmissions: 2,
        remainingAttempts: 2,
        outOfAttempts: false,
        isPassed: false,
        isFailed: false,
        latestSub: null as HomeworkSubmission | null,
        submittedUrl: "",
        submittedAt: null as string | null,
        aiScore: undefined as number | undefined,
        aiMaxScore: 100,
        aiDecision: undefined as string | undefined,
      };
    }
    const sorted = [...hwSubmissions].sort(
      (a, b) =>
        (b.attemptNo ?? 0) - (a.attemptNo ?? 0) ||
        (b.submittedAt || "").localeCompare(a.submittedAt || "")
    );
    const latestSub = sorted[0] ?? null;
    const submittedUrl = selectedHw.completion?.githubUrl || latestSub?.githubUrl || "";
    const submittedCount = Math.max(
      selectedHw.submissionCount ?? 0,
      hwSubmissions.length,
      submittedUrl ? 1 : 0
    );
    const maxSubmissions = selectedHw.maxSubmissions ?? 2;
    const remainingAttempts = Math.max(0, maxSubmissions - submittedCount);
    const aiDecision = selectedHw.completion?.aiDecision ?? latestSub?.aiDecision;
    const isPassed = aiDecision?.toUpperCase() === "PASS";
    const isFailed = Boolean(aiDecision && aiDecision.toUpperCase() !== "PASS");
    const submittedAt = selectedHw.completion?.submittedAt || latestSub?.submittedAt || null;
    const aiScore = selectedHw.completion?.aiScore ?? latestSub?.aiScore;
    const aiMaxScore = selectedHw.completion?.aiMaxScore ?? latestSub?.aiMaxScore ?? 100;

    return {
      isSubmitted: submittedCount > 0,
      submittedCount,
      maxSubmissions,
      remainingAttempts,
      outOfAttempts: submittedCount >= maxSubmissions,
      isPassed,
      isFailed,
      latestSub,
      submittedUrl,
      submittedAt,
      aiScore,
      aiMaxScore,
      aiDecision,
    };
  }, [hwSubmissions, selectedHw]);

  const immutableTestFilesRef = useRef<Map<string, string>>(new Map());

  const isPythonTestPath = useCallback(
    (p: string, fileContext?: GithubFileInput[]) => {
      const base = p.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
      if (!base) return false;
      const STRICT_RE =
        /^(?:kiem_?tra[^/]*|test_[^/]+|check_[^/]+|tests?)\.(?:py|js|ts|c|cpp|java)$/i;
      const SPEC_RE = /\.(?:test|spec)\.(?:js|ts|jsx|tsx)$/i;
      const SUFFIX_RE = /^([^/]+)_test\.(?:py|js|ts|c|cpp|java)$/i;
      const isStrict = STRICT_RE.test(base) || SPEC_RE.test(base);
      const isSuffix = SUFFIX_RE.test(base);
      if (!isStrict && !isSuffix) return false;

      const pool = fileContext ?? files;
      const moduleName = base.replace(/\.[^.]+$/, "");
      const selfFile = pool.find(
        (f) => (f.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "") === base
      );
      const selfContent = selfFile?.content ?? "";
      const hasRealAssertions =
        /\b(?:unittest|pytest|assert\s+|def\s+test_|LỖI:|FAIL|PASS|expect\(|describe\(|it\()\b/.test(
          selfContent
        );

      // Universal Rule 1: Any file with student TODO / NotImplementedError and NO real assertions is STUDENT CODE!
      if (
        !hasRealAssertions &&
        /\b(?:TODO|NotImplementedError|viet\s+code|viết\s+code)\b/i.test(selfContent)
      ) {
        return false;
      }

      // Universal Rule 2: Any module imported by a test harness (e.g. kiem_tra.py imports bang_test / check_input) is STUDENT CODE!
      const escapedMod = moduleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const importRe = new RegExp(
        `\\b(?:import\\s+${escapedMod}|from\\s+${escapedMod}\\s+import)\\b`,
        "m"
      );
      for (const other of pool) {
        const ob = other.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
        if (ob === base) continue;
        if ((STRICT_RE.test(ob) || SPEC_RE.test(ob)) && importRe.test(other.content ?? "")) {
          return false;
        }
      }

      if (isStrict) return true;
      if (selfContent.trim().length > 0) return hasRealAssertions;
      const hasStrict = pool.some((f) => {
        const ob = f.path.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";
        return ob !== base && (STRICT_RE.test(ob) || SPEC_RE.test(ob));
      });
      return !hasStrict;
    },
    [files]
  );

  const recordImmutableTestFiles = useCallback(
    (hwId: string | null, list: GithubFileInput[]) => {
      const scope = hwId || "__global__";
      for (const f of list) {
        if (f?.path && isPythonTestPath(f.path, list)) {
          immutableTestFilesRef.current.set(`${scope}::${f.path.toLowerCase()}`, f.content);
        }
      }
    },
    [isPythonTestPath]
  );

  const enforceImmutableTestFiles = useCallback(
    (hwId: string | null, list: GithubFileInput[]): GithubFileInput[] => {
      const scope = hwId || "__global__";
      return list.map((f) => {
        if (!f?.path || !isPythonTestPath(f.path, list)) return f;
        const lockedOriginal = immutableTestFilesRef.current.get(
          `${scope}::${f.path.toLowerCase()}`
        );
        if (lockedOriginal !== undefined && lockedOriginal !== f.content) {
          return { ...f, content: lockedOriginal };
        }
        return f;
      });
    },
    [isPythonTestPath]
  );

  const extractFailingTestSnippets = useCallback(
    (allFiles: GithubFileInput[], failedItems: string[]): string => {
      const testFiles = allFiles.filter((f) => isPythonTestPath(f.path));
      if (testFiles.length === 0 || failedItems.length === 0) return "";
      const snippets: string[] = [];
      const seenBlocks = new Set<string>();

      for (const rawItem of failedItems.slice(0, 8)) {
        // Strip "[kiem_tra.py] " prefix and detail after " - " or ": "
        const noFile = rawItem.replace(/^\[[^\]]+\]\s*/, "").trim();
        const phrase = noFile.split(/\s+[-–:]\s+/)[0]?.trim() || noFile;
        const needles = Array.from(
          new Set([
            phrase.toLowerCase(),
            noFile.slice(0, 36).toLowerCase(),
            ...phrase
              .toLowerCase()
              .split(/[^a-z0-9_àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]+/i)
              .filter((w) => w.length >= 5),
          ])
        ).filter(Boolean);

        for (const tf of testFiles) {
          const lines = tf.content.split(/\r?\n/);
          let hitLine = -1;
          // 1. Prefer exact phrase match
          for (let i = 0; i < lines.length; i += 1) {
            const low = lines[i].toLowerCase();
            if (phrase.length >= 4 && low.includes(phrase.toLowerCase())) {
              hitLine = i;
              break;
            }
          }
          // 2. Fallback: line matching at least 2 keywords from the failed item
          if (hitLine < 0 && needles.length >= 2) {
            for (let i = 0; i < lines.length; i += 1) {
              const low = lines[i].toLowerCase();
              const hits = needles.filter((n) => low.includes(n)).length;
              if (hits >= 2) {
                hitLine = i;
                break;
              }
            }
          }
          if (hitLine < 0) continue;

          // Expand upward to enclosing `def ` (max 35 lines up) and downward to next top-level `def ` (max 45 lines down)
          let start = Math.max(0, hitLine - 12);
          for (let up = hitLine; up >= Math.max(0, hitLine - 35); up -= 1) {
            if (/^\s*def\s+[a-zA-Z0-9_]+\s*\(/.test(lines[up])) {
              start = up;
              break;
            }
          }
          let end = Math.min(lines.length, hitLine + 28);
          for (let dn = hitLine + 1; dn < Math.min(lines.length, start + 55); dn += 1) {
            if (/^def\s+[a-zA-Z0-9_]+\s*\(/.test(lines[dn]) || /^if\s+__name__\s*==/.test(lines[dn])) {
              end = dn;
              break;
            }
          }
          const blockKey = `${tf.path}:${start}-${end}`;
          if (seenBlocks.has(blockKey)) continue;
          seenBlocks.add(blockKey);
          const numbered = lines
            .slice(start, end)
            .map((l, idx) => `${start + idx + 1}: ${l}`)
            .join("\n");
          snippets.push(`### [${tf.path} · Dòng ${start + 1}–${end}] ứng với lỗi "${noFile}":\n${numbered}`);
          break;
        }
      }
      return snippets.join("\n\n").slice(0, 7500);
    },
    []
  );

  const handleFetchStarter = async (
    url: string,
    opts?: { silent?: boolean }
  ): Promise<GithubFileInput[]> => {
    setLoadingStarter(true);
    try {
      const res = await fetchGithubStarterApi(url, githubConfig.token || undefined);
      if (res.ok && res.files && res.files.length > 0) {
        const baseMap: Record<string, string> = {};
        for (const f of res.files) baseMap[f.path] = f.content;
        recordImmutableTestFiles(selectedHwIdRef.current, res.files);
        setRepoBaseline(baseMap);
        setFiles(res.files);
        setFilesOwnerHwId(selectedHwIdRef.current);
        setActiveFileIdx(0);
        if (!opts?.silent) {
          onToast("success", `Đã tải ${res.files.length} tệp khởi đầu từ GitHub.`);
        }
        return res.files;
      }
      if (!opts?.silent) {
        onToast("info", "Không tìm thấy tệp khởi đầu tại đường dẫn GitHub này.");
      }
      return [];
    } catch (err) {
      if (!opts?.silent) {
        onToast("error", err instanceof Error ? err.message : String(err));
      }
      return [];
    } finally {
      setLoadingStarter(false);
    }
  };

  const hasPythonTestFile = (list: GithubFileInput[]) =>
    list.some((f) => isPythonTestPath(f.path, list));

  const handleRunPythonTest = async (
    filesOverride?: GithubFileInput[],
    opts?: { silentOnFail?: boolean }
  ): Promise<PyTestResultState | null> => {
    const rawTargetFiles = filesOverride ?? files;
    if (rawTargetFiles.length === 0) return null;
    // ALWAYS run the exact unmodified test file from repo/starter (byte-for-byte immutable!)
    const targetFiles = enforceImmutableTestFiles(selectedHwIdRef.current, rawTargetFiles);
    setTestingPy(true);
    setPyTestResult(null);
    try {
      const res = await testPythonHomeworkApi({ files: targetFiles });
      const resultObj: PyTestResultState = {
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
          (resultObj.totalPassedItems ?? 0) > 0 ? ` (${resultObj.totalPassedItems} mục đạt)` : "";
        onToast(
          "success",
          resultObj.ranTestFile
            ? `Test PASS ✓${countInfo} · ${resultObj.ranTestFile} (${resultObj.durationMs ?? 0}ms)`
            : `Kiểm tra cú pháp Python PASS ✓ (${resultObj.durationMs ?? 0}ms)`
        );
      } else if (!opts?.silentOnFail) {
        onToast("error", "Test Python phát hiện lỗi — xem chi tiết từng mục hoặc bấm 'Gửi lỗi cho AI tự sửa'.");
      }
      return resultObj;
    } catch (err) {
      if (!opts?.silentOnFail) {
        onToast("error", err instanceof Error ? err.message : String(err));
      }
      return null;
    } finally {
      setTestingPy(false);
    }
  };

  // Detect leftover unrelated code files in workspace (language-agnostic: only flags files when
  // tests or prompt positively reference OTHER code files in the workspace)
  const unrelatedCodePaths = useMemo(() => {
    const editable = files
      .filter((f) => !isPythonTestPath(f.path) && !/\.md$/i.test(f.path))
      .map((f) => f.path);
    if (editable.length <= 1) return [] as string[];

    const testText = files
      .filter((f) => isPythonTestPath(f.path))
      .map((f) => f.content)
      .join("\n");
    const signalText = `${testText}\n${selectedHw?.description || ""}`;
    if (!signalText.trim()) return [] as string[];

    const isReferencedIn = (p: string, txt: string) => {
      const base = p.replace(/\\/g, "/").split("/").pop() || p;
      const stem = base.replace(/\.[^.]+$/, "");
      const safeStem = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const safeBase = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return (
        txt.includes(base) ||
        new RegExp(`\\b(?:import|from)\\s+${safeStem}\\b`).test(txt) ||
        new RegExp(`#include\\s*["<]${safeBase}[">]`).test(txt) ||
        new RegExp(`(?:require|from)\\s*\\(?\\s*["']\\.?\\/?${safeStem}(?:\\.[a-z]+)?["']`).test(txt) ||
        new RegExp(`(?:src|href)\\s*=\\s*["'][^"']*${safeBase}["']`, "i").test(txt)
      );
    };

    const keep = new Set<string>();
    for (const p of editable) {
      if (isReferencedIn(p, signalText)) keep.add(p);
    }
    if (keep.size === 0) return [] as string[];

    // 1-hop dependency closure from kept files
    const keptCode = files
      .filter((f) => keep.has(f.path))
      .map((f) => f.content)
      .join("\n");
    for (const p of editable) {
      if (!keep.has(p) && isReferencedIn(p, keptCode)) keep.add(p);
    }

    return editable.filter((p) => !keep.has(p));
  }, [files, selectedHw?.description]);

  const handleCleanUnrelatedFiles = () => {
    if (unrelatedCodePaths.length === 0) return;
    // HARD GUARD: NEVER delete locked test files (🔒) or markdown/related files!
    const safeToRemove = unrelatedCodePaths.filter(
      (p) => !isPythonTestPath(p) && !/\.md$/i.test(p)
    );
    if (safeToRemove.length === 0) return;
    const removeSet = new Set(safeToRemove);
    setFiles((prev) => prev.filter((f) => isPythonTestPath(f.path) || !removeSet.has(f.path)));
    setActiveFileIdx(0);
    onToast(
      "success",
      `Đã xóa ${safeToRemove.length} file không liên quan: ${safeToRemove.join(", ")}`
    );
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
          const curHwId = selectedHwIdRef.current;
          recordImmutableTestFiles(curHwId, res.files);
          const baseMap: Record<string, string> = {};
          for (const f of res.files) baseMap[f.path] = f.content;
          setRepoBaseline(baseMap);
          let mergedAfterLoad: GithubFileInput[] = res.files;
          setFiles((prev) => {
            // Only preserve previous editor files if they belong to the SAME homework (never leak another homework's files!)
            if (filesOwnerHwId !== curHwId) {
              mergedAfterLoad = res.files!;
              return mergedAfterLoad;
            }
            const map = new Map<string, GithubFileInput>();
            for (const f of res.files!) map.set(f.path, f);
            for (const pf of prev) {
              if (!map.has(pf.path)) map.set(pf.path, pf);
            }
            mergedAfterLoad = Array.from(map.values());
            return mergedAfterLoad;
          });
          setFilesOwnerHwId(curHwId);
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

  const handleAiSolveHomework = async (
    overrideExtraNote?: string,
    isFixFromTest = false,
    options?: { isReviewFix?: boolean; retryRound?: number; filesOverride?: GithubFileInput[] }
  ) => {
    if (!selectedHw) return;
    if (!isAiReady) {
      onToast("error", "Chưa nhập AI API Key. Mở tab Cài Đặt để cấu hình trước.");
      onOpenSettings();
      return;
    }

    const targetHwId = selectedHw.id;
    const baseEditorFiles = options?.filesOverride ?? files;
    setSolvingAi(true);
    setAiSummary(null);
    setPyTestResult(null);
    try {
      // 1. If fixing a failed test OR editor already holds files for THIS homework, keep those exact files (including locked kiem_tra.py!)
      // Drop any detected unrelated leftover files from other exercises so AI NEVER gets confused about the assignment!
      const unrelatedSet = new Set(unrelatedCodePaths);
      const hasOwnEditorFiles =
        baseEditorFiles.length > 0 && (isFixFromTest || filesOwnerHwId === targetHwId);
      let existingRepoFiles: GithubFileInput[] = [];
      if (hasOwnEditorFiles) {
        existingRepoFiles = enforceImmutableTestFiles(
          targetHwId,
          baseEditorFiles.filter((f) => isPythonTestPath(f.path) || !unrelatedSet.has(f.path))
        );
      } else if (readRepoBeforeAi && githubConfig.token.trim() && effectiveOwner && repoName.trim()) {
        existingRepoFiles = enforceImmutableTestFiles(
          targetHwId,
          await handleLoadExistingRepoFiles(true)
        );
      }

      // 2. Only auto-fetch starter files from LMS GitHub link if repo/folder had NO files yet
      let starterForAi = existingRepoFiles.length > 0 ? [] : baseEditorFiles;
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
        mode: options?.isReviewFix ? "review-fix" : isFixFromTest ? "test-fix" : "solve",
      });
      onTraces(res.traces);

      // Guard against switching homework tab while AI request was in flight
      if (selectedHwIdRef.current !== targetHwId) return;

      if (res.ok && res.files && res.files.length > 0) {
        // Snapshot code BEFORE fix so we can reconcile BEFORE vs AFTER cleanly
        const beforeSnapshot = existingRepoFiles.map((f) => ({ ...f }));
        const hasBeforeCode = beforeSnapshot.length > 0;

        // Merge: locked test files & current workspace files -> existing repo files -> starter files -> AI updated files
        // HARD INVARIANT: NEVER delete or overwrite ANY locked test file (🔒 kiem_tra.*, test_*.*, *_test.*, *.spec.*)
        // and NEVER drop related workspace files!
        const mergedMap = new Map<string, GithubFileInput>();
        const protectedTestPaths = new Set<string>();
        const existingByBasename = new Map<string, string>();
        const getBase = (p: string) =>
          p.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || "";

        const allKnownContext = [...baseEditorFiles, ...existingRepoFiles, ...starterForAi];
        // 1. Always preserve ALL real locked test harness files (🔒) from current editor first!
        for (const bf of baseEditorFiles) {
          if (bf.path && isPythonTestPath(bf.path, allKnownContext)) {
            mergedMap.set(bf.path, bf);
            existingByBasename.set(getBase(bf.path), bf.path);
            protectedTestPaths.add(bf.path.toLowerCase());
            protectedTestPaths.add(getBase(bf.path));
          }
        }
        // 2. Preserve current workspace files + existing repo files (without overwriting locked test files)
        for (const ef of [...baseEditorFiles, ...existingRepoFiles]) {
          if (!ef.path) continue;
          const base = getBase(ef.path);
          if (protectedTestPaths.has(ef.path.toLowerCase()) || protectedTestPaths.has(base)) {
            continue;
          }
          mergedMap.set(ef.path, ef);
          existingByBasename.set(base, ef.path);
          if (isPythonTestPath(ef.path, allKnownContext)) {
            protectedTestPaths.add(ef.path.toLowerCase());
            protectedTestPaths.add(base);
          }
        }
        for (const sf of starterForAi) {
          if (sf.path && !mergedMap.has(sf.path)) {
            const base = getBase(sf.path);
            if (!existingByBasename.has(base)) {
              mergedMap.set(sf.path, sf);
              existingByBasename.set(base, sf.path);
              if (isPythonTestPath(sf.path, allKnownContext)) {
                protectedTestPaths.add(sf.path.toLowerCase());
                protectedTestPaths.add(base);
              }
            }
          }
        }
        const updatedPaths: string[] = [];
        const actuallyChangedPaths: string[] = [];
        const beforeByPath = new Map(
          beforeSnapshot.map((bf) => [
            bf.path.replace(/\\/g, "/").trim().toLowerCase(),
            (bf.content ?? "").replace(/\r\n/g, "\n").trim(),
          ])
        );
        for (const af of res.files) {
          if (!af.path) continue;
          const cleanAfPath = af.path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
          const base = getBase(cleanAfPath);
          const targetPath = mergedMap.has(cleanAfPath)
            ? cleanAfPath
            : existingByBasename.get(base) || cleanAfPath;
          if (
            !protectedTestPaths.has(targetPath.toLowerCase()) &&
            !protectedTestPaths.has(base) &&
            !isPythonTestPath(targetPath, allKnownContext)
          ) {
            const prevNorm = beforeByPath.get(targetPath.replace(/\\/g, "/").trim().toLowerCase());
            const nextNorm = (af.content ?? "").replace(/\r\n/g, "\n").trim();
            mergedMap.set(targetPath, { path: targetPath, content: af.content });
            updatedPaths.push(targetPath);
            if (prevNorm === undefined || prevNorm !== nextNorm) {
              actuallyChangedPaths.push(targetPath);
            }
          }
        }
        const mergedList = enforceImmutableTestFiles(targetHwId, Array.from(mergedMap.values()));

        // Preserve old code as diff baseline so user can compare BEFORE vs AFTER visually
        if (hasBeforeCode) {
          const baseMap: Record<string, string> = {};
          for (const bf of beforeSnapshot) baseMap[bf.path] = bf.content;
          setRepoBaseline(baseMap);
          const comp = computeFixComparison(beforeSnapshot, mergedList);
          setFixComparisonMap((prev) => ({ ...prev, [targetHwId]: comp }));
          if (options?.isReviewFix && comp.length > 0) {
            const firstChangedIdx = mergedList.findIndex((f) => f.path === comp[0].path);
            setActiveFileIdx(firstChangedIdx >= 0 ? firstChangedIdx : 0);
            setDiffRequestKey((k) => k + 1);
            setLeftTab("review");
          } else {
            const focusList = actuallyChangedPaths.length > 0 ? actuallyChangedPaths : updatedPaths;
            const firstUpdatedIdx =
              focusList.length > 0
                ? mergedList.findIndex((f) => f.path === focusList[0])
                : -1;
            setActiveFileIdx(firstUpdatedIdx >= 0 ? firstUpdatedIdx : 0);
          }
        } else {
          const firstUpdatedIdx =
            updatedPaths.length > 0
              ? mergedList.findIndex((f) => f.path === updatedPaths[0])
              : -1;
          setActiveFileIdx(firstUpdatedIdx >= 0 ? firstUpdatedIdx : 0);
        }

        setFiles(mergedList);
        if (res.suggestedRepoName && !githubConfig.defaultRepo && !userPickedRepoRef.current) {
          setRepoName(res.suggestedRepoName);
        }
        if (res.commitMessage && !commitEditedRef.current) setCommitMessage(res.commitMessage);
        const zeroDiffWarning =
          hasBeforeCode && actuallyChangedPaths.length === 0
            ? "⚠ AI trả về code giống bản cũ (0 dòng thay đổi). "
            : "";
        setAiSummary(
          `${zeroDiffWarning}AI (${res.usedModel}, ${((res.durationMs ?? 0) / 1000).toFixed(1)}s) đã sửa ${actuallyChangedPaths.length} tệp${actuallyChangedPaths.length > 0 ? ` (${actuallyChangedPaths.join(", ")})` : ""} · tổng ${mergedList.length} tệp. ${res.summary ?? ""}`
        );
        if (hasPythonTestFile(mergedList)) {
          const currentRound = options?.retryRound ?? 0;
          const MAX_AUTO_FIX_ROUNDS = 3;
          const willAutoRetry = currentRound < MAX_AUTO_FIX_ROUNDS;
          // Suppress noisy intermediate red/green toast spam while auto-fix rounds are running!
          const testOut = await handleRunPythonTest(mergedList, { silentOnFail: willAutoRetry });
          if (
            willAutoRetry &&
            testOut &&
            !testOut.ok &&
            selectedHwIdRef.current === targetHwId
          ) {
            const nextRound = currentRound + 1;
            const failedListArr = (testOut.testRuns ?? []).flatMap((tr) =>
              (tr.failedItems ?? []).map((it) => `[${tr.file}] ${it}`)
            );
            const failedItems = failedListArr.map((it) => `- ${it}`).join("\n");
            const failingSnippets = extractFailingTestSnippets(mergedList, failedListArr);
            const freshLog = `${testOut.stdout || ""}\n${testOut.stderr || ""}`.trim().slice(-4000);
            const retryPrompt = [
              `VÒNG TỰ KIỂM CHỨNG & SỬA LỖI #${nextRound}/${MAX_AUTO_FIX_ROUNDS} (BẮT BUỘC sửa dứt điểm lỗi để đạt 100% PASS):`,
              hasBeforeCode && actuallyChangedPaths.length === 0
                ? "CẢNH BÁO NGHIÊM TRỌNG: Vòng trước bạn KHÔNG SỬA DÒNG CODE NÀO (trả về y hệt file lỗi). Lần này BẮT BUỘC phải viết lại các hàm/điều kiện kiểm tra/chuỗi print đang bị FAIL!"
                : "",
              failedItems ? `CÁC MỤC CHƯA ĐẠT / FAIL TRONG FILE TEST:\n${failedItems}` : "",
              failingSnippets
                ? `ĐOẠN CODE THỰC TẾ TRONG FILE TEST ĐANG BỊ FAIL (ĐỌC KỸ TỪNG ASSERT, VALUEERROR VÀ CHUỖI IN RA CHÍNH XÁC TỪNG KÝ TỰ):\n${failingSnippets}`
                : "",
              `LOG CHẠY TEST MỚI NHẤT:\n${freshLog}`,
              "YÊU CẦU BẮT BUỘC: Sửa TRỰC TIẾP các tệp bài làm bị lỗi (ví dụ phieu_qua.py, main.py, bang_test.py...) khớp 100% từng ký tự output và điều kiện ngoại lệ trong kiem_tra.py. TUYỆT ĐỐI KHÔNG sửa file test kiem_tra.py!",
            ]
              .filter(Boolean)
              .join("\n\n");
            onToast(
              "info",
              `Vòng tự sửa ${nextRound}/${MAX_AUTO_FIX_ROUNDS}: còn ${failedListArr.length || testOut.totalFailedItems || 1} lỗi — AI đang sửa lại...`
            );
            setSolvingAi(false);
            void handleAiSolveHomework(retryPrompt, true, {
              retryRound: nextRound,
              isReviewFix: options?.isReviewFix,
              filesOverride: mergedList,
            });
            return;
          }
        } else if (hasBeforeCode && actuallyChangedPaths.length === 0) {
          onToast("error", "AI trả về code không thay đổi dòng nào — hãy thử bấm giải lại hoặc kiểm tra API Key.");
        } else {
          onToast("success", `AI đã cập nhật ${actuallyChangedPaths.length || updatedPaths.length} tệp! Kiểm tra rồi bấm Push GitHub.`);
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
      const safeFilesToPush = enforceImmutableTestFiles(selectedHwIdRef.current, files);
      const pushRes = await pushGithubFilesApi(githubConfig.token, {
        owner:
          repoOwner ||
          githubRepos.find((r) => r.name.toLowerCase() === repoName.trim().toLowerCase())?.owner ||
          githubUser?.login,
        repo: repoName.trim(),
        branch: branch.trim() || "main",
        folderPath: folderPath.trim(),
        commitMessage: commitMessage.trim() || `Submit ${selectedHw?.title ?? "homework"}`,
        files: safeFilesToPush,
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
        .catch(() => { });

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
    const failedArr = (pyTestResult.testRuns ?? []).flatMap((r) =>
      r.failedItems.map((it) => `[${r.file}] ${it}`)
    );
    const failedList = failedArr.join("\n");
    const failingSnippets = extractFailingTestSnippets(files, failedArr);
    const testContents = files
      .filter((f) => isPythonTestPath(f.path, files))
      .map((f) => f.content)
      .join("\n");
    const editableCodeFiles = files
      .filter((f) => !isPythonTestPath(f.path, files) && !/\.md$/i.test(f.path))
      .map((f) => f.path);
    const referencedFiles = testContents
      ? editableCodeFiles.filter((p) => {
        const base = p.replace(/\\/g, "/").split("/").pop() || p;
        const stem = base.replace(/\.[^.]+$/, "");
        const safeStem = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return (
          testContents.includes(base) ||
          new RegExp(`\\b(?:import|from)\\s+${safeStem}\\b`).test(testContents)
        );
      })
      : [];
    const targetPaths = referencedFiles.length > 0 ? referencedFiles : editableCodeFiles;
    const fullLog = `${pyTestResult.stdout || ""}\n${pyTestResult.stderr || ""}`.trim();
    const tailLog = fullLog.length > 3200 ? `...\n${fullLog.slice(-3200)}` : fullLog;
    const fixPrompt = [
      "CHẾ ĐỘ SỬA LỖI TEST TỰ ĐỘNG THEO ĐỀ BÀI GỐC (TUYỆT ĐỐI KHÔNG sửa file test!):",
      targetPaths.length > 0
        ? `BẮT BUỘC xuất ĐẦY ĐỦ ===FILE: ...=== cho TẤT CẢ các file bài làm sau (KHÔNG dừng ở 1 file): ${targetPaths.join(", ")}`
        : "",
      failedList ? `CÁC MỤC TEST ĐANG CHƯA ĐẠT / FAIL CẦN SỬA ĐỂ PASS 100%:\n${failedList}` : "",
      failingSnippets
        ? `ĐOẠN CODE THỰC TẾ TRONG FILE TEST ĐANG BỊ FAIL (ĐỌC TỪNG DÒNG ASSERT / INPUT / OUTPUT BÊN DƯỚI ĐỂ SỬA ĐÚNG CHÍNH XÁC):\n${failingSnippets}`
        : "",
      `LOG CHẠY TEST THỰC TẾ (stdout/stderr):\n${tailLog}`,
      "YÊU CẦU: Đối chiếu TỪNG dòng test đang fail ở trên với ĐỀ BÀI GỐC, sửa triệt để cả thuật toán (độ phức tạp O(log n) nếu test giới hạn thời gian) lẫn định dạng in ra từng ký tự trên TẤT CẢ các file cần sửa.",
    ]
      .filter(Boolean)
      .join("\n\n");
    setExtraAiNote(fixPrompt);
    handleAiSolveHomework(fixPrompt, true);
  };

  const handleAiFixFromRunError = (info: {
    entryFile: string;
    runner: string;
    exitCode: number;
    stdout: string;
    stderr: string;
  }) => {
    const editableCodeFiles = files
      .filter((f) => !isPythonTestPath(f.path, files) && !/\.md$/i.test(f.path))
      .map((f) => f.path);
    const fullLog = `${info.stdout || ""}\n${info.stderr || ""}`.trim();
    const tailLog = fullLog.length > 3200 ? `...\n${fullLog.slice(-3200)}` : fullLog;
    // Include entryFile + any file mentioned in error log or linked by entryFile
    const entryContent = files.find((f) => f.path === info.entryFile)?.content || "";
    const signal = `${info.entryFile}\n${tailLog}\n${entryContent}`;
    const matchedPaths = editableCodeFiles.filter((p) => {
      if (p === info.entryFile) return true;
      const base = p.replace(/\\/g, "/").split("/").pop() || p;
      const stem = base.replace(/\.[^.]+$/, "");
      return signal.includes(base) || (stem.length >= 2 && signal.includes(stem));
    });
    const targetPaths = matchedPaths.length > 0 ? matchedPaths : editableCodeFiles;
    const fixPrompt = [
      `CHẾ ĐỘ SỬA LỖI CHẠY CODE (${info.runner} · ${info.entryFile} · exit ${info.exitCode}):`,
      targetPaths.length > 0
        ? `BẮT BUỘC xuất ĐẦY ĐỦ ===FILE: ...=== cho TẤT CẢ các tệp liên quan sau (KHÔNG dừng ở 1 file): ${targetPaths.join(", ")}`
        : "",
      `LOG LỖI BIÊN DỊCH / RUNTIME:\n${tailLog}`,
      "YÊU CẦU: Sửa triệt để lỗi biên dịch / lỗi runtime trên tất cả các tệp liên quan và đảm bảo code chạy sạch không lỗi.",
    ]
      .filter(Boolean)
      .join("\n\n");
    setExtraAiNote(fixPrompt);
    handleAiSolveHomework(fixPrompt, true);
  };

  const handleAiFixFromTeacherReview = (
    reviewText: string,
    reviewerLabel?: string,
    analysis?: AnalyzeReviewResult | null
  ) => {
    const cleanText = reviewText.trim();
    if (!cleanText && !analysis) return;
    const issuesBlock =
      analysis && analysis.issues.length > 0
        ? "\n\nDANH SÁCH DÒNG CODE LỖI ĐÃ ĐƯỢC AI PHÂN TÍCH:\n" +
        analysis.issues
          .map(
            (it, idx) =>
              `${idx + 1}. [${it.file} · Dòng ${it.lineStart}${it.lineEnd > it.lineStart ? `–${it.lineEnd}` : ""}] (${it.severity.toUpperCase()})\n   - Tại sao sai: ${it.reason}\n   - Cách sửa: ${it.suggestedFix}`
          )
          .join("\n")
        : "";
    const fixPrompt =
      `NHẬN XÉT CHẤM BÀI TỪ ${reviewerLabel ? reviewerLabel.toUpperCase() : "GIẢNG VIÊN"}:\n` +
      `${cleanText}` +
      `${issuesBlock}\n\n` +
      `YÊU CẦU BẮT BUỘC: Hãy đọc kỹ code hiện tại, giữ nguyên toàn bộ phần đã làm đúng và sửa triệt để TẤT CẢ lỗi/góp ý nêu trên. Tuyệt đối KHÔNG sửa file test (nếu có).`;
    setExtraAiNote(fixPrompt);
    handleAiSolveHomework(fixPrompt, files.length > 0, { isReviewFix: true });
  };

  const handleAnalyzeTeacherReview = useCallback(
    async (
      reviewText: string,
      statusLabel?: string,
      opts?: { silent?: boolean; stayOnCurrentTab?: boolean }
    ) => {
      if (!selectedHw) return;
      const targetHwId = selectedHw.id;
      if (!isAiReady) {
        if (!opts?.silent) {
          onToast("error", "Chưa nhập AI API Key. Mở tab Cài Đặt để cấu hình trước.");
          onOpenSettings();
        }
        return;
      }
      if (!opts?.stayOnCurrentTab) setLeftTab("review");
      setAnalyzingReview(true);
      try {
        // Auto-load LATEST submitted code (read-only) if editor is empty OR still holds stale files from a previous homework!
        const ownFiles = filesOwnerHwId === targetHwId ? files : [];
        let targetFiles =
          ownFiles.length > 0
            ? ownFiles
            : HW_FILES_DRAFT_CACHE.get(targetHwId)?.files ?? [];
        if (targetFiles.length === 0) {
          const latestGithubUrl =
            selectedSubState.submittedUrl ||
            selectedHw.completion?.githubUrl ||
            hwSubmissions.find((s) => Boolean(s.githubUrl))?.githubUrl ||
            selectedHw.starterUrls?.[0] ||
            "";
          if (latestGithubUrl) {
            const loaded = await handleFetchStarter(latestGithubUrl, { silent: opts?.silent });
            if (loaded.length > 0) targetFiles = loaded;
          } else if (githubConfig.token.trim() && effectiveOwner && repoName.trim()) {
            const loaded = await handleLoadExistingRepoFiles(true);
            if (loaded.length > 0) targetFiles = loaded;
          }
        }

        // Abort if user switched to another homework while loading files
        if (selectedHwIdRef.current !== targetHwId) return;

        const isFailHint =
          /fail|chưa hoàn thành|cần sửa|lỗi|không đạt|0\//i.test(
            `${statusLabel || ""} ${reviewText}`
          );

        const res = await analyzeTeacherReviewWithAiApi({
          aiConfig,
          title: selectedHw.title,
          description: selectedHw.description,
          teacherFeedback: reviewText,
          statusLabel,
          courseName: course?.name,
          sessionName: selectedSessionMeta?.sessionName,
          codeFiles: targetFiles,
        });

        if (selectedHwIdRef.current !== targetHwId) return;

        if (res.ok) {
          const result: AnalyzeReviewResult = {
            summary: res.summary || "Đã hoàn tất đối chiếu code cũ với nhận xét.",
            rootCause: res.rootCause || "",
            issues: res.issues ?? [],
            provider: res.provider || aiConfig.provider,
            usedModel: res.usedModel || aiConfig.model,
            durationMs: res.durationMs ?? 0,
          };
          // If silent auto-run STILL yielded 0 issues on a FAIL homework, unlock autoAnalyzedIdsRef so user can re-trigger cleanly
          if (opts?.silent && result.issues.length === 0 && isFailHint) {
            autoAnalyzedIdsRef.current.delete(targetHwId);
          } else {
            setReviewAnalysisMap((prev) => ({ ...prev, [targetHwId]: result }));
          }
          if (!opts?.silent) {
            onToast(
              "success",
              `Đã phân tích ${result.issues.length} gợi ý sửa (chỉ text — chưa tự sửa code).`
            );
          }
        } else {
          autoAnalyzedIdsRef.current.delete(targetHwId);
          if (!opts?.silent) {
            onToast("error", res.error || "Không phân tích được nhận xét giảng viên.");
          }
        }
      } catch (err) {
        autoAnalyzedIdsRef.current.delete(targetHwId);
        if (!opts?.silent) {
          onToast("error", err instanceof Error ? err.message : String(err));
        }
      } finally {
        setAnalyzingReview(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [aiConfig, course?.name, effectiveOwner, files, filesOwnerHwId, githubConfig.token, hwSubmissions, isAiReady, onOpenSettings, onToast, repoName, selectedHw, selectedSessionMeta?.sessionName, selectedSubState.submittedUrl]
  );

  // AUTO text-only comparison when opening a homework that has teacher feedback or failed status.
  // Strictly READ-ONLY (never generates or modifies code until user clicks "AI Tự sửa code").
  useEffect(() => {
    if (!selectedHw || !isAiReady || analyzingReview || solvingAi) return;
    if (autoAnalyzedIdsRef.current.has(selectedHw.id)) return;
    if (reviewAnalysisMap[selectedHw.id]) return;

    const rel = teacherReviews.filter(
      (r) => !r.homeworkId || r.homeworkId === selectedHw.id
    );
    const hasNote = Boolean(sessionTeacherNote && sessionTeacherNote.trim());
    const latestFailedSub =
      selectedSubState.latestSub &&
        selectedSubState.latestSub.aiDecision &&
        selectedSubState.latestSub.aiDecision.toUpperCase() !== "PASS"
        ? selectedSubState.latestSub
        : hwSubmissions.find(
          (s) => s.aiDecision && s.aiDecision.toUpperCase() !== "PASS" && Boolean(s.aiSummary)
        );
    const isFailedHw = Boolean(latestFailedSub) || selectedSubState.isFailed;
    if (rel.length === 0 && !hasNote && !isFailedHw) return;

    const feedback = [
      ...(hasNote ? [`[Nhận xét chung buổi học]: ${sessionTeacherNote!.trim()}`] : []),
      ...rel.map(
        (r) =>
          `[${r.reviewerName}${r.score !== undefined ? ` · Điểm ${r.score}` : ""}${r.status ? ` · ${r.status}` : ""}]: ${r.comment}`
      ),
      ...(rel.length === 0 && !hasNote && latestFailedSub?.aiSummary
        ? [`[Phản hồi chấm tự động · ${latestFailedSub.aiDecision} · ${latestFailedSub.aiScore ?? 0}/${latestFailedSub.aiMaxScore ?? 100}]: ${latestFailedSub.aiSummary}`]
        : rel.length === 0 && !hasNote && isFailedHw
          ? [`[Trạng thái chấm tự động]: ${selectedSubState.aiDecision || "FAIL"} (${selectedSubState.aiScore ?? 0}/${selectedSubState.aiMaxScore ?? 100}) — hãy kiểm tra toàn bộ code so với đề bài và file test để tìm mọi lỗi gây FAIL.`]
          : []),
    ]
      .filter(Boolean)
      .join("\n");
    if (!feedback.trim()) return;

    autoAnalyzedIdsRef.current.add(selectedHw.id);
    void handleAnalyzeTeacherReview(feedback, isFailedHw ? "Chưa hoàn thành / FAIL" : "Có nhận xét GV", {
      silent: true,
      stayOnCurrentTab: true,
    });
  }, [analyzingReview, handleAnalyzeTeacherReview, hwSubmissions, isAiReady, reviewAnalysisMap, selectedHw, selectedSubState.aiDecision, selectedSubState.aiMaxScore, selectedSubState.aiScore, selectedSubState.isFailed, selectedSubState.latestSub, sessionTeacherNote, solvingAi, teacherReviews]);

  const handleOpenDiffForFile = (fileName: string) => {
    const clean = fileName.trim().toLowerCase();
    const idx = files.findIndex(
      (f) => f.path.toLowerCase() === clean || f.path.toLowerCase().endsWith(`/${clean}`)
    );
    if (idx >= 0) {
      setActiveFileIdx(idx);
      setDiffRequestKey((k) => k + 1);
    }
  };

  const handleJumpToFileByName = (fileName: string) => {
    const clean = fileName.trim().toLowerCase();
    if (!clean || files.length === 0) return;
    const exactIdx = files.findIndex((f) => f.path.toLowerCase() === clean);
    const fuzzyIdx =
      exactIdx >= 0
        ? exactIdx
        : files.findIndex(
          (f) =>
            f.path.toLowerCase().endsWith(`/${clean}`) ||
            f.path.toLowerCase().includes(clean)
        );
    if (fuzzyIdx >= 0) {
      setActiveFileIdx(fuzzyIdx);
      onToast("info", `Đã mở tệp ${files[fuzzyIdx].path} trong VS Code Mini.`);
    } else {
      onToast("info", `Chưa tìm thấy tệp "${fileName}" trong editor hiện tại.`);
    }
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

  const hwOverview = useMemo(() => {
    let total = 0;
    let passed = 0;
    let failed = 0;
    let pending = 0;
    let unsubmitted = 0;
    for (const hs of hwSessions) {
      const t = hs.totalCount || 0;
      const p = hs.passedCount ?? 0;
      const f = hs.failedCount ?? 0;
      const sub = hs.submittedCount ?? 0;
      const pend = hs.pendingCount ?? Math.max(0, sub - p - f);
      const unsub = hs.unsubmittedCount ?? Math.max(0, t - sub);
      total += t;
      passed += p;
      failed += f;
      pending += pend;
      unsubmitted += unsub;
    }
    return { total, passed, failed, pending, unsubmitted };
  }, [hwSessions]);

  const sortedSessionsAsc = useMemo(
    () => [...sessions].sort((a, b) => a.position - b.position),
    [sessions]
  );

  const filteredHwSessions = useMemo(() => {
    const asc = [...hwSessions].sort((a, b) => a.position - b.position);
    if (hwStatusFilter === "all") return asc;
    return asc.filter((hs) => {
      const p = hs.passedCount ?? 0;
      const f = hs.failedCount ?? 0;
      const sub = hs.submittedCount ?? 0;
      const pend = hs.pendingCount ?? Math.max(0, sub - p - f);
      const unsub = hs.unsubmittedCount ?? Math.max(0, (hs.totalCount || 0) - sub);
      if (hwStatusFilter === "unsubmitted") return unsub > 0;
      if (hwStatusFilter === "submitted") return pend > 0 || (sub > 0 && p === 0 && f === 0);
      if (hwStatusFilter === "passed") return p > 0;
      if (hwStatusFilter === "failed") return f > 0;
      return true;
    });
  }, [hwSessions, hwStatusFilter]);

  const autoLanguageMode = useMemo(
    () =>
      isForeignLanguageHomework({
        courseName: course?.name,
        sessionName: selectedSessionMeta?.sessionName,
        homeworkTitle: selectedHw?.title,
        homeworkDescription: selectedHw?.description,
      }),
    [course?.name, selectedHw?.description, selectedHw?.title, selectedSessionMeta?.sessionName]
  );

  const isLanguageMode =
    workspaceModeOverride === "language"
      ? true
      : workspaceModeOverride === "code"
        ? false
        : autoLanguageMode;

  return (
    <div className="hw-layout">
      {/* Refined Linear-Style Homework Tracker Header (Ascending S1 -> Sn) */}
      <div className="hw-tracker-bar">
        <div className="hw-tracker-top">
          <div className="hw-filter-group" role="tablist" aria-label="Lọc trạng thái bài tập">
            <button
              type="button"
              className={`hw-filter-pill ${hwStatusFilter === "all" ? "active" : ""}`}
              onClick={() => setHwStatusFilter("all")}
            >
              <span>Tất cả</span>
              <span className="hw-filter-cnt">{hwOverview.total}</span>
            </button>
            <button
              type="button"
              className={`hw-filter-pill is-unsub ${hwStatusFilter === "unsubmitted" ? "active" : ""}`}
              onClick={() => setHwStatusFilter("unsubmitted")}
            >
              <span className="hw-dot is-unsub" />
              <span>Chưa nộp</span>
              <span className="hw-filter-cnt">{hwOverview.unsubmitted}</span>
            </button>
            <button
              type="button"
              className={`hw-filter-pill is-sub ${hwStatusFilter === "submitted" ? "active" : ""}`}
              onClick={() => setHwStatusFilter("submitted")}
            >
              <span className="hw-dot is-sub" />
              <span>Đã nộp</span>
              <span className="hw-filter-cnt">{hwOverview.pending}</span>
            </button>
            <button
              type="button"
              className={`hw-filter-pill is-pass ${hwStatusFilter === "passed" ? "active" : ""}`}
              onClick={() => setHwStatusFilter("passed")}
            >
              <span className="hw-dot is-pass" />
              <span>Đạt</span>
              <span className="hw-filter-cnt">{hwOverview.passed}</span>
            </button>
            <button
              type="button"
              className={`hw-filter-pill is-fail ${hwStatusFilter === "failed" ? "active" : ""}`}
              onClick={() => setHwStatusFilter("failed")}
            >
              <span className="hw-dot is-fail" />
              <span>Không đạt</span>
              <span className="hw-filter-cnt">{hwOverview.failed}</span>
            </button>
          </div>

          <div className="hw-tracker-actions">
            <div className="hw-mode-segment" role="group" aria-label="Chế độ nộp bài">
              <button
                type="button"
                className={`hw-mode-btn ${!isLanguageMode ? "active" : ""}`}
                onClick={() => setWorkspaceModeOverride("code")}
                title="Chế độ Lập trình (VS Code + GitHub)"
              >
                <Code2 size={12} /> Code
              </button>
              <button
                type="button"
                className={`hw-mode-btn ${isLanguageMode ? "active" : ""}`}
                onClick={() => setWorkspaceModeOverride("language")}
                title="Chế độ Ngoại ngữ (Thu âm + Google Drive Repo)"
              >
                <Globe size={12} /> Ngoại ngữ <span className="sig-new-tag">NEW</span>
              </button>
            </div>
            {sortedSessionsAsc.length > 0 && (
              <select
                className="select hw-jump-select"
                aria-label="Mở nhanh theo buổi học"
                value={selectedSessionId ?? ""}
                onChange={(e) => e.target.value && loadSessionHomework(e.target.value)}
              >
                <option value="">Chọn buổi...</option>
                {sortedSessionsAsc.map((s) => (
                  <option key={s.id} value={s.id}>
                    S{s.position} · {s.name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="hw-refresh-btn"
              onClick={() => handleScanCourse(true)}
              disabled={scanning}
            >
              {scanning ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
              <span>Quét lại</span>
            </button>
          </div>
        </div>

        <div className="hw-session-chips">
          {scanning && hwSessions.length === 0 ? (
            <span style={{ fontSize: 12, color: "var(--text-muted)", display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Loader2 size={12} className="spin" /> Đang quét toàn bộ buổi có bài tập &amp; trạng thái chấm...
            </span>
          ) : filteredHwSessions.length === 0 ? (
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {hwSessions.length === 0
                ? "Chưa quét thấy buổi mở nào có BTVN — bấm Quét lại hoặc chọn buổi ở góc phải."
                : hwStatusFilter === "failed"
                  ? "Tuyệt vời! Không có bài tập nào bị Không đạt trong môn này."
                  : hwStatusFilter === "unsubmitted"
                    ? "Bạn đã nộp hết bài tập ở các buổi đã quét!"
                    : "Không có buổi nào khớp bộ lọc trạng thái này."}
            </span>
          ) : (
            filteredHwSessions.map((hs) => {
              const active = hs.sessionId === selectedSessionId;
              const p = hs.passedCount ?? 0;
              const f = hs.failedCount ?? 0;
              const unsub = hs.unsubmittedCount ?? Math.max(0, hs.totalCount - hs.submittedCount);
              const allPassed = hs.totalCount > 0 && p >= hs.totalCount;
              const allSubmitted = hs.totalCount > 0 && hs.submittedCount >= hs.totalCount;
              const chipTone =
                f > 0
                  ? "is-fail"
                  : allPassed
                    ? "is-pass"
                    : allSubmitted
                      ? "is-sub"
                      : "is-unsub";
              const pillLabel =
                hs.totalCount === 0
                  ? "Chưa bốc bài"
                  : f > 0
                    ? `✕ ${f} lỗi`
                    : allPassed
                      ? `✓ ${p}/${hs.totalCount} Đạt`
                      : allSubmitted
                        ? `● ${hs.submittedCount}/${hs.totalCount} Đã nộp`
                        : `${hs.submittedCount}/${hs.totalCount} · ${unsub} chưa nộp`;
              return (
                <button
                  key={hs.sessionId}
                  type="button"
                  className={`hw-session-chip ${chipTone} ${active ? "active" : ""}`}
                  onMouseEnter={() => prefetchSessionHomework(hs.sessionId)}
                  onClick={() => loadSessionHomework(hs.sessionId)}
                  title={`S${hs.position} · ${hs.sessionName} — Đạt: ${p}, Lỗi: ${f}, Chưa nộp: ${unsub}`}
                >
                  <span style={{ fontWeight: 700 }}>S{hs.position}</span>
                  <span className="hw-chip-name">{hs.sessionName}</span>
                  <span className={`hw-chip-status ${chipTone}`}>
                    {pillLabel}
                    {hs.closed ? " 🔒" : ""}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Sleek Real-Product Notice: Recommend personal free Gemini API Key when using shared default Cloudflare AI */}
      {!dismissedGeminiNotice &&
        (aiConfig.preferDefaultAi === true || !(aiConfig.apiKey || "").trim()) && (
          <div className="hw-gemini-notice" role="status">
            <div className="hw-gemini-notice-left">
              <div className="hw-gemini-icon" aria-hidden="true">
                <Sparkles size={15} />
              </div>
              <div className="hw-gemini-copy">
                <div className="hw-gemini-head">
                  <span className="hw-gemini-title">Khuyên dùng Gemini API Key cá nhân</span>
                  <span className="hw-gemini-pill">Miễn phí · 15 giây</span>
                </div>
                <p className="hw-gemini-desc">
                  AI mặc định (Cloudflare dùng chung) đôi lúc quá tải hoặc viết code/phân tích chưa sâu bằng Gemini. Bạn nên tự gắn <strong>Gemini API Key miễn phí của riêng mình</strong> (tạo trong 15 giây tại Google AI Studio — <strong>chỉ cần bấm Copy key rồi quay lại tab này là tự động gắn sẵn</strong>).
                </p>
              </div>
            </div>
            <div className="hw-gemini-actions">
              <a
                href="https://aistudio.google.com/app/apikey"
                target="_blank"
                rel="noreferrer"
                className="btn btn-xs btn-primary"
                style={{ textDecoration: "none", whiteSpace: "nowrap" }}
              >
                Lấy Gemini Key <ExternalLink size={11} />
              </a>
              <button
                type="button"
                className="btn btn-xs"
                onClick={onOpenSettings}
                style={{ whiteSpace: "nowrap" }}
              >
                Dán vào Cài Đặt
              </button>
              <button
                type="button"
                className="hw-gemini-close"
                title="Ẩn thông báo này"
                aria-label="Ẩn thông báo Gemini"
                onClick={() => {
                  setDismissedGeminiNotice(true);
                  try {
                    sessionStorage.setItem("dismiss_hw_gemini_notice_v1", "1");
                  } catch {
                    // ignore
                  }
                }}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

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
                const itemSubs = submissions.filter((s) => s.homeworkId === item.id);
                const itemSubCount = Math.max(
                  item.submissionCount ?? 0,
                  itemSubs.length,
                  item.completion?.githubUrl ? 1 : 0
                );
                const itemSubmitted = itemSubCount > 0;
                const itemDecision =
                  item.completion?.aiDecision ?? itemSubs[0]?.aiDecision;
                const passed = itemDecision?.toUpperCase() === "PASS";
                const failed = Boolean(itemDecision && itemDecision.toUpperCase() !== "PASS");
                const stateCls = passed
                  ? "hw-tab-passed"
                  : failed
                    ? "hw-tab-failed"
                    : itemSubmitted
                      ? "hw-tab-submitted"
                      : "";
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`btn btn-xs hw-item-tab-btn ${isSelected ? "btn-primary" : ""} ${stateCls}`}
                    onClick={() => setSelectedHwId(item.id)}
                  >
                    <span>
                      Bài {item.position ?? idx + 1}
                      {item.difficultyLevel ? ` (${item.difficultyLevel})` : ""}
                    </span>
                    {passed ? (
                      <span className="hw-tab-pill is-pass">✓ Đạt</span>
                    ) : failed ? (
                      <span className="hw-tab-pill is-fail">✕ Không đạt</span>
                    ) : itemSubmitted ? (
                      <span className="hw-tab-pill is-submitted">● Đã nộp</span>
                    ) : (
                      <span className="hw-tab-pill is-unsub">○ Chưa nộp</span>
                    )}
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

            {selectedHw && (() => {
              const relevantReviews = teacherReviews.filter(
                (r) => !r.homeworkId || r.homeworkId === selectedHw.id
              );
              const hasSessionNote = Boolean(sessionTeacherNote && sessionTeacherNote.trim());
              const totalReviewCount = relevantReviews.length + (hasSessionNote ? 1 : 0);
              const failedSub = hwSubmissions.find(
                (s) =>
                  s.aiDecision &&
                  s.aiDecision.toUpperCase() !== "PASS" &&
                  Boolean(s.aiSummary)
              );
              const isMarkedIncomplete =
                !selectedSubState.isPassed &&
                (selectedHw.completion?.aiDecision?.toUpperCase() === "FAIL" ||
                  relevantReviews.some((r) =>
                    /fail|incomplete|not.?pass|reject|chưa|không đạt|sửa|lỗi/i.test(
                      `${r.status ?? ""} ${r.comment}`
                    )
                  ) ||
                  Boolean(failedSub));

              const combinedFeedback = [
                ...(hasSessionNote
                  ? [`[Nhận xét chung buổi học]: ${sessionTeacherNote!.trim()}`]
                  : []),
                ...relevantReviews.map(
                  (r) =>
                    `[${r.reviewerName}${r.score !== undefined ? ` · Điểm ${r.score}` : ""}${r.status ? ` · ${r.status}` : ""}]: ${r.comment}`
                ),
                ...(relevantReviews.length === 0 && !hasSessionNote && failedSub?.aiSummary
                  ? [`[Phản hồi chấm tự động · ${failedSub.aiDecision}]: ${failedSub.aiSummary}`]
                  : []),
              ]
                .filter(Boolean)
                .join("\n");

              const statusBadgeText = isMarkedIncomplete
                ? "Chưa hoàn thành / Cần sửa"
                : totalReviewCount > 0
                  ? "Đã có nhận xét GV"
                  : undefined;
              const currentAnalysis = reviewAnalysisMap[selectedHw.id] ?? null;

              return (
                <div className="hw-prompt-scroll">
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>{selectedHw.title}</h3>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
                        {selectedSubState.isPassed ? (
                          <span className="badge badge-success">
                            <CheckCircle2 size={10} /> Đã nộp · ĐẠT
                          </span>
                        ) : selectedSubState.isSubmitted ? (
                          <span className={`badge ${isMarkedIncomplete ? "badge-danger" : "badge-success"}`}>
                            <CheckCircle2 size={10} />
                            {isMarkedIncomplete ? "Đã nộp · Cần sửa" : "Đã nộp bài"}
                          </span>
                        ) : (
                          <span className="badge">Chưa nộp</span>
                        )}
                        {selectedHw.difficultyLevel && (
                          <span className="badge badge-purple">{selectedHw.difficultyLevel}</span>
                        )}
                        <span className="badge">
                          Lượt nộp: {selectedSubState.submittedCount}/{selectedSubState.maxSubmissions}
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
                        {isMarkedIncomplete && (
                          <span className="badge badge-danger">
                            <AlertTriangle size={10} /> Chưa hoàn thành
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

                  {/* Prominent Submitted Status Banner so users immediately know they already submitted */}
                  {selectedSubState.isSubmitted && (
                    <div
                      className={`hw-submitted-banner ${selectedSubState.isPassed
                        ? "is-pass"
                        : isMarkedIncomplete
                          ? "is-fail"
                          : "is-submitted"
                        }`}
                    >
                      <div className="hw-submitted-banner-head">
                        <div className="hw-submitted-banner-title">
                          {isMarkedIncomplete && !selectedSubState.isPassed ? (
                            <AlertTriangle size={16} />
                          ) : (
                            <CheckCircle2 size={16} />
                          )}
                          <span>
                            {selectedSubState.isPassed
                              ? "BẠN ĐÃ NỘP BÀI NÀY · ĐẠT"
                              : isMarkedIncomplete
                                ? "BẠN ĐÃ NỘP BÀI NÀY · CẦN SỬA LẠI"
                                : "BẠN ĐÃ NỘP BÀI NÀY RỒI"}
                          </span>
                        </div>
                        <span className="hw-submitted-attempt-pill">
                          {selectedSubState.submittedCount}/{selectedSubState.maxSubmissions} lượt
                        </span>
                      </div>

                      <div className="hw-submitted-banner-meta">
                        <span>
                          {selectedSubState.submittedAt
                            ? `Nộp gần nhất: ${formatDue(selectedSubState.submittedAt)}`
                            : "Đã ghi nhận bài nộp trên hệ thống Rikkei LMS"}
                        </span>
                        {selectedSubState.aiScore !== undefined && (
                          <span>
                            · Điểm chấm: <strong>{selectedSubState.aiScore}/{selectedSubState.aiMaxScore}</strong>
                            {selectedSubState.aiDecision ? ` (${selectedSubState.aiDecision})` : ""}
                          </span>
                        )}
                        <span>
                          ·{" "}
                          {selectedSubState.outOfAttempts
                            ? "Đã hết lượt nộp lại"
                            : `Còn ${selectedSubState.remainingAttempts} lượt nộp lại`}
                        </span>
                      </div>

                      <div className="hw-submitted-banner-actions">
                        {selectedSubState.submittedUrl && (
                          <>
                            <a
                              href={selectedSubState.submittedUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="hw-submitted-link"
                            >
                              <Github size={12} />
                              <span>Mở bài đã nộp trên GitHub</span>
                              <span>
                                {selectedSubState.submittedUrl.includes("drive.google.com")
                                  ? "Mở bài đã nộp trên Google Drive"
                                  : "Mở bài đã nộp trên GitHub"}
                              </span>
                              <ExternalLink size={11} />
                            </a>
                            <button
                              type="button"
                              className="btn btn-xs"
                              onClick={() => handleFetchStarter(selectedSubState.submittedUrl)}
                              disabled={loadingStarter}
                              title="Tải code bạn đã nộp từ GitHub về VS Code Mini để xem hoặc sửa tiếp"
                            >
                              {loadingStarter ? <Loader2 size={11} className="spin" /> : <Download size={11} />}
                              Tải code đã nộp
                            </button>
                          </>
                        )}
                        {isMarkedIncomplete && (
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            onClick={() => setLeftTab("review")}
                          >
                            <MessageSquareText size={11} /> Xem nhận xét &amp; lỗi
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-xs"
                          onClick={() => setLeftTab("history")}
                        >
                          <History size={11} /> Lịch sử ({Math.max(hwSubmissions.length, selectedSubState.submittedCount)})
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Clean Segmented Sub-Tabs inside Left Pane to eliminate clutter */}
                  <div className="hw-left-subtabs" role="tablist" aria-label="Chế độ xem bài tập">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={leftTab === "prompt"}
                      className={`hw-left-subtab ${leftTab === "prompt" ? "active" : ""}`}
                      onClick={() => setLeftTab("prompt")}
                    >
                      <FileText size={13} /> Đề bài
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={leftTab === "review"}
                      className={`hw-left-subtab ${leftTab === "review" ? "active" : ""} ${isMarkedIncomplete ? "is-alert" : ""}`}
                      onClick={() => setLeftTab("review")}
                    >
                      <MessageSquareText size={13} /> Nhận xét &amp; Lỗi
                      {(totalReviewCount > 0 || Boolean(failedSub)) && (
                        <span className={`hw-subtab-count ${isMarkedIncomplete ? "danger" : ""}`}>
                          {Math.max(totalReviewCount, failedSub ? 1 : 0)}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={leftTab === "history"}
                      className={`hw-left-subtab ${leftTab === "history" ? "active" : ""}`}
                      onClick={() => setLeftTab("history")}
                    >
                      <History size={13} /> Lịch sử ({hwSubmissions.length})
                    </button>
                  </div>

                  {/* TAB 1: ĐỀ BÀI (clean, with compact 1-line alert if review/incomplete exists) */}
                  {leftTab === "prompt" && (
                    <>
                      {(totalReviewCount > 0 || Boolean(failedSub)) && (
                        <div className={`hw-review-callout ${isMarkedIncomplete ? "is-danger" : ""}`}>
                          <div className="hw-review-callout-text">
                            {isMarkedIncomplete ? (
                              <AlertTriangle size={14} style={{ color: "#f87171", flexShrink: 0 }} />
                            ) : (
                              <MessageSquareText size={14} style={{ color: "#fbbf24", flexShrink: 0 }} />
                            )}
                            <span>
                              {isMarkedIncomplete
                                ? "Bài chưa hoàn thành / có nhận xét cần sửa"
                                : `Giảng viên đã để lại ${totalReviewCount} nhận xét`}
                            </span>
                          </div>
                          <div className="btn-group">
                            <button
                              type="button"
                              className="btn btn-xs"
                              onClick={() => setLeftTab("review")}
                            >
                              Xem chi tiết
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-primary"
                              disabled={analyzingReview}
                              onClick={() =>
                                handleAnalyzeTeacherReview(combinedFeedback, statusBadgeText)
                              }
                            >
                              {analyzingReview ? (
                                <Loader2 size={11} className="spin" />
                              ) : (
                                <Bot size={11} />
                              )}
                              AI phân tích lỗi
                            </button>
                          </div>
                        </div>
                      )}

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

                      {/* Rendered Full Markdown Assignment Description (Images + Zoom + AI-0 Strikethrough) */}
                      <HomeworkDescriptionView
                        lines={renderedLines}
                        attachments={selectedHw.attachments}
                        starterUrls={selectedHw.starterUrls}
                      />
                    </>
                  )}

                  {/* TAB 2: NHẬN XÉT GV + AI PHÂN TÍCH DÒNG LỖI + TỰ SỬA CODE */}
                  {leftTab === "review" && (
                    <div className="hw-review-panel">
                      {!combinedFeedback ? (
                        <div className="hw-review-empty">
                          <CheckCircle2 size={24} style={{ color: "var(--success)", opacity: 0.7 }} />
                          <div style={{ fontWeight: 600, fontSize: 13 }}>
                            Chưa có nhận xét hay báo lỗi từ giảng viên
                          </div>
                          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                            Khi giảng viên chấm và đánh chưa hoàn thành, nhận xét sẽ tự hiện ở đây để
                            AI phân tích từng dòng code sai và sửa giúp bạn.
                          </div>
                        </div>
                      ) : (
                        <>
                          {/* Compact Action Bar */}
                          <div className="hw-review-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{
                                borderColor: "rgba(56, 189, 248, 0.5)",
                                background: "rgba(56, 189, 248, 0.12)",
                                color: "#7dd3fc",
                                fontWeight: 700,
                                flex: 1,
                              }}
                              disabled={analyzingReview || solvingAi}
                              onClick={() =>
                                handleAnalyzeTeacherReview(combinedFeedback, statusBadgeText)
                              }
                            >
                              {analyzingReview ? (
                                <Loader2 size={13} className="spin" />
                              ) : (
                                <Bot size={13} />
                              )}
                              {analyzingReview
                                ? "AI đang soi từng dòng..."
                                : currentAnalysis
                                  ? "Phân tích lại dòng lỗi"
                                  : "AI Phân tích dòng code sai"}
                            </button>

                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              style={{ flex: 1, fontWeight: 700 }}
                              disabled={solvingAi || analyzingReview}
                              onClick={() =>
                                handleAiFixFromTeacherReview(
                                  combinedFeedback,
                                  "GIẢNG VIÊN",
                                  currentAnalysis
                                )
                              }
                            >
                              {solvingAi ? (
                                <Loader2 size={13} className="spin" />
                              ) : (
                                <Wrench size={13} />
                              )}
                              {solvingAi ? "AI đang tự sửa..." : "AI Tự sửa code"}
                            </button>
                          </div>

                          {/* Teacher Comments (Clean cards) */}
                          <div className="hw-review-list">
                            {hasSessionNote && (
                              <div className="hw-review-card">
                                <div className="hw-review-card-head">
                                  <span className="hw-reviewer-name">Nhận xét chung buổi học</span>
                                  {isMarkedIncomplete && (
                                    <span className="badge badge-danger">Cần sửa</span>
                                  )}
                                </div>
                                <div className="hw-review-comment">{sessionTeacherNote}</div>
                              </div>
                            )}

                            {relevantReviews.map((rev) => (
                              <div key={rev.id} className="hw-review-card">
                                <div className="hw-review-card-head">
                                  <span className="hw-reviewer-name">{rev.reviewerName}</span>
                                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                    {rev.score !== undefined && (
                                      <span className="badge badge-warning">Điểm: {rev.score}</span>
                                    )}
                                    {rev.status && (
                                      <span
                                        className={`badge ${/fail|incomplete|reject|chưa|không/i.test(rev.status)
                                          ? "badge-danger"
                                          : "badge-success"
                                          }`}
                                      >
                                        {rev.status}
                                      </span>
                                    )}
                                    {rev.createdAt && (
                                      <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                        {formatDue(rev.createdAt)}
                                      </span>
                                    )}
                                  </div>
                                </div>
                                {rev.comment && (
                                  <div className="hw-review-comment">{rev.comment}</div>
                                )}
                              </div>
                            ))}

                            {relevantReviews.length === 0 && !hasSessionNote && failedSub?.aiSummary && (
                              <div className="hw-review-card is-danger">
                                <div className="hw-review-card-head">
                                  <span className="hw-reviewer-name">Chấm tự động LMS</span>
                                  <span className="badge badge-danger">
                                    {failedSub.aiScore ?? 0}/{failedSub.aiMaxScore ?? 100} ({failedSub.aiDecision})
                                  </span>
                                </div>
                                <div className="hw-review-comment">{failedSub.aiSummary}</div>
                              </div>
                            )}
                          </div>

                          {/* AI Line-by-Line Analysis Result (Text-Only — NEVER edits code until button clicked) */}
                          {currentAnalysis && (
                            <div className="hw-ai-analysis-box">
                              <div className="hw-ai-analysis-head">
                                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 12.5, color: "#7dd3fc" }}>
                                  <Sparkles size={13} />
                                  Phân tích AI ({currentAnalysis.issues.length} gợi ý · chưa tự sửa code)
                                </span>
                                <span style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                                  {currentAnalysis.usedModel} · {(currentAnalysis.durationMs / 1000).toFixed(1)}s
                                </span>
                              </div>

                              <div className="hw-ai-summary">
                                <div>{currentAnalysis.summary}</div>
                                {currentAnalysis.rootCause && (
                                  <div className="hw-ai-rootcause">
                                    <b>Nguyên nhân chính:</b> {currentAnalysis.rootCause}
                                  </div>
                                )}
                              </div>

                              {currentAnalysis.issues.length > 0 && (
                                <div className="hw-finding-list">
                                  {currentAnalysis.issues.map((it, idx) => (
                                    <div key={`${it.file}-${it.lineStart}-${idx}`} className={`hw-finding-card sev-${it.severity}`}>
                                      <div className="hw-finding-head">
                                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                          <span className={`badge ${it.severity === "error" ? "badge-danger" : it.severity === "warning" ? "badge-warning" : "badge-accent"}`}>
                                            {it.severity === "error" ? "Lỗi" : it.severity === "warning" ? "Cảnh báo" : "Gợi ý"}
                                          </span>
                                          <span className="mono" style={{ fontSize: 12, fontWeight: 700, color: "#f8fafc" }}>
                                            {it.file} · Dòng {it.lineStart}
                                            {it.lineEnd > it.lineStart ? `–${it.lineEnd}` : ""}
                                          </span>
                                        </div>
                                        {files.length > 0 && (
                                          <button
                                            type="button"
                                            className="btn btn-xs"
                                            onClick={() => handleJumpToFileByName(it.file)}
                                          >
                                            Mở tệp
                                          </button>
                                        )}
                                      </div>

                                      {it.codeSnippet && (
                                        <pre className="hw-finding-code mono">{it.codeSnippet}</pre>
                                      )}

                                      <div className="hw-finding-text">
                                        <span className="hw-finding-label bad">Tại sao sai:</span> {it.reason}
                                      </div>
                                      <div className="hw-finding-text">
                                        <span className="hw-finding-label fix">Cách sửa:</span> {it.suggestedFix}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}

                          {/* BEFORE vs AFTER Reconciliation Card (shown after clicking AI Tự sửa code) */}
                          {(() => {
                            const fixComp = fixComparisonMap[selectedHw.id] ?? [];
                            if (fixComp.length === 0) return null;
                            return (
                              <div className="hw-diff-reconcile-box">
                                <div className="hw-ai-analysis-head">
                                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 12.5, color: "#6ee7b7" }}>
                                    <GitCompare size={14} />
                                    Đối chiếu Trước / Sau khi AI sửa ({fixComp.length} tệp thay đổi)
                                  </span>
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-success"
                                    onClick={() => handleOpenDiffForFile(fixComp[0].path)}
                                  >
                                    <GitCompare size={11} /> So sánh song song trên VS Code
                                  </button>
                                </div>

                                <div className="hw-finding-list">
                                  {fixComp.map((fc) => (
                                    <div key={fc.path} className="hw-diff-file-card">
                                      <div className="hw-finding-head">
                                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                          <span className="mono" style={{ fontSize: 12, fontWeight: 700, color: "#f8fafc" }}>
                                            {fc.path}
                                          </span>
                                          {fc.isNew && <span className="badge badge-accent">Tệp mới</span>}
                                          {fc.removedCount > 0 && (
                                            <span className="badge badge-danger">-{fc.removedCount} dòng cũ</span>
                                          )}
                                          {fc.addedCount > 0 && (
                                            <span className="badge badge-success">+{fc.addedCount} dòng mới</span>
                                          )}
                                        </div>
                                        <button
                                          type="button"
                                          className="btn btn-xs"
                                          onClick={() => handleOpenDiffForFile(fc.path)}
                                        >
                                          Xem Diff
                                        </button>
                                      </div>
                                      {fc.previewLines.length > 0 && (
                                        <pre className="hw-diff-preview mono">
                                          {fc.previewLines.map((pl, idx) => (
                                            <div
                                              key={idx}
                                              className={`hw-diff-ln ${pl.type === "del" ? "is-del" : "is-add"}`}
                                            >
                                              <span className="hw-diff-mark">
                                                {pl.type === "del" ? "-" : "+"} L{pl.lineNo}:
                                              </span>{" "}
                                              {pl.text}
                                            </div>
                                          ))}
                                        </pre>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            );
                          })()}
                        </>
                      )}
                    </div>
                  )}

                  {/* TAB 3: LỊCH SỬ NỘP BÀI */}
                  {leftTab === "history" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      {hwSubmissions.length === 0 ? (
                        <div className="hw-review-empty">
                          <History size={22} style={{ opacity: 0.5 }} />
                          <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                            Chưa có lần nộp nào cho bài tập này.
                          </div>
                        </div>
                      ) : (
                        hwSubmissions.map((sub) => (
                          <div key={sub._id} className="sub-history-card">
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                              <span className="badge">Lần #{sub.attemptNo ?? 1}</span>
                              {sub.aiScore !== undefined && (
                                <span
                                  className={`badge ${sub.aiDecision === "PASS" ? "badge-success" : "badge-danger"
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
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>

          {/* RIGHT: AI Code Generator + Multi-File Editor + GitHub Push + LMS Submit */}
          {/* RIGHT: Foreign Language Drive Repo Studio OR Coding VS Code + GitHub Studio */}
          <div className="hw-pane hw-right-pane">
            {isLanguageMode && selectedHw ? (
              <LanguageDriveStudio
                config={config}
                aiConfig={aiConfig}
                isAiReady={isAiReady}
                courseName={course?.name || "Ngoại Ngữ"}
                sessionId={selectedSessionId}
                sessionPosition={selectedSessionMeta?.position}
                sessionName={selectedSessionMeta?.sessionName || "Buổi học"}
                homework={selectedHw}
                extraStripPhrases={extraStripPhrases}
                sessionClosed={sessionClosed}
                outOfAttempts={selectedSubState.outOfAttempts}
                initialSubmittedUrl={selectedSubState.submittedUrl || ""}
                onOpenSettings={onOpenSettings}
                onTraces={onTraces}
                onToast={onToast}
                onSubmittedSuccess={() => {
                  if (selectedSessionId) {
                    void loadSessionHomework(selectedSessionId, true);
                  }
                }}
              />
            ) : (
              <>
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

                {/* VS Code Mini Workbench (Monaco Editor + Copilot + Extensions + Live Preview + Universal Runner) */}
                <VsCodeEditorPane
                  files={files}
                  activeFileIdx={activeFileIdx}
                  repoBaseline={repoBaseline}
                  diffRequestKey={diffRequestKey}
                  aiConfig={aiConfig}
                  isAiReady={isAiReady}
                  githubToken={githubConfig.copilotToken?.trim() || githubConfig.token}
                  homeworkHint={
                    selectedHw
                      ? `${selectedHw.title}: ${(selectedHw.sanitized?.cleanedText || selectedHw.description || "").replace(/\s+/g, " ").slice(0, 260)}`
                      : ""
                  }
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
                    const removed = files[idx];
                    if (!removed) return;
                    if (isPythonTestPath(removed.path)) {
                      onToast("error", `Không được xóa file test đã khóa 🔒 (${removed.path}).`);
                      return;
                    }
                    setFiles((prev) => prev.filter((_, i) => i !== idx));
                    setActiveFileIdx(0);
                    onToast("info", `Đã xóa file ${removed.path} khỏi workspace.`);
                  }}
                  unrelatedPaths={unrelatedCodePaths}
                  onCleanUnrelatedFiles={handleCleanUnrelatedFiles}
                  onAddFile={handleAddFileByName}
                  onRunTests={() => handleRunPythonTest()}
                  onAiFixFromTest={handleAiFixFromTest}
                  onAiFixFromRunError={handleAiFixFromRunError}
                />

                {/* GitHub Push & LMS Submit Box — Progressive Disclosure (UI/UX Pro Max) */}
                <div className="hw-submit-box">
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, fontSize: 12.5, flexWrap: "wrap" }}>
                      <Github size={14} style={{ color: "var(--purple)" }} />
                      Đẩy GitHub &amp; Nộp LMS
                      {selectedSubState.isSubmitted ? (
                        <span className={`badge ${selectedSubState.isPassed ? "badge-success" : "badge-accent"}`}>
                          <CheckCircle2 size={10} /> Đã nộp {selectedSubState.submittedCount}/{selectedSubState.maxSubmissions}
                        </span>
                      ) : (
                        <span className="badge">Chưa nộp</span>
                      )}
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
                      className={`btn btn-sm ${selectedSubState.isSubmitted ? "btn-success" : "btn-primary"}`}
                      onClick={() => handleSubmitUrlToLms()}
                      disabled={
                        submittingLms ||
                        !manualSubmitUrl.trim() ||
                        sessionClosed ||
                        selectedSubState.outOfAttempts
                      }
                      title={
                        selectedSubState.outOfAttempts
                          ? `Bài này đã dùng hết ${selectedSubState.submittedCount}/${selectedSubState.maxSubmissions} lượt nộp`
                          : selectedSubState.isSubmitted
                            ? `Bạn đã nộp ${selectedSubState.submittedCount}/${selectedSubState.maxSubmissions} lần. Bấm để nộp lại phiên bản mới.`
                            : "Nộp link GitHub lên Rikkei LMS"
                      }
                    >
                      {submittingLms ? <Loader2 size={13} className="spin" /> : <Send size={13} />}
                      {sessionClosed
                        ? "Đã khóa nộp"
                        : selectedSubState.outOfAttempts
                          ? `Đã hết lượt (${selectedSubState.submittedCount}/${selectedSubState.maxSubmissions})`
                          : selectedSubState.isSubmitted
                            ? `Nộp lại LMS (${selectedSubState.submittedCount}/${selectedSubState.maxSubmissions})`
                            : "Nộp lên LMS"}
                    </button>
                  </div>

                  {sessionClosed && (
                    <div style={{ fontSize: 11.5, color: "var(--danger)", display: "flex", alignItems: "center", gap: 5 }}>
                      <AlertCircle size={12} />
                      Buổi này đã khóa nộp bài trên LMS (lớp đã điểm danh buổi sau).
                    </div>
                  )}
                  {selectedSubState.submittedUrl && (
                    <div style={{ fontSize: 11.5, color: "var(--success)", display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                      <CheckCircle2 size={12} />
                      <span>
                        Đã nộp gần nhất
                        {selectedSubState.submittedAt ? ` (${formatDue(selectedSubState.submittedAt)})` : ""}:
                      </span>
                      <a
                        href={selectedSubState.submittedUrl}
                        target="_blank"
                        rel="noreferrer"
                        style={{ color: "var(--accent)", wordBreak: "break-all" }}
                      >
                        {selectedSubState.submittedUrl}
                      </a>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
