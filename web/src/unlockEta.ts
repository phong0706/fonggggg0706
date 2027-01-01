import type { MultiCourseProgressItem, NormalizedLesson, NormalizedSession } from "./types";

/**
 * Parallel LPT makespan calculator: simulates `concurrency` parallel workers
 * (matches MAX_PARALLEL_LESSONS = 6 and MAX_PARALLEL_SESSIONS = 4 on backend).
 */
function parallelMakespan(durationsSec: number[], concurrency: number): number {
  const valid = durationsSec.filter((d) => d > 0).sort((a, b) => b - a);
  if (valid.length === 0) return 0;
  const slots = new Array(Math.max(1, Math.min(concurrency, valid.length))).fill(0);
  for (const d of valid) {
    let minIdx = 0;
    for (let i = 1; i < slots.length; i += 1) {
      if (slots[i] < slots[minIdx]) minIdx = i;
    }
    slots[minIdx] += d;
  }
  return Math.max(...slots);
}

/**
 * Exact per-lesson remaining duration (seconds) matching Rikkei LMS 3x server video formula:
 *   videoSec = ceil((durationTime * minWatchPercent / 100) / 3) + 2s overhead
 *   readingSec = 6s (plain) / 16s (essay), runs in parallel with video
 *   quizSec = 5s, runs in parallel with video
 */
export function estimateLessonRemainingSec(lesson: NormalizedLesson): number {
  if (lesson.completed) return 0;

  let videoSec = 0;
  if (lesson.hasVideo && !lesson.videoCompleted && lesson.videoRequired !== false) {
    const dur =
      typeof lesson.durationTime === "number" && lesson.durationTime > 0
        ? lesson.durationTime
        : 300;
    const minPct =
      typeof lesson.videoMinWatchPercent === "number" && lesson.videoMinWatchPercent > 0
        ? lesson.videoMinWatchPercent
        : 80;
    videoSec = Math.ceil((dur * (minPct / 100)) / 3) + 2;
  }

  let readingSec = 0;
  if (lesson.hasReading && !lesson.readingCompleted && lesson.readingRequired !== false) {
    readingSec = 10;
  }

  let quizSec = 0;
  if (lesson.hasQuiz && !lesson.quizCompleted && lesson.quizRequired !== false) {
    quizSec = 5;
  }

  // Video runs in parallel with Reading -> Quiz chain inside each lesson
  return Math.max(videoSec, readingSec + quizSec, 3);
}

/**
 * Exact per-session remaining duration (seconds):
 * - Unlocked pending lessons run up to 3 in parallel (`MAX_PARALLEL_LESSONS = 3`)
 * - Locked pending lessons run sequentially after unlocked lessons finish
 */
export function estimateSessionRemainingSec(
  session: NormalizedSession,
  fallbackSessionSec = 110
): number {
  if (session.completed) return 0;
  if (!session.lessons || session.lessons.length === 0) {
    // Session detail not yet loaded: scale by remaining lesson count if known
    const remLessons = Math.max(0, (session.totalLessons || 0) - (session.completedLessons || 0));
    if (remLessons > 0) {
      // Average lesson at 3x speed (~85s), 6 in parallel if unlocked or sequential if locked
      return session.locked
        ? remLessons * 85
        : Math.ceil(remLessons / 6) * 85;
    }
    return fallbackSessionSec;
  }

  const unlockedDurs: number[] = [];
  let lockedSum = 0;
  for (const l of session.lessons) {
    if (l.completed) continue;
    const sec = estimateLessonRemainingSec(l);
    if (l.locked) lockedSum += sec;
    else unlockedDurs.push(sec);
  }
  const unlockedMakespan = parallelMakespan(unlockedDurs, 6);
  return unlockedMakespan + lockedSum;
}

/**
 * Exact full-course remaining duration (seconds):
 * - Unlocked incomplete sessions run up to 2 in parallel (`MAX_PARALLEL_SESSIONS = 2`)
 * - Locked incomplete sessions run sequentially after unlocked sessions complete
 */
export function estimateCourseRemainingSec(
  sessions: NormalizedSession[],
  maxSessions = 0
): number {
  const pending = sessions.filter((s) => !s.completed);
  if (pending.length === 0) return 0;
  const scoped = maxSessions > 0 ? pending.slice(0, maxSessions) : pending;

  // Compute empirical average from already-loaded sessions for unloaded ones
  const loadedDurs = scoped
    .filter((s) => s.lessons && s.lessons.length > 0)
    .map((s) => estimateSessionRemainingSec(s));
  const avgSec =
    loadedDurs.length > 0
      ? Math.round(loadedDurs.reduce((a, b) => a + b, 0) / loadedDurs.length)
      : 110;

  const unlockedDurs: number[] = [];
  let lockedSum = 0;
  for (const s of scoped) {
    const sec = estimateSessionRemainingSec(s, avgSec);
    if (s.locked) lockedSum += sec;
    else unlockedDurs.push(sec);
  }
  return parallelMakespan(unlockedDurs, 4) + lockedSum;
}

/**
 * Multi-course parallel unlock ETA: courses run simultaneously -> max across active courses.
 */
export function estimateMultiCourseRemainingSec(items: MultiCourseProgressItem[]): number {
  const active = items.filter((it) => !it.done);
  if (active.length === 0) return 0;
  let maxCourseSec = 0;
  for (const it of active) {
    const remSessions = Math.max(
      1,
      (it.totalSessions || 1) - (it.completedSessions || 0) - (it.sessionsCompletedNow || 0)
    );
    // Conservative ~1.8 min/session (108s) when running parallel lessons inside each session
    maxCourseSec = Math.max(maxCourseSec, remSessions * 108);
  }
  return maxCourseSec;
}

/**
 * Parse live remaining seconds from server countdown message (e.g. "còn 42s") if present.
 */
export function parseLiveWaitRemSec(message?: string | null): number | null {
  if (!message) return null;
  const m = message.match(/còn\s+(\d+)\s*s/i) || message.match(/sau\s+(\d+)\s*s/i);
  if (!m?.[1]) return null;
  const val = Number(m[1]);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/**
 * Format ETA cleanly in Vietnamese minutes (e.g. "~2 phút 15 giây", "~12 phút", "< 1 phút")
 * plus projected local finish clock time ("HH:MM").
 */
export function formatEtaMinutes(seconds: number): {
  durationLabel: string;
  finishAtLabel: string;
} {
  const safeSec = Math.max(0, Math.round(seconds));
  const finishDate = new Date(Date.now() + safeSec * 1000);
  const hh = String(finishDate.getHours()).padStart(2, "0");
  const mm = String(finishDate.getMinutes()).padStart(2, "0");
  const finishAtLabel = `${hh}:${mm}`;

  if (safeSec <= 10) {
    return { durationLabel: "Sắp xong (< 10 giây)", finishAtLabel };
  }
  if (safeSec < 60) {
    return { durationLabel: `~${safeSec} giây`, finishAtLabel };
  }
  const mins = Math.floor(safeSec / 60);
  const remSec = safeSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return {
      durationLabel: remMins > 0 ? `~${hrs} giờ ${remMins} phút` : `~${hrs} giờ`,
      finishAtLabel,
    };
  }
  if (mins >= 5 || remSec === 0) {
    return { durationLabel: `~${remSec >= 30 ? mins + 1 : mins} phút`, finishAtLabel };
  }
  return { durationLabel: `~${mins} phút ${remSec} giây`, finishAtLabel };
}
