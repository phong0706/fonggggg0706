import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ============================================================================
// Configuration & Environment Loading
// ============================================================================

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BASE_URL = "https://lms.pttc1.edu.vn";
const DEFAULT_USER_AGENT = "api-client/1.0";

function loadDotEnv(envFilePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(envFilePath)) {
    return result;
  }
  const content = fs.readFileSync(envFilePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

function resolveEnvConfig(envFilePath = path.join(MODULE_DIR, ".env")): {
  moodleSession: string;
  moodleId1?: string;
} {
  const fileEnv = loadDotEnv(envFilePath);
  // Environment variables only fill in keys not set in the sibling .env file.
  const get = (name: string): string | undefined => {
    const fromFile = fileEnv[name];
    if (fromFile !== undefined && fromFile !== "") {
      return fromFile;
    }
    const fromProc = process.env[name];
    return fromProc !== undefined && fromProc !== "" ? fromProc : undefined;
  };

  const moodleSession =
    get("PTTC1_LMS_MOODLE_SESSION") ?? get("LMS_PTTC1_MOODLE_SESSION");
  if (!moodleSession) {
    throw new Error(
      "Missing LMS_PTTC1_MOODLE_SESSION (or PTTC1_LMS_MOODLE_SESSION) in .env or environment variables."
    );
  }
  return {
    moodleSession,
    moodleId1: get("PTTC1_LMS_MOODLE_ID1") ?? get("LMS_PTTC1_MOODLE_ID"),
  };
}

// ============================================================================
// Public Types & Interfaces
// ============================================================================

export interface Pttc1LmsClientOptions {
  baseUrl?: string;
  envFilePath?: string;
  moodleSession?: string;
  moodleId1?: string;
  userAgent?: string;
  requestDelayMs?: number;
  requestTimeoutMs?: number;
  maxPages?: number;
  maxRetryAfterMs?: number;
  /**
   * Must be explicitly set to true to invoke any write/mutation endpoint
   * (video progress updates, manual completion toggles, forum replies, etc.).
   * Defaults to false (strictly read-only).
   */
  allowWrite?: boolean;
}

export interface MoodleAjaxErrorPayload {
  message?: string;
  errorcode?: string;
  link?: string;
  moreinfourl?: string;
  debuginfo?: string;
}

export interface MoodleAjaxEnvelope<T> {
  error: boolean;
  data?: T;
  exception?: MoodleAjaxErrorPayload;
}

// --- (0) Enrolled Courses ---

export interface CourseInstructor {
  name: string;
  url: string;
  picture: string;
}

export interface RawEnrolledCourse {
  id: number;
  fullname: string;
  shortname: string;
  idnumber: string;
  summary: string;
  summaryformat: number;
  startdate: number;
  enddate: number;
  visible: boolean;
  showactivitydates: boolean;
  showcompletionconditions: boolean;
  pdfexportfont?: string;
  fullnamedisplay: string;
  viewurl: string;
  courseimage: string;
  progress: number;
  hasprogress: boolean;
  isfavourite: boolean;
  hidden: boolean;
  showshortname: boolean;
  coursecategory: string;
  instructor?: string;
  hasrating?: boolean;
  instructorcount?: string;
  activitydata?: string;
}

export interface EnrolledCourse {
  id: number;
  fullname: string;
  shortname: string;
  summary: string;
  startDate: number;
  startDateIso: string | null;
  endDate: number;
  endDateIso: string | null;
  visible: boolean;
  viewUrl: string;
  courseImageUrl: string;
  progressPercent: number | null;
  hasProgress: boolean;
  isFavourite: boolean;
  hidden: boolean;
  category: string;
  instructor: CourseInstructor | null;
  activityProgressText: string | null;
  completedActivities: number | null;
  totalActivities: number | null;
}

export type CourseClassification =
  | "all"
  | "inprogress"
  | "future"
  | "past"
  | "favourites"
  | "hidden";

export interface GetEnrolledCoursesOptions {
  classification?: CourseClassification;
  sort?: "fullname" | "ul.timeaccess desc" | "shortname";
  offset?: number;
  limit?: number;
}

// --- (1) Course Content, Sections, Modules & Completion State ---

export interface CourseHeaderState {
  id: number;
  numsections: number;
  sectionlist: number[];
  editmode: boolean;
  highlighted: string;
  maxsections: number;
  baseurl: string;
  statekey: string;
  maxbytes: number;
  maxbytestext: string;
}

export interface CourseModule {
  id: number;
  anchor: string;
  name: string;
  visible: boolean;
  stealth: boolean;
  sectionId: number;
  sectionNumber: number;
  userVisible: boolean;
  hasRestrictions: boolean;
  modNameLocalized: string;
  indent: number;
  groupMode: number;
  module: string;
  plugin: string;
  delegateSection: boolean;
  accessVisible: boolean;
  url: string | null;
  isTrackedUser: boolean;
  completionState: number;
  isOverallComplete: boolean;
  allowStealth: boolean;
}

export interface CourseSection {
  id: number;
  section: number;
  number: number;
  title: string;
  hasSummary: boolean;
  rawTitle: string | null;
  cmList: number[];
  visible: boolean;
  sectionUrl: string;
  current: boolean;
  indexCollapsed: boolean;
  contentCollapsed: boolean;
  hasRestrictions: boolean;
  bulkEditable: boolean;
  component: string | null;
  itemId: number | null;
  modules: CourseModule[];
}

export interface CourseCompletionSummary {
  courseId: number;
  totalSections: number;
  totalModules: number;
  trackedModules: number;
  completedModules: number;
  incompleteModules: number;
  completionPercent: number;
  moduleCountsByType: Record<string, number>;
  incompleteModuleList: Array<{
    cmId: number;
    module: string;
    name: string;
    sectionNumber: number;
    completionState: number;
  }>;
}

export interface CourseState {
  course: CourseHeaderState;
  sections: CourseSection[];
  modules: CourseModule[];
  completionSummary: CourseCompletionSummary;
}

export interface ResourceFilesResult {
  cmId: number;
  title: string | null;
  fileUrls: string[];
  completionRequirements: string[];
}

// --- (2) Video Lecture Playback (mod_videotime + Vimeo) ---

export interface VideoTimeInstance {
  id: number;
  cmId: number;
  course: number;
  name: string;
  intro: string;
  introformat: number;
  vimeo_url: string;
  video_description: string;
  video_description_format: number;
  timemodified: number;
  completion_on_view_time: boolean;
  completion_on_view_time_second: number | null;
  completion_on_finish: boolean;
  completion_on_percent: boolean;
  completion_on_percent_value: number;
  autoplay: boolean;
  byline: boolean;
  color: string;
  height: string;
  maxheight: string;
  maxwidth: string;
  muted: boolean;
  playsinline: boolean;
  portrait: boolean;
  speed: boolean;
  title: boolean;
  transparent: boolean;
  autopause: boolean;
  background: boolean;
  controls: boolean;
  pip: boolean;
  dnt: boolean;
  width: string;
  responsive: boolean;
  label_mode: number;
  viewpercentgrade: number | null;
  next_activity_button: number | null;
  next_activity_id: number | null;
  next_activity_auto: number | null;
  option_loop: boolean;
  resume_playback: number | null;
  preview_picture: number | null;
  show_description: number | null;
  show_title: number | null;
  show_tags: number | null;
  show_duration: number | null;
  show_viewed_duration: number | null;
  columns: number | null;
  preventfastforwarding: number | null;
}

export interface VimeoOEmbed {
  type: string;
  version: string;
  provider_name: string;
  provider_url: string;
  title: string;
  author_name: string;
  author_url: string;
  account_type?: string;
  html: string;
  iframeSrc: string | null;
  width: number;
  height: number;
  duration: number;
  description: string;
  thumbnail_url: string;
  thumbnail_width: number;
  thumbnail_height: number;
  upload_date: string;
  video_id: number;
  uri: string;
}

export interface VimeoStreamQuality {
  id: string;
  profile: string;
  fps: number;
  quality: string;
}

export interface VimeoAdaptiveFormat {
  defaultCdn: string | null;
  manifestUrl: string | null;
  avcManifestUrl: string | null;
  separateAv: boolean;
  streams: VimeoStreamQuality[];
}

export interface VimeoProgressiveStream {
  url: string;
  mime: string;
  width: number;
  height: number;
  fps: number;
  quality: string;
}

export interface VimeoPlaybackManifest {
  playerUrl: string;
  videoId: number | null;
  title: string | null;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  ownerName: string | null;
  dash: VimeoAdaptiveFormat | null;
  hls: VimeoAdaptiveFormat | null;
  progressive: VimeoProgressiveStream[];
}

export interface VideoLecturePlayback {
  cmId: number;
  videotime: VideoTimeInstance;
  oembed: VimeoOEmbed | null;
  playback: VimeoPlaybackManifest | null;
}

export interface DashTrackSegment {
  start: number;
  end: number;
  url: string;
  size: number;
}

export interface DashVideoTrack {
  id: string;
  format: string;
  mime_type: string;
  codecs: string;
  bitrate: number;
  avg_bitrate: number;
  duration: number;
  framerate: number;
  width: number;
  height: number;
  segments: DashTrackSegment[];
}

export interface DashAudioTrack {
  id: string;
  format: string;
  mime_type: string;
  codecs: string;
  bitrate: number;
  avg_bitrate: number;
  duration: number;
  channels: number;
  sample_rate: number;
  segments: DashTrackSegment[];
}

export interface DashPlaylist {
  clip_id: string;
  base_url: string;
  video: DashVideoTrack[];
  audio: DashAudioTrack[];
}

// --- (3) VideoTime Pro & Completion Tracking ---

export interface VideoTimeProSession {
  id: number;
  state?: number;
  percent_watch?: number;
  current_watch_time?: number;
  [key: string]: unknown;
}

// --- (4) Forums, Discussions, Posts & Comments ---

export interface ForumDiscussionSummary {
  discussionId: number;
  forumId: number | null;
  subject: string;
  url: string;
  authorName: string;
  createdTimestamp: number | null;
  createdIso: string | null;
  lastPostAuthorName: string;
  lastPostTimestamp: number | null;
  lastPostIso: string | null;
  lastPostId: number | null;
  replyCount: number;
  isLocked: boolean;
  isFavourited: boolean;
  isSubscribed: boolean;
}

export interface ForumDiscussionsPage {
  cmId: number;
  forumId: number | null;
  forumName: string | null;
  totalAnnounced: number | null;
  completionRequirements: string[];
  pagesFetched: number;
  hasMore: boolean;
  discussions: ForumDiscussionSummary[];
}

export interface ForumPostAuthor {
  id: number;
  fullname: string;
  isdeleted: boolean;
  profileUrl: string | null;
  profileImageUrl: string | null;
}

export interface ForumPostAttachment {
  filename: string;
  filesize: number;
  mimetype: string;
  url: string;
}

export interface ForumPost {
  id: number;
  discussionId: number;
  parentId: number | null;
  hasParent: boolean;
  subject: string;
  replySubject: string;
  messageHtml: string;
  messageText: string;
  messageFormat: number;
  author: ForumPostAuthor;
  timeCreated: number;
  timeCreatedIso: string;
  timeModified: number;
  timeModifiedIso: string;
  isDeleted: boolean;
  isPrivateReply: boolean;
  viewUrl: string | null;
  attachments: ForumPostAttachment[];
  capabilities: {
    view: boolean;
    edit: boolean;
    delete: boolean;
    reply: boolean;
    canReplyPrivately: boolean;
  };
}

export interface ForumDiscussionPostsResponse {
  discussionId: number;
  forumId: number;
  courseId: number;
  posts: ForumPost[];
  warnings: unknown[];
}

export interface UserForumPostsResponse {
  discussions: Array<{
    id: number;
    name: string;
    timecreated: number;
    authorfullname: string;
    posts: {
      userposts: unknown[];
      parentposts?: unknown[];
    };
  }>;
  warnings: unknown[];
}

// ============================================================================
// HTML & Text Utilities
// ============================================================================

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  laquo: "<<",
  raquo: ">>",
};

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10))
    )
    .replace(/&([a-zA-Z]+);/g, (full, name: string) =>
      NAMED_ENTITIES[name] !== undefined ? NAMED_ENTITIES[name] : full
    );
}

export function stripHtml(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function unixToIso(ts: number | null | undefined): string | null {
  if (!ts || !Number.isFinite(ts) || ts <= 0) {
    return null;
  }
  return new Date(ts * 1000).toISOString();
}

function parseActivityDataCounts(
  text?: string
): { completed: number | null; total: number | null } {
  if (!text) {
    return { completed: null, total: null };
  }
  // Matches Vietnamese "39 trong 42 hoạt động đã hoàn thành" or English "39 of 42 activities completed"
  const m = text.match(/(\d+)\s+(?:trong|of|\/)\s+(\d+)/i);
  if (!m) {
    return { completed: null, total: null };
  }
  return { completed: Number(m[1]), total: Number(m[2]) };
}

// ============================================================================
// Main API Client Class
// ============================================================================

export class Pttc1LmsClient {
  private readonly baseUrl: string;
  private readonly cookieHeader: string;
  private readonly userAgent: string;
  private readonly requestDelayMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxPages: number;
  private readonly maxRetryAfterMs: number;
  private readonly allowWrite: boolean;

  private sesskey: string | null = null;
  private lastRequestAt = 0;

  constructor(options: Pttc1LmsClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.requestDelayMs = options.requestDelayMs ?? 250;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    this.maxPages = options.maxPages ?? 20;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 60_000;
    this.allowWrite = options.allowWrite ?? false;

    const creds =
      options.moodleSession !== undefined
        ? { moodleSession: options.moodleSession, moodleId1: options.moodleId1 }
        : resolveEnvConfig(options.envFilePath);

    const cookieParts = [`MoodleSession=${creds.moodleSession}`];
    if (creds.moodleId1) {
      cookieParts.push(`MOODLEID1_=${creds.moodleId1}`);
    }
    this.cookieHeader = cookieParts.join("; ");
  }

  private assertWriteAllowed(operation: string): void {
    if (!this.allowWrite) {
      throw new Error(
        `Write operation "${operation}" is blocked in read-only mode. Construct Pttc1LmsClient with { allowWrite: true } to explicitly enable mutating requests.`
      );
    }
  }

  private async pace(): Promise<void> {
    if (this.requestDelayMs <= 0) {
      return;
    }
    const elapsed = Date.now() - this.lastRequestAt;
    if (elapsed < this.requestDelayMs) {
      await new Promise((r) => setTimeout(r, this.requestDelayMs - elapsed));
    }
    this.lastRequestAt = Date.now();
  }

  private async fetchWithGuards(
    url: string,
    init: RequestInit = {},
    includeLmsCookies = true,
    retryCount = 0
  ): Promise<Response> {
    await this.pace();

    const headers = new Headers(init.headers ?? {});
    if (!headers.has("User-Agent")) {
      headers.set("User-Agent", this.userAgent);
    }
    if (includeLmsCookies) {
      headers.set("Cookie", this.cookieHeader);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 429) {
      const retryAfterRaw = response.headers.get("retry-after");
      let waitMs = 5_000;
      if (retryAfterRaw) {
        const parsedSec = Number(retryAfterRaw);
        if (Number.isFinite(parsedSec) && parsedSec > 0) {
          waitMs = parsedSec * 1000;
        } else {
          const parsedDate = Date.parse(retryAfterRaw);
          if (!Number.isNaN(parsedDate)) {
            waitMs = Math.max(1_000, parsedDate - Date.now());
          }
        }
      }
      if (retryCount < 2 && waitMs <= this.maxRetryAfterMs) {
        console.error(
          `[rate-limit] 429 on ${url}; waiting ${Math.ceil(waitMs / 1000)}s per Retry-After...`
        );
        await new Promise((r) => setTimeout(r, waitMs));
        return this.fetchWithGuards(url, init, includeLmsCookies, retryCount + 1);
      }
      throw new Error(
        `HTTP 429 Too Many Requests from ${url} (Retry-After: ${retryAfterRaw ?? "unspecified"}).`
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `HTTP ${response.status} authentication/access error on ${url}. Refresh PTTC1_LMS_MOODLE_SESSION in .env.`
      );
    }

    return response;
  }

  /**
   * Fetches a fresh Moodle `sesskey` from an authenticated HTML page (`M.cfg.sesskey`).
   */
  public async refreshSesskey(): Promise<string> {
    const res = await this.fetchWithGuards(
      `${this.baseUrl}/my/courses.php`,
      { redirect: "manual" },
      true
    );
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? "";
      if (loc.includes("/login/")) {
        throw new Error(
          "Moodle session expired (redirected to login page). Update PTTC1_LMS_MOODLE_SESSION in .env."
        );
      }
    }
    if (!res.ok) {
      throw new Error(
        `Failed to fetch /my/courses.php for sesskey (HTTP ${res.status}).`
      );
    }
    const html = await res.text();
    if (html.includes('id="login"') || html.includes("/login/index.php") && !html.includes('"sesskey"')) {
      throw new Error(
        "Moodle returned a login page instead of an authenticated session. Update PTTC1_LMS_MOODLE_SESSION in .env."
      );
    }
    const match = html.match(/"sesskey"\s*:\s*"([^"]+)"/);
    if (!match) {
      throw new Error("Could not extract Moodle sesskey from /my/courses.php.");
    }
    this.sesskey = match[1];
    return this.sesskey;
  }

  private async ensureSesskey(): Promise<string> {
    if (!this.sesskey) {
      return this.refreshSesskey();
    }
    return this.sesskey;
  }

  /**
   * Invokes a Moodle AJAX webservice method on `/lib/ajax/service.php`.
   * Automatically refreshes `sesskey` once if Moodle returns `invalidsesskey`.
   */
  public async callMoodleAjax<T>(
    methodname: string,
    args: Record<string, unknown>,
    retriedSesskey = false
  ): Promise<T> {
    const sesskey = await this.ensureSesskey();
    const url = `${this.baseUrl}/lib/ajax/service.php?sesskey=${encodeURIComponent(
      sesskey
    )}&info=${encodeURIComponent(methodname)}`;

    const res = await this.fetchWithGuards(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/javascript, */*; q=0.01",
          "X-Requested-With": "XMLHttpRequest",
          Origin: this.baseUrl,
          Referer: `${this.baseUrl}/my/courses.php`,
        },
        body: JSON.stringify([{ index: 0, methodname, args }]),
      },
      true
    );

    if (!res.ok) {
      throw new Error(
        `Moodle AJAX HTTP ${res.status} for method "${methodname}".`
      );
    }

    const raw = (await res.json()) as
      | Array<MoodleAjaxEnvelope<T>>
      | MoodleAjaxEnvelope<T>;
    const item = Array.isArray(raw) ? raw[0] : raw;

    if (!item) {
      throw new Error(`Empty AJAX response for method "${methodname}".`);
    }

    if (item.error) {
      const code = item.exception?.errorcode ?? "unknown";
      const msg = item.exception?.message ?? "Unknown Moodle AJAX error";
      if (code === "invalidsesskey" && !retriedSesskey) {
        this.sesskey = null;
        await this.refreshSesskey();
        return this.callMoodleAjax<T>(methodname, args, true);
      }
      if (
        code === "servicerequireslogin" ||
        code === "requireloginerror" ||
        code === "invalidsesskey"
      ) {
        throw new Error(
          `Moodle session error (${code}) on "${methodname}": ${msg}. Refresh PTTC1_LMS_MOODLE_SESSION in .env.`
        );
      }
      throw new Error(`Moodle AJAX error (${code}) on "${methodname}": ${msg}`);
    }

    return item.data as T;
  }

  // ==========================================================================
  // (0) Enrolled Courses APIs
  // ==========================================================================

  /**
   * Lists enrolled courses via RemUI overview endpoint (`theme_remui_get_myoverviewcourses`).
   * Includes instructor metadata, overall progress %, and activity completion summary text.
   */
  public async getEnrolledCourses(
    options: GetEnrolledCoursesOptions = {}
  ): Promise<{ courses: EnrolledCourse[]; nextOffset: number }> {
    const data = await this.callMoodleAjax<{
      courses: RawEnrolledCourse[];
      nextoffset: number;
    }>("theme_remui_get_myoverviewcourses", {
      offset: options.offset ?? 0,
      limit: options.limit ?? 48,
      classification: options.classification ?? "inprogress",
      sort: options.sort ?? "fullname",
      customfieldname: "",
      customfieldvalue: "",
    });

    const courses: EnrolledCourse[] = (data.courses ?? []).map((c) => {
      let instructor: CourseInstructor | null = null;
      if (c.instructor) {
        try {
          instructor = JSON.parse(c.instructor) as CourseInstructor;
        } catch {
          instructor = null;
        }
      }
      const counts = parseActivityDataCounts(c.activitydata);
      return {
        id: Number(c.id),
        fullname: decodeHtmlEntities(c.fullname ?? "").trim(),
        shortname: decodeHtmlEntities(c.shortname ?? "").trim(),
        summary: stripHtml(c.summary ?? ""),
        startDate: Number(c.startdate ?? 0),
        startDateIso: unixToIso(c.startdate),
        endDate: Number(c.enddate ?? 0),
        endDateIso: unixToIso(c.enddate),
        visible: Boolean(c.visible),
        viewUrl: c.viewurl,
        courseImageUrl: c.courseimage,
        progressPercent: c.hasprogress ? Number(c.progress ?? 0) : null,
        hasProgress: Boolean(c.hasprogress),
        isFavourite: Boolean(c.isfavourite),
        hidden: Boolean(c.hidden),
        category: decodeHtmlEntities(c.coursecategory ?? "").trim(),
        instructor,
        activityProgressText: c.activitydata?.trim() || null,
        completedActivities: counts.completed,
        totalActivities: counts.total,
      };
    });

    return { courses, nextOffset: data.nextoffset ?? courses.length };
  }

  /**
   * Lists enrolled courses via core Moodle endpoint (`core_course_get_enrolled_courses_by_timeline_classification`).
   */
  public async getEnrolledCoursesByTimeline(
    options: GetEnrolledCoursesOptions = {}
  ): Promise<{ courses: EnrolledCourse[]; nextOffset: number }> {
    const data = await this.callMoodleAjax<{
      courses: RawEnrolledCourse[];
      nextoffset: number;
    }>("core_course_get_enrolled_courses_by_timeline_classification", {
      offset: options.offset ?? 0,
      limit: options.limit ?? 50,
      classification: options.classification ?? "all",
      sort: options.sort ?? "fullname",
    });

    const courses: EnrolledCourse[] = (data.courses ?? []).map((c) => ({
      id: Number(c.id),
      fullname: decodeHtmlEntities(c.fullname ?? "").trim(),
      shortname: decodeHtmlEntities(c.shortname ?? "").trim(),
      summary: stripHtml(c.summary ?? ""),
      startDate: Number(c.startdate ?? 0),
      startDateIso: unixToIso(c.startdate),
      endDate: Number(c.enddate ?? 0),
      endDateIso: unixToIso(c.enddate),
      visible: Boolean(c.visible),
      viewUrl: c.viewurl,
      courseImageUrl: c.courseimage,
      progressPercent: c.hasprogress ? Number(c.progress ?? 0) : null,
      hasProgress: Boolean(c.hasprogress),
      isFavourite: Boolean(c.isfavourite),
      hidden: Boolean(c.hidden),
      category: decodeHtmlEntities(c.coursecategory ?? "").trim(),
      instructor: null,
      activityProgressText: null,
      completedActivities: null,
      totalActivities: null,
    }));

    return { courses, nextOffset: data.nextoffset ?? courses.length };
  }

  // ==========================================================================
  // (1) Detailed Course Content & Completion State APIs
  // ==========================================================================

  /**
   * Fetches complete structured course content: sections, topics, course modules,
   * module types, activity URLs, and per-activity completion state via `core_courseformat_get_state`.
   */
  public async getCourseState(courseId: number): Promise<CourseState> {
    const rawJson = await this.callMoodleAjax<string>(
      "core_courseformat_get_state",
      { courseid: courseId }
    );
    const parsed = JSON.parse(rawJson) as {
      course: Record<string, unknown>;
      section: Array<Record<string, unknown>>;
      cm: Array<Record<string, unknown>>;
    };

    const returnedCourseId = Number(parsed.course.id);
    if (returnedCourseId !== courseId) {
      throw new Error(
        `Course ID mismatch: requested ${courseId}, server returned ${returnedCourseId}.`
      );
    }

    const course: CourseHeaderState = {
      id: returnedCourseId,
      numsections: Number(parsed.course.numsections ?? 0),
      sectionlist: ((parsed.course.sectionlist as string[]) ?? []).map(Number),
      editmode: Boolean(parsed.course.editmode),
      highlighted: String(parsed.course.highlighted ?? ""),
      maxsections: Number(parsed.course.maxsections ?? 0),
      baseurl: String(parsed.course.baseurl ?? ""),
      statekey: String(parsed.course.statekey ?? ""),
      maxbytes: Number(parsed.course.maxbytes ?? 0),
      maxbytestext: String(parsed.course.maxbytestext ?? ""),
    };

    const modules: CourseModule[] = (parsed.cm ?? []).map((cm) => ({
      id: Number(cm.id),
      anchor: String(cm.anchor ?? ""),
      name: decodeHtmlEntities(String(cm.name ?? "")).trim(),
      visible: Boolean(cm.visible),
      stealth: Boolean(cm.stealth),
      sectionId: Number(cm.sectionid),
      sectionNumber: Number(cm.sectionnumber ?? 0),
      userVisible: Boolean(cm.uservisible),
      hasRestrictions: Boolean(cm.hascmrestrictions),
      modNameLocalized: decodeHtmlEntities(String(cm.modname ?? "")).trim(),
      indent: Number(cm.indent ?? 0),
      groupMode: Number(cm.groupmode ?? 0),
      module: String(cm.module ?? ""),
      plugin: String(cm.plugin ?? ""),
      delegateSection: Boolean(cm.delegatesection),
      accessVisible: Boolean(cm.accessvisible),
      url: cm.url ? String(cm.url) : null,
      isTrackedUser: Boolean(cm.istrackeduser),
      completionState: Number(cm.completionstate ?? 0),
      isOverallComplete: Boolean(cm.isoverallcomplete),
      allowStealth: Boolean(cm.allowstealth),
    }));

    const cmMap = new Map<number, CourseModule>(
      modules.map((m) => [m.id, m])
    );

    const sections: CourseSection[] = (parsed.section ?? []).map((s) => {
      const cmList = ((s.cmlist as string[]) ?? []).map(Number);
      return {
        id: Number(s.id),
        section: Number(s.section ?? 0),
        number: Number(s.number ?? 0),
        title: decodeHtmlEntities(String(s.title ?? "")).trim(),
        hasSummary: Boolean(s.hassummary),
        rawTitle: s.rawtitle ? decodeHtmlEntities(String(s.rawtitle)).trim() : null,
        cmList,
        visible: Boolean(s.visible),
        sectionUrl: String(s.sectionurl ?? ""),
        current: Boolean(s.current),
        indexCollapsed: Boolean(s.indexcollapsed),
        contentCollapsed: Boolean(s.contentcollapsed),
        hasRestrictions: Boolean(s.hasrestrictions),
        bulkEditable: Boolean(s.bulkeditable),
        component: s.component ? String(s.component) : null,
        itemId: s.itemid !== null && s.itemid !== undefined ? Number(s.itemid) : null,
        modules: cmList
          .map((id) => cmMap.get(id))
          .filter((m): m is CourseModule => m !== undefined),
      };
    });

    const moduleCountsByType: Record<string, number> = {};
    let trackedModules = 0;
    let completedModules = 0;
    const incompleteModuleList: CourseCompletionSummary["incompleteModuleList"] =
      [];

    for (const m of modules) {
      moduleCountsByType[m.module] = (moduleCountsByType[m.module] ?? 0) + 1;
      if (m.isTrackedUser) {
        trackedModules += 1;
        if (m.isOverallComplete) {
          completedModules += 1;
        } else {
          incompleteModuleList.push({
            cmId: m.id,
            module: m.module,
            name: m.name,
            sectionNumber: m.sectionNumber,
            completionState: m.completionState,
          });
        }
      }
    }

    const completionSummary: CourseCompletionSummary = {
      courseId,
      totalSections: sections.length,
      totalModules: modules.length,
      trackedModules,
      completedModules,
      incompleteModules: trackedModules - completedModules,
      completionPercent:
        trackedModules > 0
          ? Math.floor((completedModules / trackedModules) * 100)
          : 0,
      moduleCountsByType,
      incompleteModuleList,
    };

    return { course, sections, modules, completionSummary };
  }

  /**
   * Fetches the rendered HTML card for a single course module (`core_course_get_module`).
   */
  public async getModuleHtml(cmId: number): Promise<string> {
    return this.callMoodleAjax<string>("core_course_get_module", { id: cmId });
  }

  /**
   * Resolves downloadable `pluginfile.php` resource URLs for a `mod_resource` or `mod_folder` activity.
   * Note: On Moodle, opening an uncompleted resource with "view" completion can mark it viewed.
   */
  public async getResourceFiles(
    cmId: number,
    moduleType: "resource" | "folder" = "resource"
  ): Promise<ResourceFilesResult> {
    const url = `${this.baseUrl}/mod/${moduleType}/view.php?id=${cmId}`;
    const res = await this.fetchWithGuards(url, { redirect: "manual" }, true);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      return {
        cmId,
        title: null,
        fileUrls: location ? [location] : [],
        completionRequirements: [],
      };
    }

    if (!res.ok) {
      throw new Error(
        `Failed to fetch ${moduleType} activity ${cmId} (HTTP ${res.status}).`
      );
    }

    const html = await res.text();
    const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const title = titleMatch ? stripHtml(titleMatch[1]) : null;
    const fileUrlPattern = new RegExp(
      `${this.baseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/pluginfile\\.php\\/\\d+\\/mod_${moduleType}\\/[^"'<\\s]+`,
      "g"
    );
    const fileUrls = [...new Set([...html.matchAll(fileUrlPattern)].map((m) => decodeHtmlEntities(m[0])))];

    const completionRequirements = extractCompletionRequirements(html);
    return { cmId, title, fileUrls, completionRequirements };
  }

  // ==========================================================================
  // (2) Video Lecture Playback APIs (mod_videotime + Vimeo)
  // ==========================================================================

  /**
   * Fetches `mod_videotime` instance metadata including `vimeo_url`, player flags,
   * and completion criteria (`mod_videotime_get_videotime`). Strictly read-only.
   */
  public async getVideoTimeActivity(cmId: number): Promise<VideoTimeInstance> {
    const data = await this.callMoodleAjax<Omit<VideoTimeInstance, "cmId">>(
      "mod_videotime_get_videotime",
      { cmid: cmId }
    );
    return {
      ...data,
      cmId,
      name: decodeHtmlEntities(data.name ?? "").trim(),
    };
  }

  /**
   * Fetches Vimeo oEmbed player metadata for a VideoTime Vimeo URL.
   * Sends `Referer: https://lms.pttc1.edu.vn/` as required for domain-restricted embeds.
   */
  public async getVimeoOEmbed(vimeoUrl: string): Promise<VimeoOEmbed> {
    const url = `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(
      vimeoUrl
    )}`;
    const res = await this.fetchWithGuards(
      url,
      {
        headers: {
          Referer: `${this.baseUrl}/`,
          Origin: this.baseUrl,
          Accept: "application/json",
        },
      },
      false
    );

    if (!res.ok) {
      throw new Error(
        `Vimeo oEmbed failed for ${vimeoUrl} (HTTP ${res.status}).`
      );
    }

    const raw = (await res.json()) as Omit<VimeoOEmbed, "iframeSrc">;
    const srcMatch = raw.html?.match(/src="([^"]+)"/);
    const iframeSrc = srcMatch ? decodeHtmlEntities(srcMatch[1]) : null;
    return { ...raw, iframeSrc };
  }

  /**
   * Fetches the Vimeo embed player HTML and extracts `window.playerConfig`,
   * returning DASH (`playlist.json`), HLS (`playlist.m3u8`), progressive streams, and video metadata.
   */
  public async getVimeoPlaybackConfig(
    iframeSrc: string
  ): Promise<VimeoPlaybackManifest> {
    const res = await this.fetchWithGuards(
      iframeSrc,
      {
        headers: {
          Referer: `${this.baseUrl}/`,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      },
      false
    );

    if (!res.ok) {
      throw new Error(
        `Vimeo player page failed for ${iframeSrc} (HTTP ${res.status}).`
      );
    }

    const html = await res.text();
    const match = html.match(
      /window\.playerConfig\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/
    );
    if (!match) {
      throw new Error(
        `Could not locate window.playerConfig in Vimeo player response for ${iframeSrc}.`
      );
    }

    const cfg = JSON.parse(match[1]) as {
      video?: {
        id?: number;
        title?: string;
        duration?: number;
        width?: number;
        height?: number;
        fps?: number;
        owner?: { name?: string };
      };
      request?: {
        files?: {
          dash?: {
            default_cdn?: string;
            separate_av?: boolean;
            cdns?: Record<string, { url?: string; avc_url?: string }>;
            streams?: VimeoStreamQuality[];
          };
          hls?: {
            default_cdn?: string;
            separate_av?: boolean;
            cdns?: Record<string, { url?: string; avc_url?: string }>;
            streams?: VimeoStreamQuality[];
          };
          progressive?: VimeoProgressiveStream[];
        };
      };
    };

    const parseAdaptive = (
      fmt?: {
        default_cdn?: string;
        separate_av?: boolean;
        cdns?: Record<string, { url?: string; avc_url?: string }>;
        streams?: VimeoStreamQuality[];
      }
    ): VimeoAdaptiveFormat | null => {
      if (!fmt) {
        return null;
      }
      const cdnKey =
        fmt.default_cdn ?? (fmt.cdns ? Object.keys(fmt.cdns)[0] : undefined);
      const cdn = cdnKey && fmt.cdns ? fmt.cdns[cdnKey] : undefined;
      return {
        defaultCdn: cdnKey ?? null,
        manifestUrl: cdn?.url ?? null,
        avcManifestUrl: cdn?.avc_url ?? null,
        separateAv: Boolean(fmt.separate_av),
        streams: fmt.streams ?? [],
      };
    };

    return {
      playerUrl: iframeSrc,
      videoId: cfg.video?.id ?? null,
      title: cfg.video?.title ?? null,
      durationSeconds: cfg.video?.duration ?? null,
      width: cfg.video?.width ?? null,
      height: cfg.video?.height ?? null,
      fps: cfg.video?.fps ?? null,
      ownerName: cfg.video?.owner?.name ?? null,
      dash: parseAdaptive(cfg.request?.files?.dash),
      hls: parseAdaptive(cfg.request?.files?.hls),
      progressive: cfg.request?.files?.progressive ?? [],
    };
  }

  /**
   * Fetches the full Vimeo adaptive DASH `playlist.json` manifest (tracks, codecs, bitrates, segments).
   */
  public async getDashPlaylist(dashManifestUrl: string): Promise<DashPlaylist> {
    const res = await this.fetchWithGuards(
      dashManifestUrl,
      {
        headers: {
          Referer: "https://player.vimeo.com/",
          Origin: "https://player.vimeo.com",
          Accept: "application/json",
        },
      },
      false
    );
    if (!res.ok) {
      throw new Error(
        `Failed to fetch Vimeo DASH playlist (HTTP ${res.status}).`
      );
    }
    return (await res.json()) as DashPlaylist;
  }

  /**
   * End-to-end read-only resolution of a VideoTime lecture:
   * Moodle metadata -> Vimeo oEmbed -> Vimeo player config & adaptive manifests.
   */
  public async getVideoLecturePlayback(
    cmId: number
  ): Promise<VideoLecturePlayback> {
    const videotime = await this.getVideoTimeActivity(cmId);
    if (!videotime.vimeo_url) {
      return { cmId, videotime, oembed: null, playback: null };
    }
    const oembed = await this.getVimeoOEmbed(videotime.vimeo_url);
    const playback = oembed.iframeSrc
      ? await this.getVimeoPlaybackConfig(oembed.iframeSrc)
      : null;
    return { cmId, videotime, oembed, playback };
  }

  // ==========================================================================
  // (3) Video Watch Progress & Activity Completion Tracking APIs
  // ==========================================================================

  /**
   * Read-only: Fetches VideoTime Pro next-activity button metadata for an existing session ID.
   */
  public async getVideoTimeProNextActivity(
    sessionId: number
  ): Promise<{ data: string }> {
    return this.callMoodleAjax<{ data: string }>(
      "videotimeplugin_pro_get_next_activity_button_data",
      { session_id: sessionId }
    );
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Records that the user started playing/viewing a VideoTime activity (`mod_videotime_view_videotime`).
   * Triggers view-based activity completion on Moodle.
   */
  public async markVideoTimeViewed(cmId: number): Promise<null> {
    this.assertWriteAllowed("mod_videotime_view_videotime");
    return this.callMoodleAjax<null>("mod_videotime_view_videotime", {
      cmid: cmId,
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Opens a new VideoTime Pro tracking session (`videotimeplugin_pro_get_new_session`).
   */
  public async createVideoTimeProSession(
    cmId: number
  ): Promise<VideoTimeProSession> {
    this.assertWriteAllowed("videotimeplugin_pro_get_new_session");
    return this.callMoodleAjax<VideoTimeProSession>(
      "videotimeplugin_pro_get_new_session",
      { cmid: cmId }
    );
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Reports cumulative watch time in seconds (`videotimeplugin_pro_record_watch_time`).
   */
  public async recordVideoTimeProWatchTime(
    sessionId: number,
    seconds: number
  ): Promise<unknown> {
    this.assertWriteAllowed("videotimeplugin_pro_record_watch_time");
    return this.callMoodleAjax<unknown>("videotimeplugin_pro_record_watch_time", {
      session_id: sessionId,
      time: seconds,
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Reports watch progress ratio between 0 and 1 (`videotimeplugin_pro_set_percent`).
   */
  public async setVideoTimeProPercent(
    sessionId: number,
    percent: number
  ): Promise<unknown> {
    this.assertWriteAllowed("videotimeplugin_pro_set_percent");
    return this.callMoodleAjax<unknown>("videotimeplugin_pro_set_percent", {
      session_id: sessionId,
      percent,
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Saves the video resume position in seconds (`videotimeplugin_pro_set_session_current_time`).
   */
  public async setVideoTimeProCurrentTime(
    sessionId: number,
    currentTime: number
  ): Promise<unknown> {
    this.assertWriteAllowed("videotimeplugin_pro_set_session_current_time");
    return this.callMoodleAjax<unknown>(
      "videotimeplugin_pro_set_session_current_time",
      {
        session_id: sessionId,
        current_time: currentTime,
      }
    );
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Updates VideoTime Pro session state (e.g., `1` for finished) (`videotimeplugin_pro_set_session_state`).
   */
  public async setVideoTimeProSessionState(
    sessionId: number,
    state: number
  ): Promise<unknown> {
    this.assertWriteAllowed("videotimeplugin_pro_set_session_state");
    return this.callMoodleAjax<unknown>("videotimeplugin_pro_set_session_state", {
      session_id: sessionId,
      state,
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Toggles manual activity completion status (`core_completion_update_activity_completion_status_manually`).
   */
  public async updateManualActivityCompletion(
    cmId: number,
    completed: boolean
  ): Promise<{ status: boolean; warnings?: unknown[] }> {
    this.assertWriteAllowed(
      "core_completion_update_activity_completion_status_manually"
    );
    return this.callMoodleAjax<{ status: boolean; warnings?: unknown[] }>(
      "core_completion_update_activity_completion_status_manually",
      { cmid: cmId, completed }
    );
  }

  // ==========================================================================
  // (4) Forums, Discussions, Posts & Comments APIs
  // ==========================================================================

  /**
   * Lists all forum activities inside a course (extracted from `core_courseformat_get_state`).
   */
  public async getCourseForums(courseId: number): Promise<CourseModule[]> {
    const state = await this.getCourseState(courseId);
    return state.modules.filter((m) => m.module === "forum");
  }

  /**
   * Fetches discussions in a forum (`GET /mod/forum/view.php?id={cmId}&p={page}`).
   * Automatically paginates across pages (up to `maxPages`) when `fetchAllPages` is true.
   */
  public async getForumDiscussions(
    cmId: number,
    options: { page?: number; fetchAllPages?: boolean; maxPages?: number } = {}
  ): Promise<ForumDiscussionsPage> {
    const startPage = options.page ?? 0;
    const fetchAll = options.fetchAllPages ?? true;
    const maxPages = options.maxPages ?? this.maxPages;

    const seen = new Set<number>();
    const discussions: ForumDiscussionSummary[] = [];
    let forumId: number | null = null;
    let forumName: string | null = null;
    let totalAnnounced: number | null = null;
    let completionRequirements: string[] = [];
    let pagesFetched = 0;
    let hasMore = false;

    for (let p = startPage; p < startPage + maxPages; p++) {
      const url =
        p === 0
          ? `${this.baseUrl}/mod/forum/view.php?id=${cmId}`
          : `${this.baseUrl}/mod/forum/view.php?id=${cmId}&p=${p}`;
      const res = await this.fetchWithGuards(url, {}, true);
      if (!res.ok) {
        throw new Error(
          `Failed to fetch forum ${cmId} page ${p} (HTTP ${res.status}).`
        );
      }
      const html = await res.text();
      pagesFetched += 1;

      if (pagesFetched === 1) {
        const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
        forumName = h1 ? stripHtml(h1[1]) : null;
        const fidMatch =
          html.match(/data-forumid="(\d+)"/) ??
          html.match(/subscribe\.php\?id=(\d+)/);
        forumId = fidMatch ? Number(fidMatch[1]) : null;

        // Caption example: "Danh sách các cuộc thảo luận. Đang hiển thị 65 của 65 cuộc thảo luận"
        const capMatch = html.match(/<caption[^>]*>([\s\S]*?)<\/caption>/i);
        if (capMatch) {
          const capText = stripHtml(capMatch[1]);
          const totalMatch = capText.match(/(?:của|of)\s+(\d+)/i);
          if (totalMatch) {
            totalAnnounced = Number(totalMatch[1]);
          }
        }
        completionRequirements = extractCompletionRequirements(html);
      }

      const pageItems = parseForumDiscussionRows(html, forumId);
      let newCount = 0;
      for (const item of pageItems) {
        if (!seen.has(item.discussionId)) {
          seen.add(item.discussionId);
          discussions.push(item);
          newCount += 1;
        }
      }

      // Check whether the HTML contains a link to the next page (`&p=${p + 1}`).
      const hasNextPageLink =
        new RegExp(`[?&]p=${p + 1}(?:["'&]|$)`).test(html);

      if (!fetchAll) {
        hasMore = hasNextPageLink;
        break;
      }
      if (newCount === 0 || !hasNextPageLink) {
        hasMore = false;
        break;
      }
      if (p === startPage + maxPages - 1) {
        hasMore = hasNextPageLink;
      }
    }

    return {
      cmId,
      forumId,
      forumName,
      totalAnnounced,
      completionRequirements,
      pagesFetched,
      hasMore,
      discussions,
    };
  }

  /**
   * Fetches all posts and threaded replies in a forum discussion via `mod_forum_get_discussion_posts`.
   */
  public async getDiscussionPosts(
    discussionId: number,
    sortBy: "created" | "modified" | "id" = "created",
    sortDirection: "ASC" | "DESC" = "ASC"
  ): Promise<ForumDiscussionPostsResponse> {
    const data = await this.callMoodleAjax<{
      posts: Array<Record<string, unknown>>;
      forumid: number;
      courseid: number;
      warnings: unknown[];
    }>("mod_forum_get_discussion_posts", {
      discussionid: discussionId,
      sortby: sortBy,
      sortdirection: sortDirection,
    });

    const posts: ForumPost[] = (data.posts ?? []).map((p) => {
      const authorRaw = (p.author ?? {}) as Record<string, unknown>;
      const authorUrls = (authorRaw.urls ?? {}) as Record<string, unknown>;
      const postUrls = (p.urls ?? {}) as Record<string, unknown>;
      const caps = (p.capabilities ?? {}) as Record<string, unknown>;
      const attachmentsRaw = (p.attachments ?? []) as Array<
        Record<string, unknown>
      >;
      const messageHtml = String(p.message ?? "");
      const timeCreated = Number(p.timecreated ?? 0);
      const timeModified = Number(p.timemodified ?? 0);

      return {
        id: Number(p.id),
        discussionId: Number(p.discussionid ?? discussionId),
        parentId:
          p.parentid !== null && p.parentid !== undefined
            ? Number(p.parentid)
            : null,
        hasParent: Boolean(p.hasparent),
        subject: decodeHtmlEntities(String(p.subject ?? "")).trim(),
        replySubject: decodeHtmlEntities(String(p.replysubject ?? "")).trim(),
        messageHtml,
        messageText: stripHtml(messageHtml),
        messageFormat: Number(p.messageformat ?? 1),
        author: {
          id: Number(authorRaw.id ?? 0),
          fullname: decodeHtmlEntities(String(authorRaw.fullname ?? "")).trim(),
          isdeleted: Boolean(authorRaw.isdeleted),
          profileUrl: authorUrls.profile ? String(authorUrls.profile) : null,
          profileImageUrl: authorUrls.profileimage
            ? String(authorUrls.profileimage)
            : null,
        },
        timeCreated,
        timeCreatedIso: unixToIso(timeCreated) ?? "",
        timeModified,
        timeModifiedIso: unixToIso(timeModified) ?? "",
        isDeleted: Boolean(p.isdeleted),
        isPrivateReply: Boolean(p.isprivatereply),
        viewUrl: postUrls.view ? String(postUrls.view) : null,
        attachments: attachmentsRaw.map((a) => ({
          filename: String(a.filename ?? ""),
          filesize: Number(a.filesize ?? 0),
          mimetype: String(a.mimetype ?? ""),
          url: String(a.url ?? ""),
        })),
        capabilities: {
          view: Boolean(caps.view),
          edit: Boolean(caps.edit),
          delete: Boolean(caps.delete),
          reply: Boolean(caps.reply),
          canReplyPrivately: Boolean(caps.canreplyprivately),
        },
      };
    });

    if (posts.length > 0 && posts[0].discussionId !== discussionId) {
      throw new Error(
        `Discussion ID mismatch: requested ${discussionId}, server returned ${posts[0].discussionId}.`
      );
    }

    return {
      discussionId,
      forumId: Number(data.forumid ?? 0),
      courseId: Number(data.courseid ?? 0),
      posts,
      warnings: data.warnings ?? [],
    };
  }

  /**
   * Fetches all posts made by a specific user inside a forum (`mod_forum_get_discussion_posts_by_userid`).
   */
  public async getDiscussionPostsByUser(
    userId: number,
    cmId: number,
    sortBy: "modified" | "created" = "modified",
    sortDirection: "ASC" | "DESC" = "DESC"
  ): Promise<UserForumPostsResponse> {
    return this.callMoodleAjax<UserForumPostsResponse>(
      "mod_forum_get_discussion_posts_by_userid",
      {
        userid: userId,
        cmid: cmId,
        sortby: sortBy,
        sortdirection: sortDirection,
      }
    );
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Posts a reply to an existing forum post (`mod_forum_add_discussion_post`).
   */
  public async addDiscussionPost(
    postId: number,
    subject: string,
    message: string,
    options: {
      messageFormat?: number;
      isPrivateReply?: boolean;
      toPreferredFormat?: boolean;
    } = {}
  ): Promise<{ postid: number; warnings: unknown[] }> {
    this.assertWriteAllowed("mod_forum_add_discussion_post");
    return this.callMoodleAjax<{ postid: number; warnings: unknown[] }>(
      "mod_forum_add_discussion_post",
      {
        postid: postId,
        subject,
        message,
        messageformat: options.messageFormat ?? 1,
        options: [
          { name: "private", value: options.isPrivateReply ?? false },
          {
            name: "topreferredformat",
            value: options.toPreferredFormat ?? true,
          },
        ],
      }
    );
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Subscribes or unsubscribes from a forum discussion (`mod_forum_set_subscription_state`).
   */
  public async setDiscussionSubscription(
    forumId: number,
    discussionId: number,
    subscribed: boolean
  ): Promise<unknown> {
    this.assertWriteAllowed("mod_forum_set_subscription_state");
    return this.callMoodleAjax<unknown>("mod_forum_set_subscription_state", {
      forumid: forumId,
      discussionid: discussionId,
      targetstate: subscribed,
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Stars or unstars a forum discussion (`mod_forum_toggle_favourite_state`).
   */
  public async setDiscussionFavourite(
    discussionId: number,
    favourited: boolean
  ): Promise<unknown> {
    this.assertWriteAllowed("mod_forum_toggle_favourite_state");
    return this.callMoodleAjax<unknown>("mod_forum_toggle_favourite_state", {
      discussionid: discussionId,
      targetstate: favourited,
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Adds a comment inside a VideoTime Chat tab (`videotimetab_chat_add_comments`).
   */
  public async addVideoTimeChatComment(
    instanceId: number,
    content: string
  ): Promise<unknown> {
    this.assertWriteAllowed("videotimetab_chat_add_comments");
    return this.callMoodleAjax<unknown>("videotimetab_chat_add_comments", {
      comments: [
        {
          content,
          contextlevel: "module",
          instanceid: instanceId,
          itemid: 0,
          component: "videotimetab_chat",
          area: "chat",
        },
      ],
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Deletes VideoTime Chat comments (`videotimetab_chat_delete_comments`).
   */
  public async deleteVideoTimeChatComments(
    commentIds: number[]
  ): Promise<unknown> {
    this.assertWriteAllowed("videotimetab_chat_delete_comments");
    return this.callMoodleAjax<unknown>("videotimetab_chat_delete_comments", {
      comments: commentIds,
    });
  }

  /**
   * WRITE (guarded by `allowWrite: true`):
   * Deletes Moodle core comments (`core_comment_delete_comments`).
   */
  public async deleteComments(commentIds: number[]): Promise<unknown> {
    this.assertWriteAllowed("core_comment_delete_comments");
    return this.callMoodleAjax<unknown>("core_comment_delete_comments", {
      comments: commentIds,
    });
  }
}

// ============================================================================
// HTML Parsers (Derived Directly from Raw Moodle HTML Responses)
// ============================================================================

function extractCompletionRequirements(html: string): string[] {
  const start = html.indexOf('data-region="completion-info"');
  const scope =
    start >= 0 ? html.slice(start, Math.min(html.length, start + 4000)) : html;
  const items = [
    ...scope.matchAll(
      /<div[^>]*class="[^"]*badge[^"]*"[^>]*role="listitem"[^>]*>([\s\S]*?)<\/div>/gi
    ),
  ];
  return [
    ...new Set(
      items
        .map((m) => stripHtml(m[1]).replace(/\s+/g, " ").trim())
        .filter(Boolean)
    ),
  ];
}

export function parseForumDiscussionRows(
  html: string,
  fallbackForumId: number | null = null
): ForumDiscussionSummary[] {
  const rows: ForumDiscussionSummary[] = [];
  const trRegex =
    /<tr\s+class="([^"]*\bdiscussion\b[^"]*)"[^>]*data-discussionid="(\d+)"[^>]*>([\s\S]*?)<\/tr>/gi;

  for (const match of html.matchAll(trRegex)) {
    const trClass = match[1];
    const discussionId = Number(match[2]);
    const inner = match[3];

    const fidMatch = inner.match(/data-forumid="(\d+)"/);
    const forumId = fidMatch ? Number(fidMatch[1]) : fallbackForumId;

    const topicMatch = inner.match(
      /<th\s+scope="row"\s+class="[^"]*topic[^"]*"[^>]*>([\s\S]*?)<\/th>/i
    );
    const topicHtml = topicMatch ? topicMatch[1] : "";
    const linkMatch = topicHtml.match(
      /<a[^>]*href="([^"]*mod\/forum\/discuss\.php\?d=\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/i
    );
    const titleAttrMatch = topicHtml.match(/<a[^>]*title="([^"]*)"/i);
    const url = linkMatch
      ? decodeHtmlEntities(linkMatch[1])
      : `${DEFAULT_BASE_URL}/mod/forum/discuss.php?d=${discussionId}`;
    const subject = titleAttrMatch
      ? decodeHtmlEntities(titleAttrMatch[1]).trim()
      : linkMatch
        ? stripHtml(linkMatch[2])
        : "";

    const lockedBadge = topicHtml.match(
      /data-region="locked-label"([^>]*)>/i
    );
    const isLocked = lockedBadge ? !/\bhidden\b/i.test(lockedBadge[1]) : false;

    const favMatch = inner.match(
      /data-type="favorite-toggle"[^>]*data-targetstate="(\d)"/i
    );
    // targetstate="0" means currently favourited (clicking toggles to 0)
    const isFavourited = favMatch ? favMatch[1] === "0" : false;

    const subInputMatch = inner.match(
      /<input[^>]*id="subscription-toggle-\d+"([^>]*)>/i
    );
    const isSubscribed =
      /\bsubscribed\b/i.test(trClass) ||
      (subInputMatch ? /\bchecked\b/i.test(subInputMatch[1]) : false);

    // Extract author-info blocks: [0] = creator, [1] = last post author
    const authorBlocks = [
      ...inner.matchAll(
        /<div\s+class="author-info[^"]*">([\s\S]*?)<\/div>\s*<\/div>\s*<\/td>/gi
      ),
    ];

    const extractNameFromAuthorBlock = (block?: string): string => {
      if (!block) return "";
      const nameDiv = block.match(/<div[^>]*text-truncate[^>]*>([\s\S]*?)<\/div>/i);
      return nameDiv ? stripHtml(nameDiv[1]) : "";
    };

    const authorName = extractNameFromAuthorBlock(authorBlocks[0]?.[1]);
    const lastPostAuthorName =
      extractNameFromAuthorBlock(authorBlocks[1]?.[1]) || authorName;

    const createdTsMatch = inner.match(
      /id="time-created-\d+"[^>]*data-timestamp="(\d+)"/i
    );
    const createdTimestamp = createdTsMatch ? Number(createdTsMatch[1]) : null;

    const modifiedTsMatch = inner.match(
      /id="time-modified-\d+"[^>]*data-timestamp="(\d+)"/i
    );
    const lastPostTimestamp = modifiedTsMatch
      ? Number(modifiedTsMatch[1])
      : createdTimestamp;

    const lastPostIdMatch = inner.match(/discuss\.php\?d=\d+(?:&amp;|&)parent=(\d+)/i);
    const lastPostId = lastPostIdMatch ? Number(lastPostIdMatch[1]) : null;

    // Reply count is the centered <td><span>N</span></td> cell
    const replyMatch = inner.match(
      /<td\s+class="p-0 text-center align-middle fit-content px-2"[^>]*>\s*<span>(\d+)<\/span>\s*<\/td>/i
    );
    const replyCount = replyMatch ? Number(replyMatch[1]) : 0;

    rows.push({
      discussionId,
      forumId,
      subject,
      url,
      authorName,
      createdTimestamp,
      createdIso: unixToIso(createdTimestamp),
      lastPostAuthorName,
      lastPostTimestamp,
      lastPostIso: unixToIso(lastPostTimestamp),
      lastPostId,
      replyCount,
      isLocked,
      isFavourited,
      isSubscribed,
    });
  }

  return rows;
}

// ============================================================================
// Standalone Async Endpoint Functions
// ============================================================================

export async function getEnrolledCourses(
  client: Pttc1LmsClient,
  options?: GetEnrolledCoursesOptions
): Promise<{ courses: EnrolledCourse[]; nextOffset: number }> {
  return client.getEnrolledCourses(options);
}

export async function getCourseState(
  client: Pttc1LmsClient,
  courseId: number
): Promise<CourseState> {
  return client.getCourseState(courseId);
}

export async function getResourceFiles(
  client: Pttc1LmsClient,
  cmId: number,
  moduleType: "resource" | "folder" = "resource"
): Promise<ResourceFilesResult> {
  return client.getResourceFiles(cmId, moduleType);
}

export async function getVideoTimeActivity(
  client: Pttc1LmsClient,
  cmId: number
): Promise<VideoTimeInstance> {
  return client.getVideoTimeActivity(cmId);
}

export async function getVideoLecturePlayback(
  client: Pttc1LmsClient,
  cmId: number
): Promise<VideoLecturePlayback> {
  return client.getVideoLecturePlayback(cmId);
}

export async function getCourseForums(
  client: Pttc1LmsClient,
  courseId: number
): Promise<CourseModule[]> {
  return client.getCourseForums(courseId);
}

export async function getForumDiscussions(
  client: Pttc1LmsClient,
  cmId: number,
  options?: { page?: number; fetchAllPages?: boolean; maxPages?: number }
): Promise<ForumDiscussionsPage> {
  return client.getForumDiscussions(cmId, options);
}

export async function getDiscussionPosts(
  client: Pttc1LmsClient,
  discussionId: number,
  sortBy?: "created" | "modified" | "id",
  sortDirection?: "ASC" | "DESC"
): Promise<ForumDiscussionPostsResponse> {
  return client.getDiscussionPosts(discussionId, sortBy, sortDirection);
}

// ============================================================================
// CLI Entrypoint (Read-Only Live Demonstration)
// ============================================================================

interface CliArgs {
  courseId?: number;
  forumCmId?: number;
  videoCmId?: number;
  allManifests: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { allManifests: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--course" && argv[i + 1]) {
      args.courseId = Number(argv[++i]);
    } else if (a === "--forum" && argv[i + 1]) {
      args.forumCmId = Number(argv[++i]);
    } else if (a === "--video" && argv[i + 1]) {
      args.videoCmId = Number(argv[++i]);
    } else if (a === "--all-manifests") {
      args.allManifests = true;
    }
  }
  return args;
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const client = new Pttc1LmsClient({ allowWrite: false });

  console.error("[1/5] Fetching enrolled in-progress courses...");
  const { courses: enrolledCourses } = await getEnrolledCourses(client, {
    classification: "inprogress",
  });
  console.error(`      Found ${enrolledCourses.length} in-progress course(s).`);

  if (enrolledCourses.length === 0 && !cli.courseId) {
    throw new Error("No in-progress enrolled courses found and no --course provided.");
  }

  const targetCourseId = cli.courseId ?? enrolledCourses[0].id;
  console.error(`[2/5] Fetching full course structure & completion for course ${targetCourseId}...`);
  const courseState = await getCourseState(client, targetCourseId);
  console.error(
    `      Loaded ${courseState.sections.length} section(s), ${courseState.modules.length} module(s) (${courseState.completionSummary.completedModules}/${courseState.completionSummary.trackedModules} completed).`
  );

  // (2) Video lectures metadata (all videotime modules) + full Vimeo playback manifest for target video
  const videoModules = courseState.modules.filter((m) => m.module === "videotime");
  console.error(
    `[3/5] Fetching VideoTime metadata for ${videoModules.length} video lecture(s)...`
  );
  const videoLectures: VideoTimeInstance[] = [];
  for (const vm of videoModules) {
    videoLectures.push(await getVideoTimeActivity(client, vm.id));
  }

  const targetVideoCmId =
    cli.videoCmId ?? (videoModules.length > 0 ? videoModules[0].id : undefined);
  const videoPlaybackList: VideoLecturePlayback[] = [];
  if (cli.allManifests) {
    for (const vm of videoModules) {
      videoPlaybackList.push(await getVideoLecturePlayback(client, vm.id));
    }
  } else if (targetVideoCmId !== undefined) {
    console.error(
      `      Resolving Vimeo oEmbed & adaptive manifests for video cmId=${targetVideoCmId}...`
    );
    videoPlaybackList.push(await getVideoLecturePlayback(client, targetVideoCmId));
  }

  // (4) Forums, discussions & sample threaded discussion posts
  const forumModules = courseState.modules.filter((m) => m.module === "forum");
  console.error(
    `[4/5] Found ${forumModules.length} forum(s) in course ${targetCourseId}. Fetching discussions...`
  );
  let sampleForumDiscussions: ForumDiscussionsPage | null = null;
  if (cli.forumCmId !== undefined) {
    sampleForumDiscussions = await getForumDiscussions(client, cli.forumCmId);
  } else {
    // Pick the first forum that has discussions (often index 1 since index 0 is Announcements)
    for (const fm of forumModules) {
      const page = await getForumDiscussions(client, fm.id);
      sampleForumDiscussions = page;
      if (page.discussions.length > 0) {
        break;
      }
    }
  }

  let sampleDiscussionPosts: ForumDiscussionPostsResponse | null = null;
  if (sampleForumDiscussions && sampleForumDiscussions.discussions.length > 0) {
    const withReplies =
      sampleForumDiscussions.discussions.find((d) => d.replyCount > 0) ??
      sampleForumDiscussions.discussions[0];
    console.error(
      `[5/5] Fetching threaded posts for discussion ${withReplies.discussionId} (${withReplies.replyCount} replies)...`
    );
    sampleDiscussionPosts = await getDiscussionPosts(
      client,
      withReplies.discussionId
    );
  } else {
    console.error("[5/5] No discussions found to inspect posts.");
  }

  // Optional: resolve one already-completed resource (read-only safe) so resource URLs are demonstrated too
  const completedResource = courseState.modules.find(
    (m) => m.module === "resource" && m.isOverallComplete
  );
  const sampleResource = completedResource
    ? await getResourceFiles(client, completedResource.id, "resource")
    : null;

  const output = {
    enrolledCourses,
    course: courseState.course,
    completionSummary: courseState.completionSummary,
    sections: courseState.sections,
    videoLectures,
    videoPlayback: videoPlaybackList,
    sampleResource,
    forums: forumModules,
    sampleForumDiscussions,
    sampleDiscussionPosts,
  };

  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${message}`);
    process.exit(1);
  });
}
