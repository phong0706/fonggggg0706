import crypto from "node:crypto";
import type { NormalizedLesson } from "./normalizer.ts";
import type { QuizAnswerPayload, QuizQuestionInput } from "./aiSolver.ts";
import { globalDnsCache } from "./securityHardening.ts";

// Per-process HMAC key for anti-cache-poisoning on Verified Question Bank
const QUESTION_CACHE_HMAC_SECRET =
  process.env.QUESTION_CACHE_HMAC_KEY || crypto.randomBytes(32).toString("hex");

// ============================================================================
// #6 + Hardened Transport: TLS 1.3 + Session Resumption + Strict Cert + In-Memory DNS Cache
// ============================================================================
let fastTransportInitialized = false;

export async function initFastHttpTransport(): Promise<boolean> {
  if (fastTransportInitialized) return true;
  fastTransportInitialized = true;
  try {
    // Node 18-26 ships undici internally; configure TLS 1.3 + Session Reuse + Strict Cert + In-Memory DNS Cache
    const undiciSpecifier = "undici";
    const undiciMod = (await import(undiciSpecifier).catch(() => null)) as {
      Agent?: new (opts: Record<string, unknown>) => unknown;
      setGlobalDispatcher?: (dispatcher: unknown) => void;
    } | null;
    if (undiciMod?.Agent && undiciMod?.setGlobalDispatcher) {
      const agent = new undiciMod.Agent({
        keepAliveTimeout: 30_000,
        keepAliveMaxTimeout: 120_000,
        connections: 32,
        pipelining: 1,
        allowH2: true,
        connect: {
          rejectUnauthorized: true, // Strict TLS certificate validation (never disable SSL!)
          minVersion: "TLSv1.3",
          maxCachedSessions: 128, // TLS 1.3 session ticket reuse (0-RTT / fast resume)
          lookup: globalDnsCache.createLookupFn(), // 8-minute In-Memory DNS Cache
        },
      });
      undiciMod.setGlobalDispatcher(agent);
      return true;
    }
  } catch {
    // Graceful fallback to Node's default global fetch dispatcher (strict TLS remains enabled by default)
  }
  return false;
}

// ============================================================================
// #2 Adaptive Rate-Limit Governor (TCP AIMD-style Concurrency & Stagger Control)
// ============================================================================
export class AdaptiveRateGovernor {
  private staggerMs: number;
  private concurrency: number;
  private readonly minStaggerMs: number;
  private readonly maxStaggerMs: number;
  private readonly minConcurrency: number;
  private readonly maxConcurrency: number;
  private consecutiveSuccesses = 0;
  private rateLimitHits = 0;

  constructor(opts?: {
    initialStaggerMs?: number;
    minStaggerMs?: number;
    maxStaggerMs?: number;
    initialConcurrency?: number;
    minConcurrency?: number;
    maxConcurrency?: number;
  }) {
    this.minStaggerMs = opts?.minStaggerMs ?? 70;
    this.maxStaggerMs = opts?.maxStaggerMs ?? 600;
    this.minConcurrency = opts?.minConcurrency ?? 2;
    this.maxConcurrency = opts?.maxConcurrency ?? 6;
    this.staggerMs = Math.max(
      this.minStaggerMs,
      Math.min(this.maxStaggerMs, opts?.initialStaggerMs ?? 140)
    );
    this.concurrency = Math.max(
      this.minConcurrency,
      Math.min(this.maxConcurrency, opts?.initialConcurrency ?? 6)
    );
  }

  public getStaggerMs(): number {
    return this.staggerMs;
  }

  /** Human-like cadence: adds symmetric ±20..40ms random jitter to avoid robotic fixed intervals */
  public getJitteredStaggerMs(): number {
    const spread = Math.min(40, Math.max(20, Math.round(this.staggerMs * 0.28)));
    const delta = Math.round((Math.random() * 2 - 1) * spread);
    return Math.max(45, this.staggerMs + delta);
  }

  public getConcurrency(): number {
    return this.concurrency;
  }

  public getStats(): { staggerMs: number; concurrency: number; rateLimitHits: number } {
    return {
      staggerMs: this.staggerMs,
      concurrency: this.concurrency,
      rateLimitHits: this.rateLimitHits,
    };
  }

  /** Additive Increase: tighten stagger & recover concurrency after smooth 200 streaks */
  public recordSuccess(): void {
    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= 4) {
      this.consecutiveSuccesses = 0;
      this.staggerMs = Math.max(this.minStaggerMs, Math.round(this.staggerMs - 15));
      if (this.concurrency < this.maxConcurrency && this.staggerMs <= 140) {
        this.concurrency += 1;
      }
    }
  }

  /** Multiplicative Decrease: back off immediately on HTTP 429 or rate-limit signal */
  public recordRateLimit(): void {
    this.consecutiveSuccesses = 0;
    this.rateLimitHits += 1;
    this.staggerMs = Math.min(this.maxStaggerMs, Math.max(220, Math.round(this.staggerMs * 2)));
    this.concurrency = Math.max(this.minConcurrency, this.concurrency - 1);
  }
}

// ============================================================================
// #3B Per-Account Rate-Limit Isolation Registry (Account A's 429 never slows Account B)
// ============================================================================
export class AccountGovernorRegistry {
  private readonly governors = new Map<
    string,
    { governor: AdaptiveRateGovernor; lastUsedMs: number }
  >();
  private readonly idleTtlMs = 30 * 60 * 1000;

  public getForAccount(
    accountHash: string,
    opts?: ConstructorParameters<typeof AdaptiveRateGovernor>[0]
  ): AdaptiveRateGovernor {
    const now = Date.now();
    // Opportunistic prune of stale accounts
    if (this.governors.size > 50) {
      for (const [k, v] of this.governors.entries()) {
        if (now - v.lastUsedMs > this.idleTtlMs) this.governors.delete(k);
      }
    }
    const existing = this.governors.get(accountHash);
    if (existing) {
      existing.lastUsedMs = now;
      return existing.governor;
    }
    const governor = new AdaptiveRateGovernor(opts);
    this.governors.set(accountHash, { governor, lastUsedMs: now });
    return governor;
  }
}

export const globalAccountGovernorRegistry = new AccountGovernorRegistry();

// ============================================================================
// #7 Request Coalescing & Short-TTL Metadata Cache
// ============================================================================
export class MetadataCoalescer {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, { value: unknown; expiresAt: number }>();
  private readonly defaultTtlMs: number;

  constructor(defaultTtlMs = 8_000) {
    this.defaultTtlMs = defaultTtlMs;
  }

  public async getOrFetch<T>(
    key: string,
    fetcher: () => Promise<T>,
    ttlMs = this.defaultTtlMs
  ): Promise<T> {
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.value as T;
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    const promise = fetcher()
      .then((val) => {
        if (ttlMs > 0) {
          this.cache.set(key, { value: val, expiresAt: Date.now() + ttlMs });
        }
        return val;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  public invalidatePrefix(prefix: string): void {
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) this.cache.delete(k);
    }
  }
}

// ============================================================================
// #13 Verified Anonymous Question-Hash Cache (0ms hit on repeated/review Qs)
// ============================================================================
interface VerifiedAnswerRecord {
  selectedOptionTexts: string[];
  orderedBlockTexts: string[];
  blankAnswers: string[];
  expiresAt: number;
}

const VERIFIED_Q_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const VERIFIED_Q_MAX_ENTRIES = 1_000;

function normalizeTextForHash(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function hashQuestionContent(q: QuizQuestionInput): string | null {
  const prompt = normalizeTextForHash(
    String(q.content ?? q.question ?? "")
  );
  if (!prompt || prompt.length < 6) return null;
  const optTexts = (q.options ?? [])
    .map((o) => normalizeTextForHash(String(o.content ?? o.text ?? "")))
    .filter(Boolean)
    .sort();
  const payload = `${String(q.type ?? "mcq").toLowerCase()}|${prompt}|${optTexts.join("||")}`;
  // HMAC-SHA256 keyed cache key prevents cache poisoning & predictable key collision
  return crypto
    .createHmac("sha256", QUESTION_CACHE_HMAC_SECRET)
    .update(payload)
    .digest("hex")
    .slice(0, 24);
}

export class VerifiedQuestionBankCache {
  private readonly store = new Map<string, VerifiedAnswerRecord>();

  public lookup(q: QuizQuestionInput): QuizAnswerPayload | null {
    const qId = q._id || q.id;
    if (!qId) return null;
    const h = hashQuestionContent(q);
    if (!h) return null;
    const rec = this.store.get(h);
    if (!rec) return null;
    if (Date.now() > rec.expiresAt) {
      this.store.delete(h);
      return null;
    }

    // Re-map stored verified option texts back to this instance's option IDs
    if (rec.selectedOptionTexts.length > 0 && Array.isArray(q.options)) {
      const matchedIds: string[] = [];
      for (const targetText of rec.selectedOptionTexts) {
        const found = q.options.find(
          (o) => normalizeTextForHash(String(o.content ?? o.text ?? "")) === targetText
        );
        const optId = found?._id || found?.id;
        if (optId) matchedIds.push(optId);
      }
      if (matchedIds.length === rec.selectedOptionTexts.length) {
        return {
          questionId: qId,
          selectedOptionIds: matchedIds,
          orderedBlockIds: [],
          blankAnswers: [],
          matchedPairs: [],
        };
      }
    }
    return null;
  }

  public recordVerified(q: QuizQuestionInput, answer: QuizAnswerPayload): void {
    const h = hashQuestionContent(q);
    if (!h) return;
    if (!Array.isArray(q.options) || !answer.selectedOptionIds?.length) return;

    const selectedTexts = answer.selectedOptionIds
      .map((id) => {
        const opt = q.options?.find((o) => (o._id || o.id) === id);
        return opt ? normalizeTextForHash(String(opt.content ?? opt.text ?? "")) : "";
      })
      .filter(Boolean);

    if (selectedTexts.length === 0) return;

    if (this.store.size >= VERIFIED_Q_MAX_ENTRIES) {
      const oldest = this.store.keys().next().value;
      if (oldest) this.store.delete(oldest);
    }

    this.store.set(h, {
      selectedOptionTexts: selectedTexts,
      orderedBlockTexts: [],
      blankAnswers: [],
      expiresAt: Date.now() + VERIFIED_Q_TTL_MS,
    });
  }

  public size(): number {
    return this.store.size;
  }
}

export const globalVerifiedQuestionBank = new VerifiedQuestionBankCache();

// ============================================================================
// #4 Critical-Path + #5 Fast-Track + #14 Reading-Only + LPT Priority Sorter
// ============================================================================
export interface PrioritizedLessonItem {
  lesson: NormalizedLesson;
  lIdx: number;
  lane: "fast-track" | "critical-path" | "reading-only" | "lpt-video";
}

/**
 * Classifies and sorts unlocked incomplete lessons into 4 execution lanes:
 * 1. fast-track: lessons whose existing createdAt already elapsed past 3x threshold (<1s submit!)
 * 2. critical-path: lessons immediately before a LOCKED lesson (unblocks downstream chain ASAP!)
 * 3. reading-only: lessons with Reading but NO Video (pre-open at t=0 to overlap 11-16s pacing!)
 * 4. lpt-video: remaining video lessons sorted by durationTime DESC (Longest-Job-First)
 */
export function prioritizeLessonsForExecution(
  allLessons: NormalizedLesson[],
  candidates: Array<{ lesson: NormalizedLesson; lIdx: number }>,
  openedAtByLessonId: Map<string, number>,
  serverNowMs: number
): PrioritizedLessonItem[] {
  const lockedIndexSet = new Set<number>();
  for (let i = 0; i < allLessons.length; i += 1) {
    const l = allLessons[i];
    if (l && !l.completed && (l.locked || (l.status ?? "").toUpperCase() === "LOCKED")) {
      lockedIndexSet.add(i);
    }
  }

  const fastTrack: PrioritizedLessonItem[] = [];
  const criticalPath: PrioritizedLessonItem[] = [];
  const readingOnly: PrioritizedLessonItem[] = [];
  const lptVideo: PrioritizedLessonItem[] = [];

  for (const item of candidates) {
    const { lesson, lIdx } = item;
    const openedAt = openedAtByLessonId.get(lesson.id);
    const dur = typeof lesson.durationTime === "number" && lesson.durationTime > 0 ? lesson.durationTime : 0;
    const minPct =
      typeof lesson.videoMinWatchPercent === "number" && lesson.videoMinWatchPercent > 0
        ? lesson.videoMinWatchPercent
        : 80;
    const thresholdMs = dur > 0 ? Math.ceil(((dur * (minPct / 100)) / 3) * 1000) : 0;

    // Lane 1: Fast-Track (already past 3x server threshold from earlier open!)
    if (
      typeof openedAt === "number" &&
      ((lesson.hasVideo && dur > 0 && serverNowMs - openedAt >= thresholdMs) ||
        (!lesson.hasVideo && serverNowMs - openedAt >= 12_000))
    ) {
      fastTrack.push({ lesson, lIdx, lane: "fast-track" });
      continue;
    }

    // Lane 2: Critical-Path (immediately precedes a LOCKED lesson in the session)
    if (lockedIndexSet.has(lIdx + 1)) {
      criticalPath.push({ lesson, lIdx, lane: "critical-path" });
      continue;
    }

    // Lane 3: Reading-Only (no required video -> overlap 11-16s natural read window at t=0!)
    if (lesson.hasReading && (!lesson.hasVideo || lesson.videoCompleted || lesson.videoRequired === false)) {
      readingOnly.push({ lesson, lIdx, lane: "reading-only" });
      continue;
    }

    // Lane 4: LPT Video (longest duration first)
    lptVideo.push({ lesson, lIdx, lane: "lpt-video" });
  }

  criticalPath.sort((a, b) => (b.lesson.durationTime ?? 0) - (a.lesson.durationTime ?? 0));
  lptVideo.sort((a, b) => (b.lesson.durationTime ?? 0) - (a.lesson.durationTime ?? 0));

  return [...fastTrack, ...criticalPath, ...readingOnly, ...lptVideo];
}
