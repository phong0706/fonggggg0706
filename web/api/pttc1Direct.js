// Pure Node 22 ESM direct serverless handlers for PTTC1 Moodle LMS on Vercel
// Zero external dependencies, zero Render cold-start, strict PII masking & Chrome stealth UA.

const DEFAULT_PTTC1_BASE_URL = "https://lms.pttc1.edu.vn";
const STEALTH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function decodeEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function stripHtml(html) {
  return decodeEntities(String(html || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function maskFullName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Người dùng ẩn danh";
  return parts
    .map((p) => (p.length <= 2 ? `${p[0]}*` : `${p.slice(0, 2)}${"*".repeat(Math.min(4, p.length - 2))}`))
    .join(" ");
}

function maskUsername(username) {
  if (!username) return null;
  const s = String(username).trim();
  if (s.length <= 4) return `${s[0] || "*"}***`;
  return `${s.slice(0, 3)}${"*".repeat(Math.max(3, s.length - 5))}${s.slice(-2)}`;
}

function parseCookieInput(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return { moodleSession: "" };
  const sMatch = trimmed.match(/(?:^|[;\s])MoodleSession=([^;\s]+)/i);
  const idMatch = trimmed.match(/(?:^|[;\s])MOODLEID1_=([^;\s]+)/i);
  if (sMatch) {
    return { moodleSession: sMatch[1].trim(), moodleId: idMatch ? idMatch[1].trim() : "" };
  }
  return { moodleSession: trimmed, moodleId: "" };
}

function getHeader(req, name) {
  const v = req.headers?.[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] || "";
  return typeof v === "string" ? v : "";
}

function resolveAuth(req, bodyObj = {}) {
  const rawSession = bodyObj.moodleSession || getHeader(req, "x-pttc1-moodle-session");
  const parsed = parseCookieInput(rawSession);
  const moodleId = String(bodyObj.moodleId || getHeader(req, "x-pttc1-moodle-id") || parsed.moodleId || "").trim();
  const baseUrl = String(bodyObj.baseUrl || getHeader(req, "x-pttc1-base-url") || DEFAULT_PTTC1_BASE_URL)
    .trim()
    .replace(/\/+$/, "") || DEFAULT_PTTC1_BASE_URL;
  return { moodleSession: parsed.moodleSession, moodleId, baseUrl };
}

function cookieHeader(auth) {
  return auth.moodleId
    ? `MoodleSession=${auth.moodleSession}; MOODLEID1_=${auth.moodleId}`
    : `MoodleSession=${auth.moodleSession}`;
}

async function fetchSesskey(auth) {
  const res = await fetch(`${auth.baseUrl}/my/courses.php`, {
    headers: {
      Cookie: cookieHeader(auth),
      "User-Agent": STEALTH_UA,
      "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
    },
    redirect: "manual",
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location") || "";
    if (loc.includes("/login/")) {
      throw new Error("Phiên MoodleSession đã hết hạn. Vui lòng đăng nhập lại.");
    }
  }
  if (!res.ok) throw new Error(`Không thể kết nối Moodle (HTTP ${res.status}).`);
  const html = await res.text();
  if (html.includes('id="login"') && !html.includes('"sesskey"')) {
    throw new Error("Phiên MoodleSession không hợp lệ hoặc đã hết hạn.");
  }
  const sesskey = html.match(/"sesskey"\s*:\s*"([^"]+)"/)?.[1] || "";
  const userId = Number(html.match(/data-userid="(\d+)"/)?.[1] || html.match(/"userId"\s*:\s*(\d+)/)?.[1] || 0);
  if (!sesskey) throw new Error("Không trích xuất được sesskey từ Moodle.");
  return { sesskey, userId };
}

async function callMoodleAjax(auth, sesskey, methodname, args) {
  const url = `${auth.baseUrl}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${encodeURIComponent(methodname)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
      Cookie: cookieHeader(auth),
      "User-Agent": STEALTH_UA,
      Origin: auth.baseUrl,
      Referer: `${auth.baseUrl}/my/courses.php`,
    },
    body: JSON.stringify([{ index: 0, methodname, args }]),
  });
  if (!res.ok) throw new Error(`Moodle AJAX HTTP ${res.status}`);
  const raw = await res.json();
  const item = Array.isArray(raw) ? raw[0] : raw;
  if (!item) throw new Error("Phản hồi Moodle trống.");
  if (item.error) {
    throw new Error(item.exception?.message || item.exception?.errorcode || "Lỗi Moodle AJAX");
  }
  return item.data;
}

async function fetchMaskedProfile(auth) {
  const { sesskey, userId } = await fetchSesskey(auth);
  if (!userId) {
    return { maskedName: "Đã xác thực", maskedUsername: null, authenticated: true };
  }
  const users = await callMoodleAjax(auth, sesskey, "core_user_get_users_by_field", {
    field: "id",
    values: [String(userId)],
  });
  const u = Array.isArray(users) ? users[0] : null;
  return {
    maskedName: maskFullName(u?.fullname || "Người dùng"),
    maskedUsername: maskUsername(u?.username || null),
    authenticated: true,
  };
}

function parseBodyJson(bodyBuffer) {
  if (!bodyBuffer || bodyBuffer.length === 0) return {};
  try {
    return JSON.parse(bodyBuffer.toString("utf-8"));
  } catch {
    return {};
  }
}

export async function handleDirectPttc1Route(normalizedSubPath, req, bodyBuffer, parsedUrl, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Referrer-Policy", "no-referrer");

  // 1. POST /api/pttc1/login
  if (req.method === "POST" && normalizedSubPath === "pttc1/login") {
    const body = parseBodyJson(bodyBuffer);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const baseUrl = String(body.baseUrl || DEFAULT_PTTC1_BASE_URL).trim().replace(/\/+$/, "") || DEFAULT_PTTC1_BASE_URL;

    if (!username || !password) {
      res.status(400).json({ ok: false, error: "Vui lòng nhập đầy đủ tài khoản và mật khẩu." });
      return true;
    }

    try {
      const loginUrl = `${baseUrl}/login/index.php`;
      const r1 = await fetch(loginUrl, {
        redirect: "manual",
        headers: { "User-Agent": STEALTH_UA },
      });
      let moodleSession = "";
      const sc1 = typeof r1.headers.getSetCookie === "function" ? r1.headers.getSetCookie() : [];
      for (const sc of sc1) {
        const m = sc.match(/MoodleSession=([^;]+)/);
        if (m) moodleSession = m[1];
      }
      const html1 = await r1.text();
      const logintoken = html1.match(/name="logintoken"\s+value="([^"]+)"/)?.[1] || "";
      if (!moodleSession || !logintoken) {
        throw new Error("Không lấy được logintoken từ trang đăng nhập Moodle.");
      }

      const r2 = await fetch(loginUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: `MoodleSession=${moodleSession}`,
          Referer: loginUrl,
          Origin: baseUrl,
          "User-Agent": STEALTH_UA,
        },
        body: new URLSearchParams({ anchor: "", logintoken, username, password }).toString(),
        redirect: "manual",
      });
      const sc2 = typeof r2.headers.getSetCookie === "function" ? r2.headers.getSetCookie() : [];
      for (const sc of sc2) {
        const m = sc.match(/MoodleSession=([^;]+)/);
        if (m) moodleSession = m[1];
      }
      const loc = r2.headers.get("location") || "";
      if (!(r2.status >= 300 && r2.status < 400 && loc && (loc.includes("testsession=") || !loc.includes("/login/index.php")))) {
        const html2 = await r2.text();
        const errMatch = html2.match(/alert-danger[^>]*>([\s\S]*?)<\/div>/);
        const errMsg = errMatch ? stripHtml(errMatch[1]) : "Sai tài khoản hoặc mật khẩu Moodle.";
        res.status(401).json({ ok: false, error: errMsg });
        return true;
      }

      // Follow testsession redirect directly to /my/courses.php (saves 2 full HTTP round-trips!)
      const r3 = await fetch(loc, {
        headers: {
          Cookie: `MoodleSession=${moodleSession}`,
          "User-Agent": STEALTH_UA,
          "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        redirect: "follow",
      });
      const sc3 = typeof r3.headers.getSetCookie === "function" ? r3.headers.getSetCookie() : [];
      for (const sc of sc3) {
        const m = sc.match(/MoodleSession=([^;]+)/);
        if (m) moodleSession = m[1];
      }
      const html3 = r3.ok ? await r3.text() : "";
      const extractedName =
        stripHtml(html3.match(/class="[^"]*usertext[^"]*"[^>]*>([\s\S]*?)<\/span>/i)?.[1] || "") ||
        username;

      const profile = {
        maskedName: maskFullName(extractedName),
        maskedUsername: maskUsername(username),
        authenticated: true,
      };
      res.status(200).json({ ok: true, moodleSession, profile });
      return true;
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // 2. POST /api/pttc1/verify
  if (req.method === "POST" && normalizedSubPath === "pttc1/verify") {
    const body = parseBodyJson(bodyBuffer);
    const auth = resolveAuth(req, body);
    if (!auth.moodleSession) {
      res.status(401).json({ ok: false, error: "Thiếu MoodleSession token." });
      return true;
    }
    try {
      const profile = await fetchMaskedProfile(auth);
      res.status(200).json({ ok: true, profile });
      return true;
    } catch (err) {
      res.status(401).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // 3. GET /api/pttc1/courses
  if (req.method === "GET" && normalizedSubPath === "pttc1/courses") {
    const auth = resolveAuth(req);
    if (!auth.moodleSession) {
      res.status(401).json({ ok: false, error: "Thiếu MoodleSession token." });
      return true;
    }
    const classification = parsedUrl.searchParams.get("classification") || "all";
    try {
      const { sesskey } = await fetchSesskey(auth);
      const data = await callMoodleAjax(auth, sesskey, "theme_remui_get_myoverviewcourses", {
        offset: 0,
        limit: 100,
        classification,
        sort: "fullname",
        customfieldname: "",
        customfieldvalue: "",
      });
      const courses = (data.courses || []).map((c) => {
        let instructor = null;
        if (c.instructor) {
          try { instructor = JSON.parse(c.instructor); } catch {}
        }
        const m = String(c.activitydata || "").match(/(\d+)\s+(?:trong|of|\/)\s+(\d+)/i);
        return {
          id: Number(c.id),
          fullname: decodeEntities(c.fullname || "").trim(),
          shortname: decodeEntities(c.shortname || "").trim(),
          summary: stripHtml(c.summary || ""),
          viewUrl: c.viewurl,
          courseImageUrl: c.courseimage,
          progressPercent: c.hasprogress ? Number(c.progress ?? 0) : null,
          hasProgress: Boolean(c.hasprogress),
          isFavourite: Boolean(c.isfavourite),
          category: decodeEntities(c.coursecategory || "").trim(),
          instructor,
          activityProgressText: c.activitydata?.trim() || null,
          completedActivities: m ? Number(m[1]) : null,
          totalActivities: m ? Number(m[2]) : null,
        };
      });
      res.status(200).json({ ok: true, classification, courses });
      return true;
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // 4. GET /api/pttc1/courses/:courseId/state
  const stateMatch = normalizedSubPath.match(/^pttc1\/courses\/(\d+)\/state$/);
  if (req.method === "GET" && stateMatch) {
    const auth = resolveAuth(req);
    const courseId = Number(stateMatch[1]);
    if (!auth.moodleSession) {
      res.status(401).json({ ok: false, error: "Thiếu MoodleSession token." });
      return true;
    }
    try {
      const { sesskey } = await fetchSesskey(auth);
      const rawJson = await callMoodleAjax(auth, sesskey, "core_courseformat_get_state", {
        courseid: courseId,
      });
      const parsed = JSON.parse(rawJson);
      const modules = (parsed.cm || []).map((cm) => ({
        id: Number(cm.id),
        name: decodeEntities(String(cm.name || "")).trim(),
        visible: Boolean(cm.visible),
        sectionId: Number(cm.sectionid),
        sectionNumber: Number(cm.sectionnumber ?? 0),
        userVisible: Boolean(cm.uservisible),
        hasRestrictions: Boolean(cm.hascmrestrictions),
        modNameLocalized: decodeEntities(String(cm.modname || "")).trim(),
        module: String(cm.module || ""),
        url: cm.url ? String(cm.url) : null,
        isTrackedUser: Boolean(cm.istrackeduser),
        completionState: Number(cm.completionstate ?? 0),
        isOverallComplete: Boolean(cm.isoverallcomplete),
      }));
      const cmMap = new Map(modules.map((m) => [m.id, m]));
      const sections = (parsed.section || []).map((s) => {
        const cmList = (s.cmlist || []).map(Number);
        return {
          id: Number(s.id),
          section: Number(s.section ?? 0),
          number: Number(s.number ?? 0),
          title: decodeEntities(String(s.title || "")).trim(),
          visible: Boolean(s.visible),
          sectionUrl: String(s.sectionurl || ""),
          hasRestrictions: Boolean(s.hasrestrictions),
          modules: cmList.map((id) => cmMap.get(id)).filter(Boolean),
        };
      });
      const moduleCountsByType = {};
      let trackedModules = 0;
      let completedModules = 0;
      for (const m of modules) {
        moduleCountsByType[m.module] = (moduleCountsByType[m.module] || 0) + 1;
        if (m.isTrackedUser) {
          trackedModules += 1;
          if (m.isOverallComplete) completedModules += 1;
        }
      }
      res.status(200).json({
        ok: true,
        state: {
          course: {
            id: Number(parsed.course.id),
            numsections: Number(parsed.course.numsections ?? 0),
            baseurl: String(parsed.course.baseurl || ""),
          },
          sections,
          modules,
          completionSummary: {
            courseId,
            totalSections: sections.length,
            totalModules: modules.length,
            trackedModules,
            completedModules,
            incompleteModules: trackedModules - completedModules,
            completionPercent: trackedModules > 0 ? Math.floor((completedModules / trackedModules) * 100) : 0,
            moduleCountsByType,
          },
        },
      });
      return true;
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  // 5. POST /api/pttc1/courses/:courseId/manual-toggle
  const toggleMatch = normalizedSubPath.match(/^pttc1\/courses\/(\d+)\/manual-toggle$/);
  if (req.method === "POST" && toggleMatch) {
    const auth = resolveAuth(req);
    const body = parseBodyJson(bodyBuffer);
    if (!auth.moodleSession) {
      res.status(401).json({ ok: false, error: "Thiếu MoodleSession token." });
      return true;
    }
    try {
      const { sesskey } = await fetchSesskey(auth);
      const result = await callMoodleAjax(
        auth,
        sesskey,
        "core_completion_update_activity_completion_status_manually",
        { cmid: Number(body.cmId), completed: Boolean(body.completed) }
      );
      res.status(200).json({ ok: true, result });
      return true;
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return true;
    }
  }

  return false;
}
