# PTTC1 LMS Dashboard API Client (TypeScript)

Strongly typed ESM TypeScript client for fetching an authenticated user's dashboard data from the PTTC1 Moodle LMS (`https://lms.pttc1.edu.vn/my/`): enrolled courses, upcoming events, assignment deadlines, monthly/daily calendar events, notifications, message badge counts, and user profile information.

## Discovered Endpoints

All authenticated API calls use Moodle's AJAX JSON-RPC endpoint (`POST /lib/ajax/service.php?sesskey=<sesskey>&info=<methodname>`) with a `MoodleSession` cookie. The short-lived `sesskey` CSRF token and user ID are bootstrapped automatically via `GET /my/`.

| Function / Method | Endpoint / Moodle Method | Pagination | Purpose |
| --- | --- | --- | --- |
| `bootstrapSession()` | `GET /my/` | — | Extracts `sesskey`, `userId`, `usertimezone`, and `language` from Moodle `M.cfg` and page markup |
| `getEnrolledCoursesPage()` / `getAllEnrolledCourses()` | `theme_remui_get_myoverviewcourses` | Offset (`offset`, `limit`, `nextoffset`) | Enrolled courses with `id`, `fullname`, `shortname`, `progress`, `category`, `url`, `instructor`, and activity completion summary |
| `getEnrolledCoursesStandardPage()` | `core_course_get_enrolled_courses_by_timeline_classification` | Offset (`offset`, `limit`, `nextoffset`) | Standard Moodle core enrolled-courses endpoint (without RemUI instructor/activity fields) |
| `getUpcomingEvents()` | `core_calendar_get_calendar_upcoming_view` | None | Upcoming events shown in the dashboard "Upcoming events" block |
| `getActionEventsPage()` / `getAllActionEvents()` | `core_calendar_get_action_events_by_timesort` | Cursor (`aftereventid`, `limitnum`) | Actionable assignment deadlines (upcoming and overdue) |
| `getCalendarMonthlyView()` / `getCalendarEventsRange()` | `core_calendar_get_calendar_monthly_view` | Month navigation (`year`, `month`) | Full monthly calendar events (and multi-month range helper) |
| `getCalendarDayView()` | `core_calendar_get_calendar_day_view` | Date (`year`, `month`, `day`) | Calendar events for a specific day |
| `getCalendarEventById()` | `core_calendar_get_calendar_event_by_id` | None | Single calendar event details (verifies returned `id`) |
| `getNotificationsPage()` / `getAllNotifications()` | `message_popup_get_popup_notifications` | Offset (`offset`, `limit`) | Popup notifications and unread count |
| `getUnreadNotificationCount()` | `message_popup_get_unread_popup_notification_count` | None | Unread notification badge count |
| `getMessageContactCounts()` | `theme_remui_get_msg_contact_list_count` | None | Unread message and contact request badge counts |
| `getUserProfile()` | `core_user_get_users_by_field` | None | Structured user profile metadata and custom profile fields |
| `getDashboardData()` | Composite | Auto-paginates all lists | Fetches profile, all enrolled courses, upcoming events, deadlines, current month calendar, notifications, and message counts |

## Setup & Authentication

The client reads session credentials from a `.env` file in the same directory as `api_client.ts` (falling back to process environment variables only for names not set in `.env`):

```env
LMS_PTTC1_MOODLE_SESSION=your_moodle_session_cookie_here
LMS_PTTC1_MOODLE_ID=your_moodle_id_cookie_here
```

- `LMS_PTTC1_MOODLE_SESSION` (required): Value of the `MoodleSession` cookie from an active authenticated browser session.
- `LMS_PTTC1_MOODLE_ID` (optional): Value of the `MOODLEID1_` cookie.
- **Automatic `sesskey` refresh & cookie rotation**: The client fetches `sesskey` dynamically from `GET /my/`. If Moodle returns `invalidsesskey`, the client re-bootstraps `sesskey` once and retries the read-only request. If the server rotates `MoodleSession` via `Set-Cookie`, the client updates `.env` in place. When the session cookie itself expires (`servicerequireslogin` or redirect to `/login/index.php`), the client throws `Pttc1LmsAuthError` and exits non-zero.

## Quick Start

```bash
npm install
npx tsx api_client.ts
```

When invoked directly, `api_client.ts` prints the complete `DashboardData` object as JSON on `stdout` and concise progress/summary lines on `stderr`.

To run strict TypeScript type-checking:

```bash
npm run typecheck
```

## Programmatic Usage

```ts
import {
  Pttc1LmsClient,
  getAllEnrolledCourses,
  getAllActionEvents,
  getCalendarEventsRange,
  getAllNotifications,
  getUserProfile,
} from "./api_client.js";

const client = new Pttc1LmsClient({
  requestDelayMs: 250,
  maxPages: 50,
});

// 1. Complete dashboard payload
const dashboard = await client.getDashboardData();

// 2. Enrolled courses filtered by classification ("all" | "inprogress" | "past" | "future")
const inProgress = await getAllEnrolledCourses(client, {
  classification: "inprogress",
  sort: "fullname",
  pageSize: 24,
});

// 3. Paginated deadlines (set timesortFrom to Math.floor(Date.now() / 1000) for future only)
const deadlines = await getAllActionEvents(client, {
  timesortFrom: 1,
  pageSize: 20,
});

// 4. Multi-month calendar range (e.g., 3 months starting December 2026)
const calendarMonths = await getCalendarEventsRange(client, 2026, 12, 3);

// 5. All notifications & user profile
const notifications = await getAllNotifications(client, { pageSize: 20 });
const profile = await getUserProfile(client);
```

## Field Notes & Caveats

- **`courses[].progress`**: Set to `null` when Moodle reports `hasprogress: false` (e.g., exam courses with no trackable activities), rather than returning a misleading `0`.
- **`courses[].courseImage`**: Keeps real HTTP(S) image URLs and sets Moodle's auto-generated inline `data:image/svg+xml` placeholders to `null`.
- **`courses[].instructor`**: Parsed from the JSON-encoded string returned in RemUI's `instructor` key; `null` when empty.
- **HTML & entities**: HTML tags are stripped from `summary`, event `description`, and `formattedTime`, and HTML entities (such as `&amp;` in course shortnames) are decoded to plain text.
- **Action events cursor pagination**: Moodle ignores `aftereventid` if `timesortfrom` is `0` or omitted, so `getActionEventsPage()` enforces `timesortfrom >= 1`.
- **`userProfile.timezone`**: Moodle stores `"99"` when the user inherits the site's default timezone; the client resolves `"99"` using `M.cfg.usertimezone` extracted from `/my/`.
- **Session lifetime**: `MoodleSession` expires server-side after inactivity; re-authenticating in a browser and updating `LMS_PTTC1_MOODLE_SESSION` in `.env` is required once the session expires. No login credentials are stored or replayed.

## Permission and limits

- **Permission**: Reads the authenticated user's own account dashboard, enrolled courses, calendar/deadlines, notifications, and profile via Moodle's authenticated web AJAX endpoints (`https://lms.pttc1.edu.vn/my/` and `/lib/ajax/service.php`); whether the user owns the site or has its written permission is to confirm before you run it.
- **Terms and robots.txt**: `https://lms.pttc1.edu.vn/robots.txt` returned HTTP 404 (no `robots.txt` present) when checked on 2027-01-01; footer links labeled privacy policy and terms point only to `#` (no terms document URL was found or read).
- **Pace**: Waits `250` ms between consecutive requests (`DEFAULT_REQUEST_DELAY_MS` / `requestDelayMs`) and caps each paginated helper at `50` pages (`DEFAULT_MAX_PAGES` / `maxPages`, changeable via `Pttc1LmsClientConfig` or per-call options); one default `getDashboardData()` run makes ~8–10 requests depending on page counts.
- **When it stops**: Stops immediately with `Pttc1LmsAuthError` (non-zero exit) on HTTP 401, HTTP 403, `servicerequireslogin`, or redirect to `/login/index.php`; refreshes `sesskey` once on `invalidsesskey`; on HTTP 429, waits as long as `Retry-After` requests (or exponential backoff up to 60s when absent) for up to 3 retries (`maxRetries`) before failing.
- **How it presents itself**: Sends `User-Agent: api-client/1.0` by default (configurable via `Pttc1LmsClientConfig.userAgent`).
- **What it changes**: It only reads.
- **Personal data**: Returns user profile details (user ID, username, full name, email address, city, country, department, address, access timestamps, avatar URL, and custom profile fields), enrolled course instructor names and profile links, and any personal details inside notifications or calendar events; how long to keep them is to be decided.
