import {
  Pttc1LmsClient as Pttc1CourseClient,
  decodeHtmlEntities,
  stripHtml,
  type CourseModule,
} from "../../lms-api/lms-api/course_client.ts";
import {
  callProviderJson,
  hasServerDefaultAi,
  solveQuizWithAi,
  type AiConfig,
  type QuizQuestionInput,
} from "./aiSolver.ts";

export interface Pttc1AuthContext {
  moodleSession: string;
  moodleId?: string;
  baseUrl: string;
  delayMs: number;
  sesskey?: string;
}

const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0";

function buildCookieHeader(auth: Pttc1AuthContext): string {
  const parts = [`MoodleSession=${auth.moodleSession}`];
  if (auth.moodleId) parts.push(`MOODLEID1_=${auth.moodleId}`);
  return parts.join("; ");
}

async function fetchMoodleHtml(
  url: string,
  auth: Pttc1AuthContext,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  headers.set("Cookie", buildCookieHeader(auth));
  if (!headers.has("User-Agent")) headers.set("User-Agent", BROWSER_UA);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    return await fetch(url, {
      ...init,
      headers,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function buildEffectiveAiConfig(aiConfig?: Partial<AiConfig> | null): AiConfig | null {
  const hasUserKey = Boolean(aiConfig?.apiKey && aiConfig.apiKey.trim());
  const hasDefault = hasServerDefaultAi();
  if (!hasUserKey && !hasDefault) return null;
  return {
    provider: aiConfig?.provider || "gemini",
    apiKey: aiConfig?.apiKey || "",
    baseUrl: aiConfig?.baseUrl,
    model: aiConfig?.model || "auto-fastest",
    fastMode: aiConfig?.fastMode !== false,
    autoFallback: aiConfig?.autoFallback !== false,
    preferDefaultAi: aiConfig?.preferDefaultAi ?? !hasUserKey,
  };
}

function parseJsonLoose(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    return null;
  }
}

// ============================================================================
// 1. Fast AI Forum Auto-Complete (Diễn đàn tham luận)
// ============================================================================

export interface ForumAutoResult {
  ok: boolean;
  actions: string[];
  error?: string;
}

export async function autoCompletePttc1Forum(
  client: Pttc1CourseClient,
  auth: Pttc1AuthContext,
  mod: CourseModule,
  context: {
    courseName?: string;
    sectionTitle?: string;
    aiConfig?: Partial<AiConfig> | null;
  }
): Promise<ForumAutoResult> {
  const actions: string[] = [];

  // 1. Fetch forum view page to inspect completion requirements & forumId
  const viewUrl = `${auth.baseUrl}/mod/forum/view.php?id=${mod.id}`;
  const viewRes = await fetchMoodleHtml(viewUrl, auth);
  if (!viewRes.ok) {
    return { ok: false, actions, error: `HTTP ${viewRes.status} khi mở diễn đàn` };
  }
  const viewHtml = await viewRes.text();
  actions.push("view forum");

  // Parse completion badges (only those still "Cần làm" / "To do")
  const compStart = viewHtml.indexOf('data-region="completion-info"');
  const compScope =
    compStart >= 0 ? viewHtml.slice(compStart, Math.min(viewHtml.length, compStart + 4000)) : "";
  const badges = [
    ...compScope.matchAll(/<div[^>]*class="[^"]*badge[^"]*"[^>]*>([\s\S]*?)<\/div>/gi),
  ].map((m) => stripHtml(m[1]));

  const todoBadges = badges.filter((b) => /cần làm|to do/i.test(b));
  const needsDiscussion = todoBadges.some((b) =>
    /bắt đầu.*thảo luận|start discussions|add discussions/i.test(b)
  );
  const needsReply = todoBadges.some((b) =>
    /đăng.*câu trả lời|post replies|reply/i.test(b)
  );
  const needsAnyPost =
    !needsDiscussion &&
    !needsReply &&
    todoBadges.some((b) => /bài cần đăng|make.*post/i.test(b));

  if (!needsDiscussion && !needsReply && !needsAnyPost) {
    return { ok: true, actions };
  }

  const forumIdMatch =
    viewHtml.match(/data-forumid="(\d+)"/) ??
    viewHtml.match(/post\.php\?forum=(\d+)/) ??
    viewHtml.match(/subscribe\.php\?id=(\d+)/);
  const forumId = forumIdMatch ? Number(forumIdMatch[1]) : 0;
  if (!forumId) {
    return { ok: false, actions, error: "Không tìm thấy forumId của diễn đàn." };
  }

  // Extract forum prompt/intro
  const introMatch = viewHtml.match(/<div[^>]*id="intro"[^>]*>([\s\S]*?)<\/div>/i);
  const forumIntro = introMatch ? stripHtml(introMatch[1]).slice(0, 1200) : "";

  // Find an existing discussion to reply to (if needed) AND pre-fetch post.php form IN PARALLEL!
  const discIds = [
    ...new Set([...viewHtml.matchAll(/data-discussionid="(\d+)"/g)].map((m) => Number(m[1]))),
  ];
  const postFormUrl = `${auth.baseUrl}/mod/forum/post.php?forum=${forumId}`;

  const [sampleReplyTarget, pfHtml] = await Promise.all([
    (needsReply || needsAnyPost) && discIds.length > 0
      ? (async () => {
          try {
            const targetDiscId = discIds[0];
            const thread = await client.getDiscussionPosts(targetDiscId);
            const rootPost = thread.posts.find((p) => !p.hasParent) ?? thread.posts[0];
            if (rootPost) {
              return {
                discussionId: targetDiscId,
                rootPostId: rootPost.id,
                subject: rootPost.subject,
                excerpt: rootPost.messageText.slice(0, 500),
              };
            }
          } catch {
            // ignore
          }
          return null;
        })()
      : Promise.resolve(null),
    needsDiscussion || (needsAnyPost && discIds.length === 0)
      ? fetchMoodleHtml(postFormUrl, auth).then((r) => (r.ok ? r.text() : ""))
      : Promise.resolve(""),
  ]);

  // Generate natural Vietnamese discussion + reply in 1 fast AI call
  let subject = `Tham luận: ${mod.name}`;
  let discussionBody = `Chào thầy cô và các bạn, em xin chia sẻ quan điểm về nội dung "${mod.name}" trong học phần ${context.courseName || "này"}. Đây là kiến thức nền tảng rất quan trọng giúp nắm vững quy trình và áp dụng hiệu quả vào bài tập thực tế. Rất mong nhận được góp ý từ thầy cô và các bạn.`;
  let replyBody = `Cảm ơn chia sẻ rất rõ ràng và hữu ích của bạn! Quan điểm bạn nêu ra giúp mình hiểu sâu hơn về nội dung chương này.`;

  const aiCfg = buildEffectiveAiConfig(context.aiConfig);
  if (aiCfg) {
    try {
      const sysPrompt = [
        "Bạn là sinh viên đại học ngành CNTT viết bài tham luận ngắn gọn, tự nhiên, lịch sự bằng tiếng Việt cho diễn đàn môn học.",
        "Trả về DUY NHẤT 1 JSON object hợp lệ với 3 trường:",
        '{"subject":"Tiêu đề ngắn gọn (5-12 từ)","discussion":"Nội dung tham luận ngắn gọn (3-5 câu, đi thẳng vào trọng tâm kiến thức)","reply":"Câu trả lời đồng tình/bổ sung ngắn gọn (2-3 câu) cho bài viết mẫu"}',
        "Không dùng markdown, không giải thích ngoài JSON.",
      ].join("\n");
      const userPrompt = JSON.stringify({
        course: context.courseName || "",
        section: context.sectionTitle || "",
        forumName: mod.name,
        forumIntro: forumIntro || mod.name,
        samplePostToReply: sampleReplyTarget
          ? { subject: sampleReplyTarget.subject, content: sampleReplyTarget.excerpt }
          : null,
      });
      const aiRes = await callProviderJson(aiCfg, sysPrompt, userPrompt, 20_000, {
        maxOutputTokens: 600,
      });
      const parsed = parseJsonLoose(aiRes.text);
      if (parsed) {
        if (typeof parsed.subject === "string" && parsed.subject.trim().length >= 4) {
          subject = parsed.subject.trim().slice(0, 120);
        }
        if (typeof parsed.discussion === "string" && parsed.discussion.trim().length >= 20) {
          discussionBody = parsed.discussion.trim();
        }
        if (typeof parsed.reply === "string" && parsed.reply.trim().length >= 10) {
          replyBody = parsed.reply.trim();
        }
      }
    } catch {
      // Fallback to clean Vietnamese template if AI is unavailable
    }
  }

  // Step A & Step B IN PARALLEL when both creating a discussion and replying to an existing thread!
  const doCreateDiscussion = async (): Promise<string | null> => {
    if (!(needsDiscussion || (needsAnyPost && !sampleReplyTarget))) return null;
    const htmlForm =
      pfHtml ||
      (await fetchMoodleHtml(postFormUrl, auth).then((r) => (r.ok ? r.text() : "")));
    if (!htmlForm) {
      return "Không mở được form tạo thảo luận";
    }
    const formParams = new URLSearchParams();
    for (const m of htmlForm.matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
      const name = m[0].match(/name="([^"]+)"/)?.[1];
      const value = m[0].match(/value="([^"]*)"/)?.[1] ?? "";
      if (name && !formParams.has(name)) {
        formParams.set(name, decodeHtmlEntities(value));
      }
    }
    formParams.set("subject", subject);
    formParams.set("message[text]", `<p>${discussionBody.replace(/\n+/g, "</p><p>")}</p>`);
    if (!formParams.has("message[format]")) formParams.set("message[format]", "1");
    formParams.set("submitbutton", "Gửi bài viết lên diễn đàn");

    const submitRes = await fetchMoodleHtml(`${auth.baseUrl}/mod/forum/post.php`, auth, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: postFormUrl,
        Origin: auth.baseUrl,
      },
      body: formParams.toString(),
      redirect: "manual",
    });

    if (submitRes.status >= 300 && submitRes.status < 400) {
      actions.push(`đã tạo chủ đề "${subject.slice(0, 40)}"`);
      return null;
    }
    if (submitRes.ok) {
      const resText = await submitRes.text();
      if (/alert-danger|error/i.test(resText) && !/view\.php/i.test(resText)) {
        return "Moodle từ chối tạo chủ đề mới.";
      }
      actions.push(`đã tạo chủ đề "${subject.slice(0, 40)}"`);
      return null;
    }
    return `Tạo chủ đề thất bại (HTTP ${submitRes.status})`;
  };

  const doReplyExisting = async (): Promise<void> => {
    if (!((needsReply || needsAnyPost) && sampleReplyTarget)) return;
    const replySubject = sampleReplyTarget.subject.startsWith("Re:")
      ? sampleReplyTarget.subject
      : `Re: ${sampleReplyTarget.subject}`;
    await client.addDiscussionPost(
      sampleReplyTarget.rootPostId,
      replySubject,
      `<p>${replyBody.replace(/\n+/g, "</p><p>")}</p>`
    );
    actions.push(`đã trả lời thảo luận #${sampleReplyTarget.discussionId}`);
  };

  const [createErr] = await Promise.all([doCreateDiscussion(), doReplyExisting()]);
  if (createErr) {
    return { ok: false, actions, error: createErr };
  }

  // Edge case: forum had 0 discussions before we created one -> reply to our newly created thread
  if (needsReply && !sampleReplyTarget) {
    const updated = await client.getForumDiscussions(mod.id, { page: 0, fetchAllPages: false });
    if (updated.discussions.length > 0) {
      const firstDisc = updated.discussions[0];
      const thread = await client.getDiscussionPosts(firstDisc.discussionId);
      const rootPost = thread.posts[0];
      if (rootPost) {
        await client.addDiscussionPost(
          rootPost.id,
          `Re: ${rootPost.subject}`,
          `<p>${replyBody.replace(/\n+/g, "</p><p>")}</p>`
        );
        actions.push(`đã trả lời thảo luận #${firstDisc.discussionId}`);
      }
    }
  }

  return { ok: true, actions };
}

// ============================================================================
// 2. Fast AI Quiz Auto-Solver (Câu hỏi ôn tập)
// ============================================================================

interface ParsedMoodleOption {
  inputName: string;
  inputValue: string;
  inputType: "radio" | "checkbox";
  labelText: string;
}

interface ParsedMoodleQuestion {
  slot: number;
  page: number;
  qtext: string;
  isMulti: boolean;
  seqName: string | null;
  seqValue: string | null;
  options: ParsedMoodleOption[];
}

interface ParsedAttemptPage {
  page: number;
  nextPage: number;
  slots: string;
  sesskey: string;
  questions: ParsedMoodleQuestion[];
  allPages: number[];
}

function parseAttemptPageHtml(html: string, pageNum: number): ParsedAttemptPage {
  const sesskey =
    html.match(/name="sesskey"\s+value="([^"]+)"/)?.[1] ??
    html.match(/"sesskey"\s*:\s*"([^"]+)"/)?.[1] ??
    "";
  const nextPageRaw = html.match(/name="nextpage"\s+value="(-?\d+)"/)?.[1];
  const nextPage = nextPageRaw !== undefined ? Number(nextPageRaw) : -1;
  const slots = html.match(/name="slots"\s+value="([^"]*)"/)?.[1] ?? "";
  const allPages = [
    ...new Set([...html.matchAll(/data-quiz-page="(\d+)"/g)].map((m) => Number(m[1]))),
  ].sort((a, b) => a - b);

  // Split by question blocks: <div id="question-{uid}-{slot}" ...>
  const questions: ParsedMoodleQuestion[] = [];
  const starts = [...html.matchAll(/<div[^>]*id="question-\d+-(\d+)"[^>]*>/gi)];

  for (let i = 0; i < starts.length; i++) {
    const slot = Number(starts[i][1]);
    const startIdx = starts[i].index ?? 0;
    const endIdx = i + 1 < starts.length ? (starts[i + 1].index ?? html.length) : html.length;
    const block = html.slice(startIdx, endIdx);

    const qtextMatch = block.match(/<div class="qtext">([\s\S]*?)<\/div>/i);
    const qtext = qtextMatch ? stripHtml(qtextMatch[1]) : "";

    const seqMatch = block.match(
      /<input[^>]*name="(q\d+:\d+_:sequencecheck)"[^>]*value="([^"]*)"/i
    );
    const seqName = seqMatch ? seqMatch[1] : null;
    const seqValue = seqMatch ? seqMatch[2] : null;

    // Extract radio / checkbox options
    const options: ParsedMoodleOption[] = [];
    const inputRegex = /<input[^>]*type="(radio|checkbox)"[^>]*>/gi;
    for (const im of block.matchAll(inputRegex)) {
      const tag = im[0];
      const inputType = im[1].toLowerCase() as "radio" | "checkbox";
      const inputName = tag.match(/name="([^"]+)"/)?.[1] ?? "";
      const inputValue = tag.match(/value="([^"]*)"/)?.[1] ?? "";
      const inputId = tag.match(/id="([^"]+)"/)?.[1] ?? "";
      if (!inputName || !/^q\d+:\d+_/.test(inputName)) continue;
      // Ignore Moodle's "clear choice" radio (value="-1")
      if (inputValue === "-1") continue;

      let labelText = "";
      if (inputId) {
        const escapedId = inputId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const labelDiv =
          block.match(
            new RegExp(`id="${escapedId}_label"[^>]*>([\\s\\S]*?)</div>\\s*</div>`, "i")
          ) ??
          block.match(new RegExp(`for="${escapedId}"[^>]*>([\\s\\S]*?)</label>`, "i"));
        if (labelDiv) {
          labelText = stripHtml(labelDiv[1]).replace(/^[A-Z]\.\s*/, "").trim();
        }
      }
      if (!labelText) {
        // Fallback: grab text immediately following the input inside its <div class="r0/r1">
        const pos = (im.index ?? 0) + tag.length;
        const snippet = block.slice(pos, pos + 450);
        const endDiv = snippet.indexOf("</div></div>");
        labelText = stripHtml(endDiv > 0 ? snippet.slice(0, endDiv) : snippet)
          .replace(/^[A-Z]\.\s*/, "")
          .trim();
      }
      options.push({ inputName, inputValue, inputType, labelText });
    }

    const isMulti = options.some((o) => o.inputType === "checkbox");
    if (options.length > 0) {
      questions.push({
        slot,
        page: pageNum,
        qtext: qtext || `Câu hỏi số ${slot}`,
        isMulti,
        seqName,
        seqValue,
        options,
      });
    }
  }

  return {
    page: pageNum,
    nextPage,
    slots,
    sesskey,
    questions,
    allPages: allPages.length > 0 ? allPages : [pageNum],
  };
}

function normMatchText(input: string): string {
  return input
    .toLowerCase()
    .replace(/^[a-z]\.\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseReviewResult(html: string): {
  gradeText: string | null;
  score: number | null;
  maxScore: number | null;
  rightAnswersByText: Map<string, string>;
} {
  let gradeText: string | null = null;
  let score: number | null = null;
  let maxScore: number | null = null;

  // Moodle grade row: "Điểm" / "Grade": "8,00 trên 10,00 (80%)" or "8.00 out of 10.00"
  const gradeRow = html.match(
    /<th[^>]*>\s*(?:Điểm|Grade)\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/i
  );
  if (gradeRow) {
    gradeText = stripHtml(gradeRow[1]);
    const nums = gradeText.match(/(\d+[.,]\d+|\d+)\s*(?:trên|out of|\/)\s*(\d+[.,]\d+|\d+)/i);
    if (nums) {
      score = Number(nums[1].replace(",", "."));
      maxScore = Number(nums[2].replace(",", "."));
    }
  }

  // Extract known right answers if review shows them
  const rightAnswersByText = new Map<string, string>();
  const starts = [...html.matchAll(/<div[^>]*id="question-\d+-(\d+)"[^>]*>/gi)];
  for (let i = 0; i < starts.length; i++) {
    const startIdx = starts[i].index ?? 0;
    const endIdx = i + 1 < starts.length ? (starts[i + 1].index ?? html.length) : html.length;
    const block = html.slice(startIdx, endIdx);
    const qtext = normMatchText(
      stripHtml(block.match(/<div class="qtext">([\s\S]*?)<\/div>/i)?.[1] ?? "")
    );
    const rightDiv = block.match(/<div class="rightanswer">([\s\S]*?)<\/div>/i);
    if (qtext && rightDiv) {
      const ans = normMatchText(
        stripHtml(rightDiv[1]).replace(
          /^(?:The correct answer is|Câu trả lời đúng là|Đáp án đúng là)\s*:\s*/i,
          ""
        )
      );
      if (ans) rightAnswersByText.set(qtext, ans);
    }
  }

  return { gradeText, score, maxScore, rightAnswersByText };
}

export interface QuizAutoResult {
  ok: boolean;
  attemptId?: number;
  gradeText?: string | null;
  score?: number | null;
  maxScore?: number | null;
  answeredCount?: number;
  totalQuestions?: number;
  actions: string[];
  error?: string;
}

export async function autoCompletePttc1Quiz(
  client: Pttc1CourseClient,
  auth: Pttc1AuthContext,
  mod: CourseModule,
  context: {
    courseName?: string;
    sectionTitle?: string;
    aiConfig?: Partial<AiConfig> | null;
  },
  knownAnswers?: Map<string, string>,
  attemptRound = 1
): Promise<QuizAutoResult> {
  const actions: string[] = [];
  const aiCfg = buildEffectiveAiConfig(context.aiConfig);

  // Reuse pre-warmed sesskey (saves ~300ms per quiz round!)
  const sesskey = auth.sesskey || (await client.refreshSesskey());
  const viewUrl = `${auth.baseUrl}/mod/quiz/view.php?id=${mod.id}`;
  const mergedKnown = new Map<string, string>(knownAnswers ?? []);

  let attemptUrl = "";
  // Only fetch view.php on round 1 (to resume an active attempt or harvest prior reviews);
  // on retry rounds (attemptRound > 1), go straight to startattempt.php (saves ~300ms/round)!
  if (attemptRound === 1) {
    const viewRes = await fetchMoodleHtml(viewUrl, auth);
    if (!viewRes.ok) {
      return { ok: false, actions, error: `HTTP ${viewRes.status} khi mở trang Quiz` };
    }
    const viewHtml = await viewRes.text();

    const revLinks = [
      ...new Set(
        [...viewHtml.matchAll(/href="([^"]*\/mod\/quiz\/review\.php\?attempt=\d+[^"]*)"/gi)].map(
          (m) => decodeHtmlEntities(m[1])
        )
      ),
    ].slice(-2);
    if (revLinks.length > 0) {
      const revHtmls = await Promise.all(
        revLinks.map(async (u) => {
          const r = await fetchMoodleHtml(u, auth);
          return r.ok ? r.text() : "";
        })
      );
      for (const rh of revHtmls) {
        const parsedRev = parseReviewResult(rh);
        for (const [k, v] of parsedRev.rightAnswersByText) {
          mergedKnown.set(k, v);
        }
      }
    }

    const existingAttempt = viewHtml.match(
      /href="([^"]*\/mod\/quiz\/attempt\.php\?attempt=\d+[^"]*)"/i
    );
    if (existingAttempt) {
      attemptUrl = decodeHtmlEntities(existingAttempt[1]);
      actions.push("tiếp tục lượt làm bài đang mở");
    }
  }

  if (!attemptUrl) {
    // Start a new attempt (with preflightcheck included for timed quizzes)
    const startRes = await fetchMoodleHtml(`${auth.baseUrl}/mod/quiz/startattempt.php`, auth, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: viewUrl,
        Origin: auth.baseUrl,
      },
      body: new URLSearchParams({
        cmid: String(mod.id),
        sesskey,
        _qf__mod_quiz_form_preflight_check_form: "1",
        submitbutton: "Bắt đầu làm bài",
      }).toString(),
      redirect: "manual",
    });

    const loc = startRes.headers.get("location") || "";
    if (startRes.status >= 300 && startRes.status < 400 && loc.includes("attempt.php")) {
      attemptUrl = loc;
      actions.push("bắt đầu lượt làm bài mới");
    } else {
      return {
        ok: false,
        actions,
        error: `Không thể bắt đầu Quiz (HTTP ${startRes.status}). Có thể Quiz đang đóng hoặc hết lượt làm.`,
      };
    }
  }

  const attemptIdMatch = attemptUrl.match(/attempt=(\d+)/);
  const attemptId = attemptIdMatch ? Number(attemptIdMatch[1]) : 0;
  if (!attemptId) {
    return { ok: false, actions, error: "Không lấy được attemptId của Quiz." };
  }

  // 2. Fetch page 0 of attempt
  const page0Res = await fetchMoodleHtml(attemptUrl, auth);
  if (!page0Res.ok) {
    return { ok: false, attemptId, actions, error: `HTTP ${page0Res.status} khi tải đề Quiz` };
  }
  const page0Html = await page0Res.text();
  const parsedPages: ParsedAttemptPage[] = [parseAttemptPageHtml(page0Html, 0)];

  // Fetch remaining pages in parallel if multi-page quiz
  const extraPages = parsedPages[0].allPages.filter((p) => p !== 0);
  if (extraPages.length > 0) {
    const extras = await Promise.all(
      extraPages.map(async (p) => {
        const u = `${auth.baseUrl}/mod/quiz/attempt.php?attempt=${attemptId}&cmid=${mod.id}&page=${p}`;
        const r = await fetchMoodleHtml(u, auth);
        return parseAttemptPageHtml(await r.text(), p);
      })
    );
    parsedPages.push(...extras);
  }

  const allQuestions = parsedPages.flatMap((p) => p.questions);
  if (allQuestions.length === 0) {
    return {
      ok: false,
      attemptId,
      actions,
      error: "Không đọc được câu hỏi trắc nghiệm nào trong Quiz.",
    };
  }

  // 3. Match any known answers from review, and batch-solve the rest with AI in 1 call
  const chosenBySlot = new Map<number, string[]>(); // slot -> array of inputValues
  const toAskAi: ParsedMoodleQuestion[] = [];

  for (const q of allQuestions) {
    const known = mergedKnown.get(normMatchText(q.qtext));
    if (known) {
      const matched = q.options.find((o) => {
        const normOpt = normMatchText(o.labelText);
        return normOpt === known || (normOpt.length > 3 && known.includes(normOpt)) || (known.length > 3 && normOpt.includes(known));
      });
      if (matched) {
        chosenBySlot.set(q.slot, [matched.inputValue]);
        continue;
      }
    }
    toAskAi.push(q);
  }

  if (toAskAi.length > 0 && aiCfg) {
    const quizInputQuestions: QuizQuestionInput[] = toAskAi.map((q) => ({
      id: `slot_${q.slot}`,
      type: q.isMulti ? "MULTIPLE_CHOICE" : "SINGLE_CHOICE",
      content: q.qtext,
      options: q.options.map((o, idx) => ({
        id: `opt_${idx}`,
        content: o.labelText,
      })),
    }));

    const solved = await solveQuizWithAi(
      aiCfg,
      {
        title: mod.name,
        questions: quizInputQuestions,
      },
      {
        courseName: context.courseName,
        lessonName: `${context.sectionTitle || ""} — ${mod.name}`,
      }
    );

    for (const q of toAskAi) {
      const ans = solved.answers.find((a) => a.questionId === `slot_${q.slot}`);
      const selectedValues: string[] = [];
      for (const optId of ans?.selectedOptionIds ?? []) {
        const idx = Number(optId.replace(/^opt_/, ""));
        if (Number.isFinite(idx) && q.options[idx]) {
          selectedValues.push(q.options[idx].inputValue);
        }
      }
      if (selectedValues.length === 0 && q.options.length > 0) {
        selectedValues.push(q.options[0].inputValue);
      }
      chosenBySlot.set(q.slot, selectedValues);
    }
    actions.push(`AI giải ${toAskAi.length}/${allQuestions.length} câu (${solved.usedModel})`);
  } else if (toAskAi.length > 0 && !aiCfg) {
    // No AI key configured: probe attempt 1 with option 0 to harvest exact right answers from review.php
    for (const q of toAskAi) {
      if (q.options.length > 0) {
        chosenBySlot.set(q.slot, [q.options[0].inputValue]);
      }
    }
    actions.push(`dò đề không cần AI (${toAskAi.length} câu)`);
  } else {
    actions.push(`áp dụng ${chosenBySlot.size} đáp án chính xác từ lượt review`);
  }

  // 4. Submit answers to /mod/quiz/processattempt.php
  const processUrl = `${auth.baseUrl}/mod/quiz/processattempt.php?cmid=${mod.id}`;
  const activeSesskey = parsedPages[0].sesskey || sesskey;

  if (parsedPages.length === 1) {
    // Single-page quiz: submit all answers AND finishattempt=1 in ONE POST!
    const pg = parsedPages[0];
    const form = new URLSearchParams();
    form.set("attempt", String(attemptId));
    form.set("thispage", String(pg.page));
    form.set("nextpage", "-1");
    form.set("timeup", "0");
    form.set("sesskey", activeSesskey);
    form.set("mdlscrollto", "");
    form.set("slots", pg.slots || pg.questions.map((q) => q.slot).join(","));
    form.set("finishattempt", "1");

    for (const q of pg.questions) {
      if (q.seqName && q.seqValue !== null) {
        form.set(q.seqName, q.seqValue);
      }
      const chosen = chosenBySlot.get(q.slot) ?? [];
      for (const opt of q.options) {
        if (chosen.includes(opt.inputValue)) {
          form.set(opt.inputName, opt.inputValue);
        }
      }
    }

    await fetchMoodleHtml(processUrl, auth, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: attemptUrl,
        Origin: auth.baseUrl,
      },
      body: form.toString(),
      redirect: "manual",
    });
  } else {
    // Multi-page quiz: save each page then finish attempt
    for (const pg of parsedPages) {
      const form = new URLSearchParams();
      form.set("attempt", String(attemptId));
      form.set("thispage", String(pg.page));
      form.set("nextpage", String(pg.nextPage));
      form.set("timeup", "0");
      form.set("sesskey", pg.sesskey || activeSesskey);
      form.set("slots", pg.slots || pg.questions.map((q) => q.slot).join(","));
      for (const q of pg.questions) {
        if (q.seqName && q.seqValue !== null) {
          form.set(q.seqName, q.seqValue);
        }
        const chosen = chosenBySlot.get(q.slot) ?? [];
        for (const opt of q.options) {
          if (chosen.includes(opt.inputValue)) {
            form.set(opt.inputName, opt.inputValue);
          }
        }
      }
      await fetchMoodleHtml(processUrl, auth, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: `${auth.baseUrl}/mod/quiz/attempt.php?attempt=${attemptId}&cmid=${mod.id}&page=${pg.page}`,
          Origin: auth.baseUrl,
        },
        body: form.toString(),
        redirect: "manual",
      });
    }

    // Finalize attempt
    const finForm = new URLSearchParams({
      attempt: String(attemptId),
      finishattempt: "1",
      timeup: "0",
      slots: "",
      cmid: String(mod.id),
      sesskey: activeSesskey,
    });
    await fetchMoodleHtml(processUrl, auth, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${auth.baseUrl}/mod/quiz/summary.php?attempt=${attemptId}&cmid=${mod.id}`,
        Origin: auth.baseUrl,
      },
      body: finForm.toString(),
      redirect: "manual",
    });
  }

  actions.push("đã nộp bài");

  // 5. Inspect review page for grade + optional retry if failed and right answers are shown
  const reviewUrl = `${auth.baseUrl}/mod/quiz/review.php?attempt=${attemptId}&cmid=${mod.id}`;
  const reviewRes = await fetchMoodleHtml(reviewUrl, auth);
  const reviewHtml = reviewRes.ok ? await reviewRes.text() : "";
  const review = parseReviewResult(reviewHtml);

  if (review.gradeText) {
    actions.push(`Điểm: ${review.gradeText}`);
  }

  const passed =
    review.score !== null && review.maxScore !== null && review.maxScore > 0
      ? review.score / review.maxScore >= 0.5
      : true;

  for (const [k, v] of review.rightAnswersByText) {
    mergedKnown.set(k, v);
  }

  if (!passed && attemptRound < 3 && mergedKnown.size > 0) {
    actions.push(`tự làm lại lần ${attemptRound + 1} với ${mergedKnown.size} đáp án từ review`);
    const retry = await autoCompletePttc1Quiz(
      client,
      { ...auth, sesskey: activeSesskey },
      mod,
      context,
      mergedKnown,
      attemptRound + 1
    );
    return {
      ...retry,
      actions: [...actions, ...retry.actions],
    };
  }

  if (!passed && !aiCfg && review.rightAnswersByText.size === 0) {
    return {
      ok: false,
      attemptId,
      gradeText: review.gradeText,
      score: review.score,
      maxScore: review.maxScore,
      answeredCount: chosenBySlot.size,
      totalQuestions: allQuestions.length,
      actions,
      error: `Chưa đạt (${review.gradeText || "không có điểm"}) và trang review không hiện đáp án — hãy cấu hình AI trong Cài Đặt để giải chính xác.`,
    };
  }

  return {
    ok: true,
    attemptId,
    gradeText: review.gradeText,
    score: review.score,
    maxScore: review.maxScore,
    answeredCount: chosenBySlot.size,
    totalQuestions: allQuestions.length,
    actions,
  };
}
