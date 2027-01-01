import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ============================================================================
// Constants & Configuration Types
// ============================================================================

export const DEFAULT_BASE_URL = "https://lms.pttc1.edu.vn";
export const DEFAULT_USER_AGENT = "api-client/1.0";
export const DEFAULT_REQUEST_DELAY_MS = 250;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_PAGES = 50;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_COURSES_PAGE_SIZE = 24;
export const DEFAULT_NOTIFICATIONS_PAGE_SIZE = 20;
export const DEFAULT_ACTION_EVENTS_PAGE_SIZE = 20;

export interface Pttc1LmsClientConfig {
  /** Base URL of the Moodle instance. Defaults to https://lms.pttc1.edu.vn */
  baseUrl?: string;
  /** MoodleSession cookie value. Defaults to LMS_PTTC1_MOODLE_SESSION from .env / environment. */
  moodleSession?: string;
  /** Optional MOODLEID1_ cookie value. Defaults to LMS_PTTC1_MOODLE_ID from .env / environment. */
  moodleId?: string;
  /** User-Agent header sent with requests. Defaults to "api-client/1.0". */
  userAgent?: string;
  /** Minimum delay in milliseconds between consecutive HTTP requests. Defaults to 250. */
  requestDelayMs?: number;
  /** Per-request timeout in milliseconds. Defaults to 30000. */
  timeoutMs?: number;
  /** Maximum pages fetched by auto-paginating helpers. Defaults to 50. */
  maxPages?: number;
  /** Maximum retries on HTTP 429 rate-limit responses. Defaults to 3. */
  maxRetries?: number;
  /** Path to the .env file used for loading and persisting refreshed session cookies. */
  envFilePath?: string;
}

// ============================================================================
// Raw Moodle AJAX Protocol Types
// ============================================================================

export interface MoodleAjaxRequest<TArgs extends Record<string, unknown>> {
  index: number;
  methodname: string;
  args: TArgs;
}

export interface MoodleAjaxException {
  message: string;
  errorcode: string;
  link?: string;
  moreinfourl?: string;
  debuginfo?: string;
}

export interface MoodleAjaxSuccessResponse<TData> {
  error: false;
  data: TData;
}

export interface MoodleAjaxErrorResponse {
  error: true;
  exception: MoodleAjaxException;
}

export type MoodleAjaxResponseItem<TData> =
  | MoodleAjaxSuccessResponse<TData>
  | MoodleAjaxErrorResponse;

// --- Courses (Raw) ---

export type CourseClassification =
  | "all"
  | "allincludinghidden"
  | "inprogress"
  | "past"
  | "future"
  | "favourites"
  | "hidden";

export type CourseSort = "fullname" | "ul.timeaccess desc" | "shortname";

export interface RawCourse {
  id: number;
  fullname: string;
  shortname: string;
  idnumber: string;
  summary: string;
  summaryformat: number;
  startdate: number;
  enddate: number;
  visible: boolean;
  showactivitydates?: boolean;
  showcompletionconditions?: boolean;
  pdfexportfont?: string;
  fullnamedisplay: string;
  viewurl: string;
  courseimage: string;
  progress: number | null;
  hasprogress: boolean;
  isfavourite: boolean;
  hidden: boolean;
  showshortname: boolean;
  coursecategory: string;
  // RemUI theme extensions
  instructor?: string;
  hasrating?: boolean;
  instructorcount?: number | string;
  activitydata?: string;
}

export interface RawCoursesPageData {
  courses: RawCourse[];
  nextoffset: number;
}

// --- Calendar & Deadlines (Raw) ---

export interface RawCalendarEventIcon {
  key: string;
  component: string;
  alttext: string;
  iconurl: string;
  iconclass: string;
}

export interface RawCalendarEventAction {
  name: string;
  url: string;
  itemcount: number;
  actionable: boolean;
  showitemcount: boolean;
}

export interface RawCalendarEvent {
  id: number;
  name: string;
  description: string;
  descriptionformat: number;
  location: string;
  categoryid: number | null;
  groupid: number | null;
  userid: number | null;
  repeatid: number | null;
  eventcount: number | null;
  component: string | null;
  modulename: string | null;
  activityname: string | null;
  activitystr?: string;
  instance: number | null;
  eventtype: string;
  timestart: number;
  timeduration: number;
  timesort: number;
  timeusermidnight: number;
  visible: number;
  timemodified: number;
  overdue?: boolean;
  icon?: RawCalendarEventIcon;
  course?: Partial<RawCourse>;
  subscription?: { displayeventsource: boolean };
  canedit?: boolean;
  candelete?: boolean;
  deleteurl?: string;
  editurl?: string;
  viewurl?: string;
  formattedtime?: string;
  formattedlocation?: string;
  isactionevent?: boolean;
  iscourseevent?: boolean;
  iscategoryevent?: boolean;
  groupname?: string | null;
  normalisedeventtype?: string;
  normalisedeventtypetext?: string;
  action?: RawCalendarEventAction;
  purpose?: string;
  branded?: boolean;
  url?: string;
  islastday?: boolean;
  popupname?: string;
}

export interface RawCalendarDateInfo {
  seconds: number;
  minutes: number;
  hours: number;
  mday: number;
  wday: number;
  mon: number;
  year: number;
  yday: number;
  weekday: string;
  month: string;
  timestamp: number;
}

export interface RawCalendarPeriodRef {
  year: number;
  mon: number;
  mday: number;
  timestamp: number;
}

export interface RawCalendarUpcomingViewData {
  events: RawCalendarEvent[];
  defaulteventcontext: number;
  filter_selector: string;
  courseid: number;
  categoryid: number;
  isloggedin: boolean;
  date: RawCalendarDateInfo;
}

export interface RawActionEventsData {
  events: RawCalendarEvent[];
  firstid: number;
  lastid: number;
}

export interface RawCalendarDay {
  seconds: number;
  minutes: number;
  hours: number;
  mday: number;
  wday: number;
  year: number;
  yday: number;
  istoday: boolean;
  isweekend: boolean;
  timestamp: number;
  neweventtimestamp: number;
  viewdaylink: string;
  events: RawCalendarEvent[];
  hasevents: boolean;
  calendareventtypes: string[];
  previousperiod: number;
  nextperiod: number;
  haslastdayofevent: boolean;
  popovertitle: string;
  daytitle: string;
}

export interface RawCalendarWeek {
  prepadding: number[];
  postpadding: number[];
  days: RawCalendarDay[];
}

export interface RawCalendarMonthlyViewData {
  url: string;
  courseid: number;
  categoryid: number;
  filter_selector: string;
  weeks: RawCalendarWeek[];
  daynames: Array<{ dayno: number; shortname: string; fullname: string }>;
  view: string;
  date: RawCalendarDateInfo;
  periodname: string;
  includenavigation: boolean;
  initialeventsloaded: boolean;
  previousperiod: RawCalendarPeriodRef;
  previousperiodlink: string;
  previousperiodname: string;
  nextperiod: RawCalendarPeriodRef;
  nextperiodlink: string;
  nextperiodname: string;
  larrow: string;
  rarrow: string;
  defaulteventcontext: number;
  isloggedin: boolean;
}

export interface RawCalendarDayViewData {
  events: RawCalendarEvent[];
  defaulteventcontext: number;
  filter_selector: string;
  courseid: number;
  categoryid: number;
  date: RawCalendarDateInfo;
  periodname: string;
  previousperiod: RawCalendarPeriodRef;
  nextperiod: RawCalendarPeriodRef;
  isloggedin: boolean;
}

export interface RawCalendarEventByIdData {
  event: RawCalendarEvent;
  warnings: Array<{ item?: string; itemid?: number; warningcode: string; message: string }>;
}

// --- Notifications & Messaging (Raw) ---

export interface RawPopupNotification {
  id: number;
  useridfrom: number;
  useridto: number;
  subject: string;
  shortenedsubject?: string;
  text: string;
  fullmessage: string;
  fullmessageformat: number;
  fullmessagehtml: string;
  smallmessage: string;
  contexturl: string | null;
  contexturlname: string | null;
  timecreated: number;
  timecreatedpretty?: string;
  timeread: number | null;
  read: boolean;
  deleted: boolean;
  iconurl?: string;
  component?: string;
  eventtype?: string;
  customdata?: string;
}

export interface RawPopupNotificationsData {
  notifications: RawPopupNotification[];
  unreadcount: number;
}

// --- User Profile (Raw) ---

export interface RawUserCustomField {
  type: string;
  value: string;
  displayvalue?: string;
  name: string;
  shortname: string;
}

export interface RawUserPreference {
  name: string;
  value: string;
}

export interface RawUserRecord {
  id: number;
  username?: string;
  fullname: string;
  email?: string;
  address?: string;
  department?: string;
  firstaccess?: number;
  lastaccess?: number;
  auth?: string;
  suspended?: boolean;
  confirmed?: boolean;
  lang?: string;
  theme?: string;
  timezone?: string;
  mailformat?: number;
  trackforums?: number;
  description?: string;
  descriptionformat?: number;
  city?: string;
  country?: string;
  profileimageurlsmall?: string;
  profileimageurl?: string;
  customfields?: RawUserCustomField[];
  preferences?: RawUserPreference[];
}

// ============================================================================
// Normalized Public Output Models
// ============================================================================

export interface SessionContext {
  userId: number;
  timezone: string | null;
  language: string | null;
  wwwroot: string;
}

export interface CourseInstructor {
  name: string;
  url: string | null;
  picture: string | null;
}

export interface EnrolledCourse {
  id: number;
  fullname: string;
  shortname: string;
  progress: number | null;
  hasProgress: boolean;
  category: string;
  url: string;
  courseImage: string | null;
  summary: string;
  startDate: string | null;
  endDate: string | null;
  startTimestamp: number;
  endTimestamp: number;
  isFavourite: boolean;
  hidden: boolean;
  visible: boolean;
  instructor: CourseInstructor | null;
  activitySummary: string | null;
}

export interface CoursesPageResult {
  courses: EnrolledCourse[];
  offset: number;
  limit: number;
  nextOffset: number;
  hasMore: boolean;
}

export interface PaginatedCoursesResult {
  courses: EnrolledCourse[];
  totalFetched: number;
  pagesFetched: number;
  duplicatesSkipped: number;
}

export interface CalendarEventCourse {
  id: number;
  fullname: string;
  shortname: string;
  category: string;
  url: string;
}

export interface CalendarEventAction {
  name: string;
  url: string;
  itemCount: number;
  actionable: boolean;
}

export interface CalendarEvent {
  id: number;
  name: string;
  activityName: string | null;
  description: string;
  location: string;
  eventType: string;
  normalisedEventType: string | null;
  component: string | null;
  moduleName: string | null;
  purpose: string | null;
  startTime: string;
  startTimestamp: number;
  durationSeconds: number;
  sortTimestamp: number;
  formattedTime: string | null;
  overdue: boolean;
  isActionEvent: boolean;
  url: string | null;
  calendarViewUrl: string | null;
  course: CalendarEventCourse | null;
  action: CalendarEventAction | null;
}

export interface UpcomingEventsResult {
  courseId: number;
  categoryId: number;
  serverDate: string;
  events: CalendarEvent[];
}

export interface ActionEventsPageResult {
  events: CalendarEvent[];
  firstId: number;
  lastId: number;
  hasMore: boolean;
}

export interface PaginatedActionEventsResult {
  events: CalendarEvent[];
  upcomingCount: number;
  overdueCount: number;
  pagesFetched: number;
  duplicatesSkipped: number;
}

export interface CalendarMonthlyViewResult {
  year: number;
  month: number;
  periodName: string;
  courseId: number;
  url: string;
  previousMonth: { year: number; month: number };
  nextMonth: { year: number; month: number };
  events: CalendarEvent[];
}

export interface CalendarDayViewResult {
  year: number;
  month: number;
  day: number;
  periodName: string;
  courseId: number;
  events: CalendarEvent[];
}

export interface NotificationItem {
  id: number;
  userIdFrom: number;
  userIdTo: number;
  subject: string;
  message: string;
  smallMessage: string;
  contextUrl: string | null;
  contextUrlName: string | null;
  createdAt: string;
  createdTimestamp: number;
  readAt: string | null;
  read: boolean;
  component: string | null;
  eventType: string | null;
}

export interface NotificationsPageResult {
  notifications: NotificationItem[];
  unreadCount: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface PaginatedNotificationsResult {
  notifications: NotificationItem[];
  unreadCount: number;
  pagesFetched: number;
  duplicatesSkipped: number;
}

export interface MessageContactCounts {
  unreadMessageCount: number;
  contactRequestCount: number;
}

export interface UserCustomField {
  shortname: string;
  name: string;
  type: string;
  value: string;
}

export interface UserProfile {
  id: number;
  username: string | null;
  fullname: string;
  email: string | null;
  city: string | null;
  country: string | null;
  department: string | null;
  address: string | null;
  language: string | null;
  timezone: string | null;
  firstAccess: string | null;
  lastAccess: string | null;
  profileImageUrl: string | null;
  profileImageUrlSmall: string | null;
  confirmed: boolean;
  suspended: boolean;
  auth: string | null;
  customFields: UserCustomField[];
}

export interface DashboardData {
  fetchedAt: string;
  siteUrl: string;
  userProfile: UserProfile;
  courses: EnrolledCourse[];
  upcomingEvents: CalendarEvent[];
  deadlines: CalendarEvent[];
  calendar: CalendarMonthlyViewResult;
  notifications: {
    unreadCount: number;
    items: NotificationItem[];
  };
  messageCounts: MessageContactCounts;
  summary: {
    totalCourses: number;
    upcomingEventsCount: number;
    totalDeadlines: number;
    upcomingDeadlinesCount: number;
    overdueDeadlinesCount: number;
    calendarMonthEventsCount: number;
    notificationsCount: number;
    unreadNotificationsCount: number;
  };
}

// ============================================================================
// Endpoint Option Interfaces
// ============================================================================

export interface GetCoursesPageOptions {
  offset?: number;
  limit?: number;
  classification?: CourseClassification;
  sort?: CourseSort;
  customFieldName?: string;
  customFieldValue?: string;
}

export interface GetAllCoursesOptions {
  classification?: CourseClassification;
  sort?: CourseSort;
  pageSize?: number;
  maxPages?: number;
}

export interface GetActionEventsPageOptions {
  limit?: number;
  /** Unix timestamp in seconds; coerced to >= 1 because Moodle ignores aftereventid when timesortfrom is 0. */
  timesortFrom?: number;
  timesortTo?: number;
  afterEventId?: number;
  limitToNonSuspendedEvents?: boolean;
}

export interface GetAllActionEventsOptions {
  timesortFrom?: number;
  timesortTo?: number;
  pageSize?: number;
  maxPages?: number;
  limitToNonSuspendedEvents?: boolean;
}

export interface GetCalendarMonthlyViewOptions {
  year: number;
  month: number;
  day?: number;
  courseId?: number;
}

export interface GetCalendarDayViewOptions {
  year: number;
  month: number;
  day: number;
  courseId?: number;
}

export interface GetNotificationsPageOptions {
  limit?: number;
  offset?: number;
  userIdTo?: number;
}

export interface GetAllNotificationsOptions {
  pageSize?: number;
  maxPages?: number;
  userIdTo?: number;
}

export interface GetDashboardOptions {
  coursesClassification?: CourseClassification;
  coursesSort?: CourseSort;
  coursesPageSize?: number;
  calendarYear?: number;
  calendarMonth?: number;
  includeOverdueDeadlines?: boolean;
  deadlinesPageSize?: number;
  notificationsPageSize?: number;
}

// ============================================================================
// Errors
// ============================================================================

export class Pttc1LmsApiError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: string | null;
  public readonly methodName: string | null;

  constructor(
    message: string,
    options: { statusCode?: number; errorCode?: string | null; methodName?: string | null } = {},
  ) {
    super(message);
    this.name = "Pttc1LmsApiError";
    this.statusCode = options.statusCode ?? 0;
    this.errorCode = options.errorCode ?? null;
    this.methodName = options.methodName ?? null;
  }
}

export class Pttc1LmsAuthError extends Pttc1LmsApiError {
  constructor(
    message: string,
    options: { statusCode?: number; errorCode?: string | null; methodName?: string | null } = {},
  ) {
    super(message, options);
    this.name = "Pttc1LmsAuthError";
  }
}

// ============================================================================
// Utility Functions (Env Loading, HTML Cleaning, Date/Parsing Helpers)
// ============================================================================

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  copy: "©",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_HTML_ENTITIES[entity] ?? match;
  });
}

export function htmlToPlainText(input: string | null | undefined): string {
  if (!input) return "";
  const withBreaks = input
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  const decoded = decodeHtmlEntities(withBreaks);
  return decoded
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .trim();
}

export function cleanInlineText(input: string | null | undefined): string {
  if (!input) return "";
  const stripped = input.replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(stripped).replace(/\s+/g, " ").trim();
}

function unixToIsoOrNull(ts: number | null | undefined): string | null {
  if (!ts || ts <= 0) return null;
  return new Date(ts * 1000).toISOString();
}

function getDefaultEnvPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(currentDir, ".env");
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return values;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let val = trimmed.slice(eqIndex + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) values[key] = val;
  }
  return values;
}

function updateDotEnvKey(filePath: string, key: string, newValue: string): void {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  let updated = false;
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) return line;
    const existingKey = trimmed.slice(0, eqIndex).trim();
    if (existingKey === key) {
      updated = true;
      return `${key}=${newValue}`;
    }
    return line;
  });
  if (!updated) {
    nextLines.push(`${key}=${newValue}`);
  }
  fs.writeFileSync(filePath, nextLines.join("\n"), "utf8");
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function parseInstructorJson(raw: string | undefined): CourseInstructor | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as { name?: string; url?: string; picture?: string };
    const name = cleanInlineText(parsed.name);
    if (!name) return null;
    return {
      name,
      url: parsed.url && parsed.url.trim() ? parsed.url.trim() : null,
      picture: parsed.picture && parsed.picture.trim() ? parsed.picture.trim() : null,
    };
  } catch {
    return null;
  }
}

function normalizeCourse(raw: RawCourse): EnrolledCourse {
  const imageVal = raw.courseimage?.trim() ?? "";
  // Moodle generates large inline SVG data URIs when a course has no uploaded cover image.
  const courseImage = imageVal.startsWith("http://") || imageVal.startsWith("https://") ? imageVal : null;
  const activityRaw = cleanInlineText(raw.activitydata);

  return {
    id: raw.id,
    fullname: cleanInlineText(raw.fullname),
    shortname: cleanInlineText(raw.shortname),
    progress: raw.hasprogress && typeof raw.progress === "number" ? raw.progress : null,
    hasProgress: Boolean(raw.hasprogress),
    category: cleanInlineText(raw.coursecategory),
    url: raw.viewurl,
    courseImage,
    summary: htmlToPlainText(raw.summary),
    startDate: unixToIsoOrNull(raw.startdate),
    endDate: unixToIsoOrNull(raw.enddate),
    startTimestamp: raw.startdate,
    endTimestamp: raw.enddate,
    isFavourite: Boolean(raw.isfavourite),
    hidden: Boolean(raw.hidden),
    visible: Boolean(raw.visible),
    instructor: parseInstructorJson(raw.instructor),
    activitySummary: activityRaw || null,
  };
}

function normalizeCalendarEvent(raw: RawCalendarEvent): CalendarEvent {
  const course: CalendarEventCourse | null =
    raw.course && typeof raw.course.id === "number"
      ? {
          id: raw.course.id,
          fullname: cleanInlineText(raw.course.fullname),
          shortname: cleanInlineText(raw.course.shortname),
          category: cleanInlineText(raw.course.coursecategory),
          url: raw.course.viewurl ?? `${DEFAULT_BASE_URL}/course/view.php?id=${raw.course.id}`,
        }
      : null;

  const action: CalendarEventAction | null = raw.action
    ? {
        name: cleanInlineText(raw.action.name),
        url: raw.action.url,
        itemCount: raw.action.itemcount,
        actionable: Boolean(raw.action.actionable),
      }
    : null;

  const formattedTime = cleanInlineText(raw.formattedtime);

  return {
    id: raw.id,
    name: cleanInlineText(raw.name),
    activityName: raw.activityname ? cleanInlineText(raw.activityname) : null,
    description: htmlToPlainText(raw.description),
    location: cleanInlineText(raw.formattedlocation || raw.location),
    eventType: raw.eventtype,
    normalisedEventType: raw.normalisedeventtype ?? null,
    component: raw.component ?? null,
    moduleName: raw.modulename ?? null,
    purpose: raw.purpose ?? null,
    startTime: new Date(raw.timestart * 1000).toISOString(),
    startTimestamp: raw.timestart,
    durationSeconds: raw.timeduration,
    sortTimestamp: raw.timesort,
    formattedTime: formattedTime || null,
    overdue: Boolean(raw.overdue),
    isActionEvent: Boolean(raw.isactionevent),
    url: raw.url ?? null,
    calendarViewUrl: raw.viewurl ?? null,
    course,
    action,
  };
}

function normalizeNotification(raw: RawPopupNotification): NotificationItem {
  const messageText = htmlToPlainText(raw.fullmessagehtml || raw.fullmessage || raw.text);
  return {
    id: raw.id,
    userIdFrom: raw.useridfrom,
    userIdTo: raw.useridto,
    subject: cleanInlineText(raw.subject),
    message: messageText,
    smallMessage: cleanInlineText(raw.smallmessage),
    contextUrl: raw.contexturl ?? null,
    contextUrlName: raw.contexturlname ? cleanInlineText(raw.contexturlname) : null,
    createdAt: new Date(raw.timecreated * 1000).toISOString(),
    createdTimestamp: raw.timecreated,
    readAt: unixToIsoOrNull(raw.timeread),
    read: Boolean(raw.read),
    component: raw.component ?? null,
    eventType: raw.eventtype ?? null,
  };
}

function normalizeUserProfile(raw: RawUserRecord, siteTimezone: string | null): UserProfile {
  const rawTz = raw.timezone?.trim() || null;
  // In Moodle, timezone "99" represents the server's default timezone.
  const resolvedTimezone = rawTz === "99" ? (siteTimezone ?? "99") : rawTz;

  const customFields: UserCustomField[] = (raw.customfields ?? []).map((field) => ({
    shortname: field.shortname,
    name: cleanInlineText(field.name),
    type: field.type,
    value: cleanInlineText(field.displayvalue ?? field.value),
  }));

  return {
    id: raw.id,
    username: raw.username ?? null,
    fullname: cleanInlineText(raw.fullname),
    email: raw.email?.trim() || null,
    city: raw.city?.trim() || null,
    country: raw.country?.trim() || null,
    department: raw.department?.trim() || null,
    address: raw.address?.trim() || null,
    language: raw.lang?.trim() || null,
    timezone: resolvedTimezone,
    firstAccess: unixToIsoOrNull(raw.firstaccess),
    lastAccess: unixToIsoOrNull(raw.lastaccess),
    profileImageUrl: raw.profileimageurl?.trim() || null,
    profileImageUrlSmall: raw.profileimageurlsmall?.trim() || null,
    confirmed: Boolean(raw.confirmed),
    suspended: Boolean(raw.suspended),
    auth: raw.auth?.trim() || null,
    customFields,
  };
}

// ============================================================================
// Client Class
// ============================================================================

export class Pttc1LmsClient {
  public readonly baseUrl: string;
  public readonly userAgent: string;
  public readonly requestDelayMs: number;
  public readonly timeoutMs: number;
  public readonly maxPages: number;
  public readonly maxRetries: number;

  private readonly envFilePath: string;
  private moodleSession: string;
  private moodleId: string | null;
  private sesskey: string | null = null;
  private sessionContext: SessionContext | null = null;
  private lastRequestAt = 0;

  constructor(config: Pttc1LmsClientConfig = {}) {
    this.envFilePath = config.envFilePath ?? getDefaultEnvPath();
    const fileEnv = parseDotEnvFile(this.envFilePath);

    // .env beside the client takes precedence; process.env only fills missing names.
    const resolveVar = (name: string): string | undefined => {
      const fromFile = fileEnv[name];
      if (fromFile !== undefined && fromFile !== "") return fromFile;
      const fromProc = process.env[name];
      return fromProc !== undefined && fromProc !== "" ? fromProc : undefined;
    };

    const session = config.moodleSession ?? resolveVar("LMS_PTTC1_MOODLE_SESSION");
    if (!session) {
      throw new Pttc1LmsAuthError(
        `Missing LMS_PTTC1_MOODLE_SESSION. Set it in ${this.envFilePath} or pass moodleSession in config.`,
      );
    }

    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.moodleSession = session;
    this.moodleId = config.moodleId ?? resolveVar("LMS_PTTC1_MOODLE_ID") ?? null;
    this.userAgent = config.userAgent ?? DEFAULT_USER_AGENT;
    this.requestDelayMs = config.requestDelayMs ?? DEFAULT_REQUEST_DELAY_MS;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPages = config.maxPages ?? DEFAULT_MAX_PAGES;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  private buildCookieHeader(): string {
    const parts = [`MoodleSession=${this.moodleSession}`];
    if (this.moodleId) {
      parts.push(`MOODLEID1_=${this.moodleId}`);
    }
    return parts.join("; ");
  }

  private captureRefreshedCookies(headers: Headers): void {
    const setCookies =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie") as string]
          : [];

    for (const cookieStr of setCookies) {
      const match = cookieStr.match(/^MoodleSession=([^;]+)/);
      if (match && match[1] && match[1] !== "deleted" && match[1] !== this.moodleSession) {
        this.moodleSession = match[1];
        try {
          updateDotEnvKey(this.envFilePath, "LMS_PTTC1_MOODLE_SESSION", this.moodleSession);
        } catch {
          // Non-fatal if .env is read-only.
        }
      }
    }
  }

  private async waitForPace(): Promise<void> {
    if (this.requestDelayMs <= 0) return;
    const elapsed = Date.now() - this.lastRequestAt;
    if (this.lastRequestAt > 0 && elapsed < this.requestDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, this.requestDelayMs - elapsed));
    }
  }

  private async fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    let attempt = 0;
    while (true) {
      await this.waitForPace();
      this.lastRequestAt = Date.now();

      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      this.captureRefreshedCookies(res.headers);

      if (res.status === 401 || res.status === 403) {
        throw new Pttc1LmsAuthError(`Authentication or access denied (HTTP ${res.status}) for ${url}`, {
          statusCode: res.status,
        });
      }

      if (res.status === 429) {
        if (attempt >= this.maxRetries) {
          throw new Pttc1LmsApiError(`Rate limited (HTTP 429) after ${attempt} retries for ${url}`, {
            statusCode: 429,
          });
        }
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        const waitMs = retryAfterMs ?? Math.min(60_000, 1000 * 2 ** (attempt + 1));
        console.error(`[pttc1-lms] HTTP 429 received; waiting ${waitMs}ms before retry ${attempt + 1}/${this.maxRetries}`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        attempt++;
        continue;
      }

      return res;
    }
  }

  /**
   * Fetches GET /my/ to establish the current Moodle sesskey and authenticated user context.
   */
  public async bootstrapSession(force = false): Promise<SessionContext> {
    if (!force && this.sesskey && this.sessionContext) {
      return this.sessionContext;
    }

    const url = `${this.baseUrl}/my/`;
    const res = await this.fetchWithRetry(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        Cookie: this.buildCookieHeader(),
        "User-Agent": this.userAgent,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "vi,en;q=0.8",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location") ?? "";
      if (location.includes("/login/")) {
        throw new Pttc1LmsAuthError(
          `MoodleSession expired or invalid: GET /my/ redirected to ${location}`,
          { statusCode: res.status, errorCode: "sessionexpired" },
        );
      }
      throw new Pttc1LmsApiError(`Unexpected redirect (HTTP ${res.status}) to ${location}`, {
        statusCode: res.status,
      });
    }

    if (!res.ok) {
      throw new Pttc1LmsApiError(`Failed to load /my/ (HTTP ${res.status})`, {
        statusCode: res.status,
      });
    }

    const html = await res.text();
    const sesskeyMatch = html.match(/"sesskey"\s*:\s*"([^"]+)"/);
    if (!sesskeyMatch) {
      throw new Pttc1LmsAuthError(
        "Could not extract Moodle sesskey from /my/. The session cookie may be invalid or expired.",
        { statusCode: res.status, errorCode: "nosesskey" },
      );
    }

    const userIdMatch =
      html.match(/id="nav-notification-popover-container"[^>]*data-userid="(\d+)"/) ??
      html.match(/data-userid="(\d+)"/);
    if (!userIdMatch) {
      throw new Pttc1LmsAuthError("Could not determine authenticated Moodle user ID from /my/.", {
        statusCode: res.status,
        errorCode: "nouserid",
      });
    }

    const tzMatch = html.match(/"usertimezone"\s*:\s*"([^"]+)"/);
    const langMatch = html.match(/"language"\s*:\s*"([^"]+)"/);
    const wwwrootMatch = html.match(/"wwwroot"\s*:\s*"([^"]+)"/);

    this.sesskey = sesskeyMatch[1];
    this.sessionContext = {
      userId: Number.parseInt(userIdMatch[1], 10),
      timezone: tzMatch ? tzMatch[1].replace(/\\\//g, "/") : null,
      language: langMatch ? langMatch[1] : null,
      wwwroot: wwwrootMatch ? wwwrootMatch[1].replace(/\\\//g, "/") : this.baseUrl,
    };

    return this.sessionContext;
  }

  /**
   * Calls a Moodle AJAX service method on /lib/ajax/service.php.
   * Automatically refreshes sesskey once on `invalidsesskey`.
   */
  public async callAjaxService<TArgs extends Record<string, unknown>, TData>(
    methodName: string,
    args: TArgs,
    retriedSesskey = false,
  ): Promise<TData> {
    if (!this.sesskey) {
      await this.bootstrapSession();
    }

    const url = `${this.baseUrl}/lib/ajax/service.php?sesskey=${encodeURIComponent(
      this.sesskey as string,
    )}&info=${encodeURIComponent(methodName)}`;

    const payload: MoodleAjaxRequest<TArgs>[] = [{ index: 0, methodname: methodName, args }];

    const res = await this.fetchWithRetry(url, {
      method: "POST",
      headers: {
        Cookie: this.buildCookieHeader(),
        "User-Agent": this.userAgent,
        "Content-Type": "application/json",
        Accept: "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        Origin: this.baseUrl,
        Referer: `${this.baseUrl}/my/`,
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Pttc1LmsApiError(`Moodle AJAX call ${methodName} failed with HTTP ${res.status}`, {
        statusCode: res.status,
        methodName,
      });
    }

    const rawJson: unknown = await res.json();
    const item = (Array.isArray(rawJson) ? rawJson[0] : rawJson) as
      | MoodleAjaxResponseItem<TData>
      | undefined;

    if (!item || typeof item !== "object") {
      throw new Pttc1LmsApiError(`Unexpected empty response from Moodle AJAX method ${methodName}`, {
        statusCode: res.status,
        methodName,
      });
    }

    if (item.error) {
      const code = item.exception?.errorcode ?? "unknown";
      const message = item.exception?.message ?? `Moodle AJAX error in ${methodName}`;

      if (code === "invalidsesskey" && !retriedSesskey) {
        console.error(`[pttc1-lms] sesskey expired during ${methodName}; refreshing via /my/`);
        this.sesskey = null;
        await this.bootstrapSession(true);
        return this.callAjaxService<TArgs, TData>(methodName, args, true);
      }

      if (code === "servicerequireslogin" || code === "invalidsesskey") {
        throw new Pttc1LmsAuthError(`Moodle auth error (${code}) in ${methodName}: ${message}`, {
          statusCode: res.status,
          errorCode: code,
          methodName,
        });
      }

      throw new Pttc1LmsApiError(`Moodle error (${code}) in ${methodName}: ${message}`, {
        statusCode: res.status,
        errorCode: code,
        methodName,
      });
    }

    return item.data;
  }

  public getSessionContextSync(): SessionContext | null {
    return this.sessionContext;
  }

  // --- Bound convenience methods delegating to standalone endpoint functions ---

  public getEnrolledCoursesPage(options?: GetCoursesPageOptions): Promise<CoursesPageResult> {
    return getEnrolledCoursesPage(this, options);
  }

  public getEnrolledCoursesStandardPage(options?: GetCoursesPageOptions): Promise<CoursesPageResult> {
    return getEnrolledCoursesStandardPage(this, options);
  }

  public getAllEnrolledCourses(options?: GetAllCoursesOptions): Promise<PaginatedCoursesResult> {
    return getAllEnrolledCourses(this, options);
  }

  public getUpcomingEvents(options?: { courseId?: number; categoryId?: number }): Promise<UpcomingEventsResult> {
    return getUpcomingEvents(this, options);
  }

  public getActionEventsPage(options?: GetActionEventsPageOptions): Promise<ActionEventsPageResult> {
    return getActionEventsPage(this, options);
  }

  public getAllActionEvents(options?: GetAllActionEventsOptions): Promise<PaginatedActionEventsResult> {
    return getAllActionEvents(this, options);
  }

  public getCalendarMonthlyView(options: GetCalendarMonthlyViewOptions): Promise<CalendarMonthlyViewResult> {
    return getCalendarMonthlyView(this, options);
  }

  public getCalendarEventsRange(
    startYear: number,
    startMonth: number,
    monthCount: number,
    courseId = 1,
  ): Promise<CalendarMonthlyViewResult[]> {
    return getCalendarEventsRange(this, startYear, startMonth, monthCount, courseId);
  }

  public getCalendarDayView(options: GetCalendarDayViewOptions): Promise<CalendarDayViewResult> {
    return getCalendarDayView(this, options);
  }

  public getCalendarEventById(eventId: number): Promise<CalendarEvent> {
    return getCalendarEventById(this, eventId);
  }

  public getNotificationsPage(options?: GetNotificationsPageOptions): Promise<NotificationsPageResult> {
    return getNotificationsPage(this, options);
  }

  public getAllNotifications(options?: GetAllNotificationsOptions): Promise<PaginatedNotificationsResult> {
    return getAllNotifications(this, options);
  }

  public getUnreadNotificationCount(userIdTo?: number): Promise<number> {
    return getUnreadNotificationCount(this, userIdTo);
  }

  public getMessageContactCounts(): Promise<MessageContactCounts> {
    return getMessageContactCounts(this);
  }

  public getUserProfile(userId?: number): Promise<UserProfile> {
    return getUserProfile(this, userId);
  }

  public getDashboardData(options?: GetDashboardOptions): Promise<DashboardData> {
    return getDashboardData(this, options);
  }
}

// ============================================================================
// Standalone Endpoint Functions
// ============================================================================

/**
 * Fetches one page of enrolled courses via RemUI's `theme_remui_get_myoverviewcourses`.
 * Includes course progress, category, URL, instructor metadata, and activity completion summary.
 */
export async function getEnrolledCoursesPage(
  client: Pttc1LmsClient,
  options: GetCoursesPageOptions = {},
): Promise<CoursesPageResult> {
  const offset = options.offset ?? 0;
  const limit = options.limit ?? DEFAULT_COURSES_PAGE_SIZE;
  const classification = options.classification ?? "all";
  const sort = options.sort ?? "fullname";

  const data = await client.callAjaxService<Record<string, unknown>, RawCoursesPageData>(
    "theme_remui_get_myoverviewcourses",
    {
      offset,
      limit,
      classification,
      sort,
      customfieldname: options.customFieldName ?? "",
      customfieldvalue: options.customFieldValue ?? "",
    },
  );

  const courses = (data.courses ?? []).map(normalizeCourse);
  const nextOffset = typeof data.nextoffset === "number" ? data.nextoffset : offset + courses.length;
  const hasMore = courses.length >= limit && nextOffset > offset;

  return {
    courses,
    offset,
    limit,
    nextOffset,
    hasMore,
  };
}

/**
 * Fetches one page of enrolled courses via Moodle core's
 * `core_course_get_enrolled_courses_by_timeline_classification`.
 */
export async function getEnrolledCoursesStandardPage(
  client: Pttc1LmsClient,
  options: GetCoursesPageOptions = {},
): Promise<CoursesPageResult> {
  const offset = options.offset ?? 0;
  const limit = options.limit ?? DEFAULT_COURSES_PAGE_SIZE;
  const classification = options.classification ?? "all";
  const sort = options.sort ?? "fullname";

  const data = await client.callAjaxService<Record<string, unknown>, RawCoursesPageData>(
    "core_course_get_enrolled_courses_by_timeline_classification",
    {
      offset,
      limit,
      classification,
      sort,
    },
  );

  const courses = (data.courses ?? []).map(normalizeCourse);
  const nextOffset = typeof data.nextoffset === "number" ? data.nextoffset : offset + courses.length;
  const hasMore = courses.length >= limit && nextOffset > offset;

  return {
    courses,
    offset,
    limit,
    nextOffset,
    hasMore,
  };
}

/**
 * Auto-paginates across all enrolled courses using `theme_remui_get_myoverviewcourses`.
 */
export async function getAllEnrolledCourses(
  client: Pttc1LmsClient,
  options: GetAllCoursesOptions = {},
): Promise<PaginatedCoursesResult> {
  const pageSize = options.pageSize ?? DEFAULT_COURSES_PAGE_SIZE;
  const maxPages = options.maxPages ?? client.maxPages;
  const classification = options.classification ?? "all";
  const sort = options.sort ?? "fullname";

  const seenIds = new Set<number>();
  const allCourses: EnrolledCourse[] = [];
  let offset = 0;
  let pagesFetched = 0;
  let duplicatesSkipped = 0;

  while (pagesFetched < maxPages) {
    const page = await getEnrolledCoursesPage(client, {
      offset,
      limit: pageSize,
      classification,
      sort,
    });
    pagesFetched++;

    let newOnPage = 0;
    for (const course of page.courses) {
      if (seenIds.has(course.id)) {
        duplicatesSkipped++;
        continue;
      }
      seenIds.add(course.id);
      allCourses.push(course);
      newOnPage++;
    }

    if (!page.hasMore || newOnPage === 0) {
      break;
    }
    offset = page.nextOffset;
  }

  return {
    courses: allCourses,
    totalFetched: allCourses.length,
    pagesFetched,
    duplicatesSkipped,
  };
}

/**
 * Fetches upcoming calendar events via `core_calendar_get_calendar_upcoming_view`.
 * Matches the dashboard's "Upcoming events" block.
 */
export async function getUpcomingEvents(
  client: Pttc1LmsClient,
  options: { courseId?: number; categoryId?: number } = {},
): Promise<UpcomingEventsResult> {
  const courseId = options.courseId ?? 1;
  const categoryId = options.categoryId ?? 0;

  const data = await client.callAjaxService<Record<string, unknown>, RawCalendarUpcomingViewData>(
    "core_calendar_get_calendar_upcoming_view",
    {
      courseid: String(courseId),
      categoryid: String(categoryId),
    },
  );

  return {
    courseId: data.courseid,
    categoryId: data.categoryid,
    serverDate: new Date(data.date.timestamp * 1000).toISOString(),
    events: (data.events ?? []).map(normalizeCalendarEvent),
  };
}

/**
 * Fetches one page of actionable deadlines via `core_calendar_get_action_events_by_timesort`.
 * Uses cursor pagination via `afterEventId` (pass `lastId` from the previous page).
 */
export async function getActionEventsPage(
  client: Pttc1LmsClient,
  options: GetActionEventsPageOptions = {},
): Promise<ActionEventsPageResult> {
  const limit = options.limit ?? DEFAULT_ACTION_EVENTS_PAGE_SIZE;
  // Moodle ignores aftereventid when timesortfrom is omitted or 0; coerce to >= 1.
  const timesortFrom = Math.max(1, options.timesortFrom ?? 1);

  const args: Record<string, unknown> = {
    limitnum: limit,
    timesortfrom: timesortFrom,
    limittononsuspendedevents: options.limitToNonSuspendedEvents ?? true,
  };
  if (typeof options.timesortTo === "number") {
    args.timesortto = options.timesortTo;
  }
  if (typeof options.afterEventId === "number" && options.afterEventId > 0) {
    args.aftereventid = options.afterEventId;
  }

  const data = await client.callAjaxService<Record<string, unknown>, RawActionEventsData>(
    "core_calendar_get_action_events_by_timesort",
    args,
  );

  const events = (data.events ?? []).map(normalizeCalendarEvent);
  return {
    events,
    firstId: data.firstid ?? 0,
    lastId: data.lastid ?? 0,
    hasMore: events.length >= limit && (data.lastid ?? 0) > 0,
  };
}

/**
 * Auto-paginates across all action events / assignment deadlines using cursor pagination.
 */
export async function getAllActionEvents(
  client: Pttc1LmsClient,
  options: GetAllActionEventsOptions = {},
): Promise<PaginatedActionEventsResult> {
  const pageSize = options.pageSize ?? DEFAULT_ACTION_EVENTS_PAGE_SIZE;
  const maxPages = options.maxPages ?? client.maxPages;

  const seenIds = new Set<number>();
  const allEvents: CalendarEvent[] = [];
  let afterEventId = 0;
  let pagesFetched = 0;
  let duplicatesSkipped = 0;

  while (pagesFetched < maxPages) {
    const page = await getActionEventsPage(client, {
      limit: pageSize,
      timesortFrom: options.timesortFrom ?? 1,
      timesortTo: options.timesortTo,
      afterEventId: afterEventId > 0 ? afterEventId : undefined,
      limitToNonSuspendedEvents: options.limitToNonSuspendedEvents ?? true,
    });
    pagesFetched++;

    let newOnPage = 0;
    for (const ev of page.events) {
      if (seenIds.has(ev.id)) {
        duplicatesSkipped++;
        continue;
      }
      seenIds.add(ev.id);
      allEvents.push(ev);
      newOnPage++;
    }

    if (!page.hasMore || newOnPage === 0 || page.lastId === afterEventId) {
      break;
    }
    afterEventId = page.lastId;
  }

  const overdueCount = allEvents.filter((e) => e.overdue).length;
  const upcomingCount = allEvents.length - overdueCount;

  return {
    events: allEvents,
    upcomingCount,
    overdueCount,
    pagesFetched,
    duplicatesSkipped,
  };
}

/**
 * Fetches calendar events for a specific month via `core_calendar_get_calendar_monthly_view`.
 */
export async function getCalendarMonthlyView(
  client: Pttc1LmsClient,
  options: GetCalendarMonthlyViewOptions,
): Promise<CalendarMonthlyViewResult> {
  const courseId = options.courseId ?? 1;
  const data = await client.callAjaxService<Record<string, unknown>, RawCalendarMonthlyViewData>(
    "core_calendar_get_calendar_monthly_view",
    {
      year: String(options.year),
      month: String(options.month),
      courseid: courseId,
      day: options.day ?? 1,
      view: "month",
    },
  );

  const seenIds = new Set<number>();
  const events: CalendarEvent[] = [];
  for (const week of data.weeks ?? []) {
    for (const day of week.days ?? []) {
      for (const rawEvent of day.events ?? []) {
        if (seenIds.has(rawEvent.id)) continue;
        seenIds.add(rawEvent.id);
        events.push(normalizeCalendarEvent(rawEvent));
      }
    }
  }

  return {
    year: data.date?.year ?? options.year,
    month: data.date?.mon ?? options.month,
    periodName: cleanInlineText(data.periodname),
    courseId: data.courseid ?? courseId,
    url: data.url,
    previousMonth: {
      year: data.previousperiod.year,
      month: data.previousperiod.mon,
    },
    nextMonth: {
      year: data.nextperiod.year,
      month: data.nextperiod.mon,
    },
    events,
  };
}

/**
 * Fetches multiple consecutive calendar months starting from (startYear, startMonth).
 */
export async function getCalendarEventsRange(
  client: Pttc1LmsClient,
  startYear: number,
  startMonth: number,
  monthCount: number,
  courseId = 1,
): Promise<CalendarMonthlyViewResult[]> {
  const clampedCount = Math.max(0, Math.min(monthCount, client.maxPages));
  const months: CalendarMonthlyViewResult[] = [];
  let year = startYear;
  let month = startMonth;

  for (let i = 0; i < clampedCount; i++) {
    const view = await getCalendarMonthlyView(client, { year, month, courseId });
    months.push(view);
    year = view.nextMonth.year;
    month = view.nextMonth.month;
  }

  return months;
}

/**
 * Fetches calendar events for a specific day via `core_calendar_get_calendar_day_view`.
 */
export async function getCalendarDayView(
  client: Pttc1LmsClient,
  options: GetCalendarDayViewOptions,
): Promise<CalendarDayViewResult> {
  const courseId = options.courseId ?? 1;
  const data = await client.callAjaxService<Record<string, unknown>, RawCalendarDayViewData>(
    "core_calendar_get_calendar_day_view",
    {
      year: options.year,
      month: options.month,
      day: options.day,
      courseid: courseId,
    },
  );

  return {
    year: data.date?.year ?? options.year,
    month: data.date?.mon ?? options.month,
    day: data.date?.mday ?? options.day,
    periodName: cleanInlineText(data.periodname),
    courseId: data.courseid ?? courseId,
    events: (data.events ?? []).map(normalizeCalendarEvent),
  };
}

/**
 * Fetches a single calendar event by ID via `core_calendar_get_calendar_event_by_id`.
 * Verifies the returned event ID matches the requested ID.
 */
export async function getCalendarEventById(
  client: Pttc1LmsClient,
  eventId: number,
): Promise<CalendarEvent> {
  const data = await client.callAjaxService<Record<string, unknown>, RawCalendarEventByIdData>(
    "core_calendar_get_calendar_event_by_id",
    { eventid: eventId },
  );

  if (!data.event || data.event.id !== eventId) {
    throw new Pttc1LmsApiError(
      `Calendar event ID mismatch: requested ${eventId}, received ${data.event?.id ?? "none"}`,
      { methodName: "core_calendar_get_calendar_event_by_id" },
    );
  }

  return normalizeCalendarEvent(data.event);
}

/**
 * Fetches one page of popup notifications via `message_popup_get_popup_notifications`.
 */
export async function getNotificationsPage(
  client: Pttc1LmsClient,
  options: GetNotificationsPageOptions = {},
): Promise<NotificationsPageResult> {
  const ctx = await client.bootstrapSession();
  const limit = options.limit ?? DEFAULT_NOTIFICATIONS_PAGE_SIZE;
  const offset = options.offset ?? 0;
  const userIdTo = options.userIdTo ?? ctx.userId;

  const data = await client.callAjaxService<Record<string, unknown>, RawPopupNotificationsData>(
    "message_popup_get_popup_notifications",
    {
      limit,
      offset,
      useridto: String(userIdTo),
    },
  );

  const notifications = (data.notifications ?? []).map(normalizeNotification);
  return {
    notifications,
    unreadCount: data.unreadcount ?? 0,
    offset,
    limit,
    hasMore: notifications.length >= limit,
  };
}

/**
 * Auto-paginates across all user notifications via `message_popup_get_popup_notifications`.
 */
export async function getAllNotifications(
  client: Pttc1LmsClient,
  options: GetAllNotificationsOptions = {},
): Promise<PaginatedNotificationsResult> {
  const pageSize = options.pageSize ?? DEFAULT_NOTIFICATIONS_PAGE_SIZE;
  const maxPages = options.maxPages ?? client.maxPages;

  const seenIds = new Set<number>();
  const allNotifications: NotificationItem[] = [];
  let offset = 0;
  let unreadCount = 0;
  let pagesFetched = 0;
  let duplicatesSkipped = 0;

  while (pagesFetched < maxPages) {
    const page = await getNotificationsPage(client, {
      limit: pageSize,
      offset,
      userIdTo: options.userIdTo,
    });
    pagesFetched++;
    unreadCount = page.unreadCount;

    let newOnPage = 0;
    for (const item of page.notifications) {
      if (seenIds.has(item.id)) {
        duplicatesSkipped++;
        continue;
      }
      seenIds.add(item.id);
      allNotifications.push(item);
      newOnPage++;
    }

    if (!page.hasMore || newOnPage === 0) {
      break;
    }
    offset += page.notifications.length;
  }

  return {
    notifications: allNotifications,
    unreadCount,
    pagesFetched,
    duplicatesSkipped,
  };
}

/**
 * Fetches the unread notification badge count via `message_popup_get_unread_popup_notification_count`.
 */
export async function getUnreadNotificationCount(
  client: Pttc1LmsClient,
  userIdTo?: number,
): Promise<number> {
  const ctx = await client.bootstrapSession();
  const targetUserId = userIdTo ?? ctx.userId;

  return client.callAjaxService<Record<string, unknown>, number>(
    "message_popup_get_unread_popup_notification_count",
    { useridto: targetUserId },
  );
}

/**
 * Fetches unread message and contact request badge counts via `theme_remui_get_msg_contact_list_count`.
 */
export async function getMessageContactCounts(
  client: Pttc1LmsClient,
): Promise<MessageContactCounts> {
  const raw = await client.callAjaxService<Record<string, unknown>, string>(
    "theme_remui_get_msg_contact_list_count",
    { userid: 1 },
  );

  let unreadMessageCount = 0;
  let contactRequestCount = 0;
  try {
    const parsed = JSON.parse(raw) as { showmsgcount?: string; showrequestcount?: string };
    const msgNum = Number.parseInt(cleanInlineText(parsed.showmsgcount), 10);
    const reqNum = Number.parseInt(cleanInlineText(parsed.showrequestcount), 10);
    if (Number.isFinite(msgNum)) unreadMessageCount = msgNum;
    if (Number.isFinite(reqNum)) contactRequestCount = reqNum;
  } catch {
    // Keep 0 defaults if badge HTML format changes.
  }

  return { unreadMessageCount, contactRequestCount };
}

/**
 * Fetches structured user profile info via `core_user_get_users_by_field`.
 * Verifies the returned user record matches the requested user ID.
 */
export async function getUserProfile(
  client: Pttc1LmsClient,
  userId?: number,
): Promise<UserProfile> {
  const ctx = await client.bootstrapSession();
  const targetUserId = userId ?? ctx.userId;

  const users = await client.callAjaxService<Record<string, unknown>, RawUserRecord[]>(
    "core_user_get_users_by_field",
    {
      field: "id",
      values: [String(targetUserId)],
    },
  );

  const matched = (users ?? []).find((u) => u.id === targetUserId);
  if (!matched) {
    throw new Pttc1LmsApiError(
      `User profile ID mismatch: requested user ${targetUserId}, received ${users?.[0]?.id ?? "none"}`,
      { methodName: "core_user_get_users_by_field" },
    );
  }

  return normalizeUserProfile(matched, ctx.timezone);
}

/**
 * Fetches the full authenticated user dashboard payload:
 * user profile, all paginated enrolled courses, upcoming events, paginated deadlines,
 * current month calendar events, paginated notifications, and message badge counts.
 */
export async function getDashboardData(
  client: Pttc1LmsClient,
  options: GetDashboardOptions = {},
): Promise<DashboardData> {
  const ctx = await client.bootstrapSession();
  const now = new Date();
  const calendarYear = options.calendarYear ?? now.getFullYear();
  const calendarMonth = options.calendarMonth ?? now.getMonth() + 1;
  const includeOverdue = options.includeOverdueDeadlines ?? true;
  const deadlinesFrom = includeOverdue ? 1 : Math.floor(now.getTime() / 1000);

  const userProfile = await getUserProfile(client, ctx.userId);
  const coursesResult = await getAllEnrolledCourses(client, {
    classification: options.coursesClassification ?? "all",
    sort: options.coursesSort ?? "fullname",
    pageSize: options.coursesPageSize ?? DEFAULT_COURSES_PAGE_SIZE,
  });
  const upcomingResult = await getUpcomingEvents(client, { courseId: 1, categoryId: 0 });
  const deadlinesResult = await getAllActionEvents(client, {
    timesortFrom: deadlinesFrom,
    pageSize: options.deadlinesPageSize ?? DEFAULT_ACTION_EVENTS_PAGE_SIZE,
  });
  const calendar = await getCalendarMonthlyView(client, {
    year: calendarYear,
    month: calendarMonth,
    courseId: 1,
  });
  const notificationsResult = await getAllNotifications(client, {
    pageSize: options.notificationsPageSize ?? DEFAULT_NOTIFICATIONS_PAGE_SIZE,
    userIdTo: ctx.userId,
  });
  const messageCounts = await getMessageContactCounts(client);

  return {
    fetchedAt: now.toISOString(),
    siteUrl: ctx.wwwroot,
    userProfile,
    courses: coursesResult.courses,
    upcomingEvents: upcomingResult.events,
    deadlines: deadlinesResult.events,
    calendar,
    notifications: {
      unreadCount: notificationsResult.unreadCount,
      items: notificationsResult.notifications,
    },
    messageCounts,
    summary: {
      totalCourses: coursesResult.totalFetched,
      upcomingEventsCount: upcomingResult.events.length,
      totalDeadlines: deadlinesResult.events.length,
      upcomingDeadlinesCount: deadlinesResult.upcomingCount,
      overdueDeadlinesCount: deadlinesResult.overdueCount,
      calendarMonthEventsCount: calendar.events.length,
      notificationsCount: notificationsResult.notifications.length,
      unreadNotificationsCount: notificationsResult.unreadCount,
    },
  };
}

// ============================================================================
// Main CLI Entrypoint
// ============================================================================

async function main(): Promise<void> {
  const client = new Pttc1LmsClient();
  console.error("[pttc1-lms] Bootstrapping session and fetching dashboard data...");

  const dashboard = await client.getDashboardData();

  console.error(
    `[pttc1-lms] Done: ${dashboard.summary.totalCourses} courses, ` +
      `${dashboard.summary.upcomingEventsCount} upcoming events, ` +
      `${dashboard.summary.totalDeadlines} deadlines ` +
      `(${dashboard.summary.upcomingDeadlinesCount} upcoming / ${dashboard.summary.overdueDeadlinesCount} overdue), ` +
      `${dashboard.summary.calendarMonthEventsCount} calendar events (${dashboard.calendar.periodName}), ` +
      `${dashboard.summary.notificationsCount} notifications (${dashboard.summary.unreadNotificationsCount} unread).`,
  );

  // Print pure JSON to stdout for programmatic consumption.
  process.stdout.write(`${JSON.stringify(dashboard, null, 2)}\n`);
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[pttc1-lms] Fatal error: ${message}`);
    process.exit(1);
  });
}
