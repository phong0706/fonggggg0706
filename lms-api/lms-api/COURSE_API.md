# PTTC1 Moodle LMS Course API Client

Typed ESM TypeScript client for the private HTTP APIs of the PTTC1 Moodle LMS (`https://lms.pttc1.edu.vn`, Moodle with `theme_remui` and `mod_videotime`), covering:

1. **Enrolled courses & detailed course content** — sections, topics, activities, modules, downloadable resources, and per-activity completion state.
2. **Video lecture playback** — `mod_videotime` activity metadata, Vimeo oEmbed metadata, and Vimeo adaptive streaming manifests (DASH `playlist.json`, HLS `playlist.m3u8`, and stream quality ladders).
3. **Video watch progress & activity completion tracking** — read-only course/activity completion status, VideoTime completion rules, and explicitly guarded (`allowWrite: true`) VideoTime view/Pro watch-progress and manual-completion mutation methods.
4. **Forums, discussions, posts, and comments** — course forum listing, paginated discussion listing, threaded discussion posts/replies, user post queries, and explicitly guarded reply/subscription/favourite/chat-comment mutation methods.

## Requirements

- Node.js 18+ (uses native `fetch`; zero runtime npm dependencies)
- TypeScript + `tsx` (installed via `npm install`)

## Setup & Authentication

Authentication uses the Moodle session cookie (`MoodleSession`) stored in a sibling `.env` file. The client dynamically fetches and caches the per-session CSRF token (`sesskey`) from `M.cfg.sesskey` on `/my/courses.php` and refreshes it once automatically if Moodle returns `invalidsesskey`.

```env
# .env (see .env.example)
PTTC1_LMS_MOODLE_SESSION=your_moodle_session_cookie_here
PTTC1_LMS_MOODLE_ID1=your_moodle_id1_cookie_here
```

- Values in `.env` take precedence; process environment variables only fill in names not set in `.env`.
- `PTTC1_LMS_MOODLE_ID1` is optional.
- When the Moodle session expires (redirect to `/login/index.php` or `servicerequireslogin`), the client stops with a clear error message and non-zero exit code.

## Quick Start

```bash
npm install
npx tsx api_client.ts
```

By default, running `npx tsx api_client.ts` performs strictly read-only requests, logs human-readable progress to `stderr`, and outputs a single JSON object to `stdout`.

### CLI Options

```bash
# Inspect a specific enrolled course ID
npx tsx api_client.ts --course 21321

# Inspect a specific forum cmId or video cmId
npx tsx api_client.ts --course 21321 --forum 50659 --video 50658

# Resolve Vimeo oEmbed + DASH/HLS manifests for every video in the course
npx tsx api_client.ts --course 21321 --all-manifests
```

### Programmatic Usage

```ts
import {
  Pttc1LmsClient,
  getCourseState,
  getVideoLecturePlayback,
  getForumDiscussions,
  getDiscussionPosts,
} from "./api_client.ts";

const client = new Pttc1LmsClient({
  requestDelayMs: 250,
  allowWrite: false, // read-only by default
});

// 1. Detailed course content & completion state
const state = await getCourseState(client, 21321);
console.error(state.completionSummary);

// 2. Video lecture metadata + Vimeo oEmbed + DASH/HLS manifests
const video = await getVideoLecturePlayback(client, 50658);
console.error(video.playback?.hls?.avcManifestUrl);

// 3. Forum discussions (all pages) and threaded posts
const discussions = await getForumDiscussions(client, 50659);
if (discussions.discussions.length > 0) {
  const thread = await getDiscussionPosts(
    client,
    discussions.discussions[0].discussionId
  );
  console.error(thread.posts.length);
}
```

## Discovered Endpoints

All Moodle AJAX calls go to:
`POST https://lms.pttc1.edu.vn/lib/ajax/service.php?sesskey={sesskey}&info={methodname}`
with JSON body `[{"index": 0, "methodname": "...", "args": { ... }}]`.

### 1. Course Content & Completion State (Read-Only, Live-Verified)

| Method / Endpoint | Client Method | Purpose |
| --- | --- | --- |
| `GET /my/courses.php` | `refreshSesskey()` | Extracts `M.cfg.sesskey` from inline Moodle config |
| `POST /lib/ajax/service.php` (`theme_remui_get_myoverviewcourses`) | `getEnrolledCourses()` | Lists enrolled courses with instructor, progress %, and `activitydata` |
| `POST /lib/ajax/service.php` (`core_course_get_enrolled_courses_by_timeline_classification`) | `getEnrolledCoursesByTimeline()` | Core Moodle enrolled-courses listing (`all`, `inprogress`, `past`, etc.) |
| `POST /lib/ajax/service.php` (`core_courseformat_get_state`) | `getCourseState(courseId)` | Full sections, topics, course modules (`cm`), URLs, `istrackeduser`, `completionstate`, `isoverallcomplete` |
| `POST /lib/ajax/service.php` (`core_course_get_module`) | `getModuleHtml(cmId)` | Rendered HTML card for a single course module |
| `GET /mod/resource/view.php?id={cmId}` | `getResourceFiles(cmId, "resource")` | Resolves `pluginfile.php` PDF/file URLs and completion requirements |
| `GET /mod/folder/view.php?id={cmId}` | `getResourceFiles(cmId, "folder")` | Resolves downloadable file links inside a folder module |

> **Note:** Moodle mobile/external-only webservice functions (`core_course_get_contents`, `core_completion_get_activities_completion_status`, `mod_forum_get_forums_by_courses`, `mod_forum_get_forum_discussions`, `core_comment_get_comments`) return `servicenotavailable` on `/lib/ajax/service.php` on this instance.

### 2. Video Lecture Playback (Read-Only, Live-Verified)

| Method / Endpoint | Client Method | Purpose |
| --- | --- | --- |
| `POST /lib/ajax/service.php` (`mod_videotime_get_videotime`) | `getVideoTimeActivity(cmId)` | Returns `vimeo_url`, player flags, and VideoTime completion rules |
| `GET https://vimeo.com/api/oembed.json?url={vimeo_url}` | `getVimeoOEmbed(vimeoUrl)` | Returns Vimeo `video_id`, `duration`, `thumbnail_url`, and embed `iframeSrc` (requires `Referer: https://lms.pttc1.edu.vn/`) |
| `GET https://player.vimeo.com/video/{id}?h={hash}&app_id=122963` | `getVimeoPlaybackConfig(iframeSrc)` | Extracts `window.playerConfig` containing DASH (`playlist.json`) and HLS (`playlist.m3u8`) CDN URLs and stream qualities (`240p`–`1080p`) |
| `GET {dash.avcManifestUrl}` | `getDashPlaylist(url)` | Fetches full Vimeo DASH `playlist.json` track and segment manifest |

> **H5P / SCORM note:** Across the enrolled courses inspected on this LMS (`forum`, `assign`, `folder`, `resource`, `videotime`, `quiz`), no H5P or SCORM activities were present. All video lectures use `mod_videotime` backed by domain-restricted Vimeo embeds (the Moodle bundle also includes `videotimeplugin_videojs` for HTML5/YouTube sources if configured on another course).

### 3. Video Watch Progress & Completion Tracking

Read-only progress comes from `core_courseformat_get_state` (`completionstate`, `isoverallcomplete`), `theme_remui_get_myoverviewcourses` (`progress`, `activitydata`), `mod_videotime_get_videotime` (`completion_on_view_time`, `completion_on_finish`, `completion_on_percent`, `completion_on_percent_value`), and `videotimeplugin_pro_get_next_activity_button_data`.

The following **write/mutation endpoints** were discovered from live browser playback traffic (`mod_videotime_view_videotime`) and the site's `mod_videotime/videotime` and `core_course/repository` AMD bundles. All require `{ allowWrite: true }` and were **not replayed live** during verification so user progress was never altered:

| Moodle AJAX Method | Args | Client Method |
| --- | --- | --- |
| `mod_videotime_view_videotime` | `{ cmid }` | `markVideoTimeViewed(cmId)` |
| `videotimeplugin_pro_get_new_session` | `{ cmid }` | `createVideoTimeProSession(cmId)` |
| `videotimeplugin_pro_record_watch_time` | `{ session_id, time }` | `recordVideoTimeProWatchTime(sessionId, seconds)` |
| `videotimeplugin_pro_set_percent` | `{ session_id, percent }` | `setVideoTimeProPercent(sessionId, percent)` |
| `videotimeplugin_pro_set_session_current_time` | `{ session_id, current_time }` | `setVideoTimeProCurrentTime(sessionId, currentTime)` |
| `videotimeplugin_pro_set_session_state` | `{ session_id, state }` | `setVideoTimeProSessionState(sessionId, state)` |
| `core_completion_update_activity_completion_status_manually` | `{ cmid, completed }` | `updateManualActivityCompletion(cmId, completed)` |

### 4. Forums, Discussions, Posts & Comments

| Method / Endpoint | Client Method | Mode | Purpose |
| --- | --- | --- | --- |
| `core_courseformat_get_state` (filtered to `module === "forum"`) | `getCourseForums(courseId)` | Read-only (tested) | Lists all forums in a course |
| `GET /mod/forum/view.php?id={cmId}&p={page}` | `getForumDiscussions(cmId)` | Read-only (tested) | Paginated forum discussions table (`discussionId`, `forumId`, `subject`, `authorName`, timestamps, `replyCount`, `isLocked`, `isFavourited`, `isSubscribed`) |
| `POST /lib/ajax/service.php` (`mod_forum_get_discussion_posts`) | `getDiscussionPosts(discussionId)` | Read-only (tested) | Full threaded posts/replies, HTML + plain text, author, timestamps, attachments, capabilities |
| `POST /lib/ajax/service.php` (`mod_forum_get_discussion_posts_by_userid`) | `getDiscussionPostsByUser(userId, cmId)` | Read-only (tested) | Lists a user's posts within a forum |
| `mod_forum_add_discussion_post` | `addDiscussionPost(...)` | Write (`allowWrite`, untested live) | Posts a reply to a forum post |
| `mod_forum_set_subscription_state` | `setDiscussionSubscription(...)` | Write (`allowWrite`, untested live) | Subscribes/unsubscribes from a discussion |
| `mod_forum_toggle_favourite_state` | `setDiscussionFavourite(...)` | Write (`allowWrite`, untested live) | Stars/unstars a discussion |
| `videotimetab_chat_add_comments` / `videotimetab_chat_delete_comments` | `addVideoTimeChatComment(...)` / `deleteVideoTimeChatComments(...)` | Write (`allowWrite`, untested live) | Adds/deletes VideoTime Chat tab comments |
| `core_comment_delete_comments` | `deleteComments(...)` | Write (`allowWrite`, untested live) | Deletes Moodle core comments |

## Untested Endpoints

To avoid modifying user progress, completion states, subscriptions, or forum threads, none of the 13 mutating endpoints (`markVideoTimeViewed`, `createVideoTimeProSession`, `recordVideoTimeProWatchTime`, `setVideoTimeProPercent`, `setVideoTimeProCurrentTime`, `setVideoTimeProSessionState`, `updateManualActivityCompletion`, `addDiscussionPost`, `setDiscussionSubscription`, `setDiscussionFavourite`, `addVideoTimeChatComment`, `deleteVideoTimeChatComments`, `deleteComments`) were executed live against the server. Their read-only guards (`allowWrite: false`) were verified offline, and their method names and argument schemas were extracted directly from the live Moodle AMD bundles (`mod_videotime/videotime`, `core_course/repository`, `mod_forum/repository`, `videotimetab_chat/comment`, `core_comment/repository`) and browser network capture (`mod_videotime_view_videotime`).

## Permission and limits

- **Permission**: Reads data from the user's own authenticated Moodle LMS account on `https://lms.pttc1.edu.vn` via internal web endpoints plus referer-scoped Vimeo player endpoints for embedded course videos; site owner or institutional written permission is to confirm before you run it.
- **Terms and robots.txt**: `https://lms.pttc1.edu.vn/robots.txt` returned HTTP 404 (none) on 2027-01-01 with no crawl-delay; footer links for terms and privacy point to placeholder `#` anchors with no terms document URL found; Vimeo's terms and `robots.txt` were not read — the user must read and follow applicable institutional and third-party terms.
- **Pace**: Waits `requestDelayMs` (`250` ms by default) between requests, times out after `requestTimeoutMs` (`20000` ms), and caps forum pagination at `maxPages` (`20` pages) per call, configurable via `Pttc1LmsClientOptions` in `api_client.ts`; there is no global request-count cap across custom caller loops.
- **When it stops**: Stops immediately with an error on HTTP 401/403 or expired Moodle sessions; retries `invalidsesskey` once after refreshing `sesskey`; on HTTP 429, honors `Retry-After` up to `maxRetryAfterMs` (`60000` ms) for at most 2 retries before stopping.
- **How it presents itself**: Sends `User-Agent: api-client/1.0` by default (configurable via `userAgent`), with no personal, company, or contact information.
- **What it changes**: Read-only by default (`allowWrite: false`); 13 mutating methods (video view/Pro progress updates, manual completion toggle, forum reply/subscription/favourite, and comment mutations) throw unless `{ allowWrite: true }` is explicitly passed, and passive `GET /mod/resource/view.php` / `GET /mod/folder/view.php` calls should only be made on already-completed activities if view-completion side effects are unwanted.
- **Personal data**: Returns course participant and instructor names, Moodle user IDs, profile/avatar URLs, and forum post contents authored by users; retention period is to be decided by the user.
