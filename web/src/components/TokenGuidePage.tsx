import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Bot,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Github,
  KeyRound,
  Settings,
  Smartphone,
  Sparkles,
  X,
  ZoomIn,
} from "lucide-react";

type GuideCategory = "all" | "lms" | "github" | "ai" | "sync";

interface GuideSlide {
  id: string;
  category: Exclude<GuideCategory, "all">;
  stepBadge: string;
  title: string;
  image: string;
  width: number;
  height: number;
  caption: string;
  bullets: string[];
}

interface TokenGuidePageProps {
  onOpenSettings: () => void;
}

const GUIDE_SLIDES: GuideSlide[] = [
  {
    id: "lms-bm",
    category: "lms",
    stepBadge: "LMS · Cách nhanh (Bookmarklet)",
    title: "Kéo nút Bookmarklet lên thanh dấu trang để lấy Token 1-Click",
    image: "/guides/lms-bookmarklet.svg",
    width: 1200,
    height: 660,
    caption: "Cách nhanh nhất (cài đúng 1 lần trên Chrome). Nếu báo HttpOnly, xem cách F12 ngay bên dưới.",
    bullets: [
      "Mũi tên (1): Bấm Ctrl + Shift + B trên Chrome (Mac: Cmd + Shift + B) để hiện Thanh dấu trang (Bookmarks Bar).",
      "Mũi tên (2): Vào Cài Đặt → giữ chuột trái vào nút cam '⚡ Lấy Token LMS' rồi kéo thả thẳng lên thanh dấu trang.",
      "Bước (3): Mở tab lms-student.rikkei.edu.vn đã đăng nhập → bấm nút trên thanh dấu trang 1 cái là tự mở Web, tự điền Access + Refresh Token và tự đăng nhập!",
      "Lưu ý: Nếu Rikkei đặt cờ HttpOnly cho cookie lms_access_token, JavaScript không đọc được → chuyển sang cách F12 → Application → Cookies bên dưới.",
    ],
  },
  {
    id: "lms-1",
    category: "lms",
    stepBadge: "LMS · F12 (Bước 1/2)",
    title: "Mở Chrome DevTools (F12) và copy cookie lms_access_token",
    image: "/guides/lms-step1-devtools.svg",
    width: 1200,
    height: 700,
    caption: "Ảnh minh họa cửa sổ Chrome trên lms-student.rikkei.edu.vn/dashboard (giá trị token đã che mẫu).",
    bullets: [
      "Mở trang lms-student.rikkei.edu.vn đã đăng nhập, bấm phím F12 (hoặc Ctrl+Shift+I / Mac: Cmd+Option+I).",
      "Mũi tên (1): Bấm tab Application trên thanh công cụ DevTools.",
      "Mũi tên (2): Ở cột trái, mở Cookies → chọn https://lms-student.rikkei.edu.vn.",
      "Mũi tên (3) & (4): Click dòng lms_access_token → copy toàn bộ chuỗi trong ô Cookie Value phía dưới (Ctrl+A → Ctrl+C).",
      "Mẹo: Copy thêm dòng lms_refresh_token (nếu thấy) để web tự gia hạn ngầm khi token hết hạn 401!",
    ],
  },
  {
    id: "lms-2",
    category: "lms",
    stepBadge: "LMS · F12 (Bước 2/2)",
    title: "Dán Token vào tab Cài Đặt & bấm Xác thực",
    image: "/guides/lms-step2-paste.svg",
    width: 1200,
    height: 620,
    caption: "Dán trực tiếp chuỗi eyJ... (không cần gõ chữ Bearer).",
    bullets: [
      "Mũi tên (1): Dán lms_access_token vào ô Access Token (JWT).",
      "Mũi tên (2): Dán lms_refresh_token vào ô Refresh Token (tùy chọn).",
      "Mũi tên (3): Bấm nút cam Xác thực & Tải khóa học.",
      "Mũi tên (4): Góc phải trên hiện tên sinh viên màu xanh là đăng nhập thành công!",
    ],
  },
  {
    id: "lms-alt",
    category: "lms",
    stepBadge: "LMS · Dự phòng",
    title: "Không thấy Cookie? Lấy qua tab Network (Authorization: Bearer)",
    image: "/guides/lms-alt-network.svg",
    width: 1200,
    height: 660,
    caption: "Cách dự phòng chạy được 100% trên mọi trình duyệt (Chrome, Edge, Brave, Cốc Cốc).",
    bullets: [
      "Mũi tên (1) & (2): Chuyển sang tab Network → chọn bộ lọc Fetch/XHR → bấm F5 tải lại trang.",
      "Mũi tên (3): Bấm vào dòng me (/v1/student/profile/me) hoặc bất kỳ request API nào.",
      "Mũi tên (4): Ở tab Headers → mục Request Headers → copy phần chuỗi JWT đứng ngay sau chữ \"Bearer \".",
    ],
  },
  {
    id: "gh-1",
    category: "github",
    stepBadge: "GitHub · Bước 1/2",
    title: "Tạo GitHub Personal Access Token (tick quyền repo)",
    image: "/guides/github-step1-create.svg",
    width: 1200,
    height: 660,
    caption: "Dùng nút 1-Click trong Cài Đặt để mở thẳng trang này đã điền sẵn tên và tick quyền repo.",
    bullets: [
      "Mũi tên (1): Đặt tên Note dễ nhớ (vd: Rikkei-LMS-Studio).",
      "Mũi tên (2): Chọn Expiration (khuyên dùng 90 days hoặc No expiration).",
      "Mũi tên (3): BẮT BUỘC tick ô repo để web đọc code cũ và đẩy bài tập lên GitHub.",
      "Mũi tên (4): Cuộn xuống cuối trang bấm nút xanh Generate token.",
    ],
  },
  {
    id: "gh-2",
    category: "github",
    stepBadge: "GitHub · Bước 2/2",
    title: "Copy chuỗi ghp_... ngay lập tức & Kết nối 1-Click",
    image: "/guides/github-step2-copy.svg",
    width: 1200,
    height: 600,
    caption: "Lưu ý: GitHub chỉ hiển thị mã token đúng 1 lần duy nhất sau khi tạo!",
    bullets: [
      "Mũi tên (1): Bấm nút Copy cạnh chuỗi xanh ghp_... vừa tạo (rời trang sẽ bị ẩn mãi mãi).",
      "Mũi tên (2): Quay lại Cài Đặt → mục 2. GitHub Token → bấm Dán & Kết nối ngay.",
      "Mũi tên (3): Hiện badge xanh @username kèm số lượng repo là hoàn tất (chỉ làm 1 lần duy nhất).",
    ],
  },
  {
    id: "ai-1",
    category: "ai",
    stepBadge: "Multi-AI · 1-Click",
    title: "Lấy API Key miễn phí (Groq ~0.2s & Google Gemini) + Bật Failover Pool",
    image: "/guides/ai-step1-aistudio.svg",
    width: 1200,
    height: 640,
    caption: "Mỗi AI có ô nhập key riêng (Gemini, Groq, ChatGPT, Grok, Ollama). Nhập từ 2 AI trở lên sẽ tự bật Failover Pool!",
    bullets: [
      "Mũi tên (1) & (2): Lấy Google Gemini Key miễn phí tại aistudio.google.com/app/apikey (mã AIzaSy..., hỗ trợ nhiều key cách nhau dấu phẩy để xoay vòng).",
      "Khuyên dùng thêm Groq Key miễn phí (console.groq.com/keys, mã gsk_...) để Copilot gợi ý code siêu tốc ~0.2s — hoàn toàn miễn phí!",
      "Mũi tên (3): Vào Cài Đặt → mục 3 → dán từng key vào đúng ô riêng (Gemini / Groq / ChatGPT / xAI Grok) rồi bấm Test. Chế độ auto-fastest tự chọn model nhanh nhất và tự nâng AI mạnh khi gặp bài khó.",
      "Tự động dự phòng: Khi nhập nhiều AI cùng lúc, nếu 1 AI hết credit/lỗi 429/chậm, web tự nhảy ngay sang AI kế tiếp mà không gián đoạn!",
    ],
  },
  {
    id: "sync-1",
    category: "sync",
    stepBadge: "Đồng bộ · 1 giây",
    title: "Đồng bộ cả 3 khóa (LMS + GitHub + AI) sang Điện thoại",
    image: "/guides/sync-pc-mobile.svg",
    width: 1200,
    height: 560,
    caption: "Mã RKSYNC lưu hoàn toàn trên trình duyệt của bạn, không gửi lên server.",
    bullets: [
      "Trên máy tính (1): Mở Cài Đặt → bấm Copy Mã Đồng Bộ (LMS + Git + AI).",
      "Gửi chuỗi RKSYNC:... sang điện thoại qua Zalo Cloud của tôi hoặc Telegram (2).",
      "Trên điện thoại (3) & (4): Mở Cài Đặt → bấm Dán Mã Đồng Bộ → dán chuỗi → bấm Nạp ngay là xong!",
    ],
  },
];

const CATEGORIES: Array<{ id: GuideCategory; label: string; icon: typeof BookOpen }> = [
  { id: "all", label: "Tất cả (8 ảnh)", icon: BookOpen },
  { id: "lms", label: "1. Rikkei LMS", icon: KeyRound },
  { id: "github", label: "2. GitHub PAT", icon: Github },
  { id: "ai", label: "3. Multi-AI Key", icon: Bot },
  { id: "sync", label: "4. Đồng bộ ĐT", icon: Smartphone },
];

export function TokenGuidePage({ onOpenSettings }: TokenGuidePageProps) {
  const [category, setCategory] = useState<GuideCategory>("all");
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);

  const visibleSlides =
    category === "all"
      ? GUIDE_SLIDES
      : GUIDE_SLIDES.filter((s) => s.category === category);

  useEffect(() => {
    if (lightboxIdx === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLightboxIdx(null);
      else if (e.key === "ArrowRight") {
        setLightboxIdx((i) => (i === null ? null : (i + 1) % visibleSlides.length));
      } else if (e.key === "ArrowLeft") {
        setLightboxIdx((i) =>
          i === null ? null : (i - 1 + visibleSlides.length) % visibleSlides.length
        );
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxIdx, visibleSlides.length]);

  const activeLightboxSlide =
    lightboxIdx !== null ? visibleSlides[lightboxIdx] ?? null : null;

  return (
    <div className="guide-page">
      {/* Hero Header */}
      <section className="guide-hero">
        <div className="guide-hero-left">
          <div className="guide-kicker">
            <Sparkles size={12} /> HƯỚNG DẪN TRỰC QUAN · CÓ MŨI TÊN CHỈ TỪNG BƯỚC
          </div>
          <h1 className="guide-title">Cách lấy Token &amp; API Key từ A–Z</h1>
          <p className="guide-subtitle">
            Làm theo từng mũi tên đánh số <b>(1) → (2) → (3) → (4)</b> trên ảnh minh họa Chrome bên dưới.
            Bấm vào bất kỳ ảnh nào để <b>phóng to toàn màn hình</b> xem rõ từng chi tiết!
          </p>
        </div>
        <div className="guide-hero-actions">
          <a
            href="https://lms-student.rikkei.edu.vn"
            target="_blank"
            rel="noreferrer"
            className="btn btn-sm"
            style={{ textDecoration: "none" }}
          >
            <ExternalLink size={13} /> Mở Rikkei LMS
          </a>
          <a
            href="https://github.com/settings/tokens/new?scopes=repo&description=Rikkei-LMS-Studio"
            target="_blank"
            rel="noreferrer"
            className="btn btn-sm"
            style={{ textDecoration: "none" }}
          >
            <Github size={13} /> Tạo GitHub Token
          </a>
          <a
            href="https://aistudio.google.com/app/apikey"
            target="_blank"
            rel="noreferrer"
            className="btn btn-sm"
            style={{ textDecoration: "none" }}
          >
            <Bot size={13} /> Lấy Gemini Key
          </a>
          <a
            href="https://console.groq.com/keys"
            target="_blank"
            rel="noreferrer"
            className="btn btn-sm"
            style={{ textDecoration: "none" }}
          >
            <Sparkles size={13} /> Lấy Groq Key (~0.2s)
          </a>
          <button type="button" className="btn btn-sm btn-primary" onClick={onOpenSettings}>
            <Settings size={13} /> Vào Cài Đặt dán Token
            <ArrowRight size={13} />
          </button>
        </div>
      </section>

      {/* Security Notice */}
      <div className="guide-security-note">
        <AlertTriangle size={16} style={{ color: "#fbbf24", flexShrink: 0 }} />
        <span>
          <b>Lưu ý bảo mật:</b> Toàn bộ ảnh bên dưới dùng <b>token mẫu đã che</b> để an toàn tuyệt đối.
          Không chụp ảnh chứa token thật của bạn gửi lên nhóm chat công khai hoặc đẩy lên GitHub public!
        </span>
      </div>

      {/* Category Filter Tabs */}
      <div className="guide-filter-row">
        {CATEGORIES.map((cat) => {
          const Icon = cat.icon;
          const active = category === cat.id;
          return (
            <button
              key={cat.id}
              type="button"
              className={`guide-filter-pill ${active ? "active" : ""}`}
              onClick={() => {
                setCategory(cat.id);
                setLightboxIdx(null);
              }}
            >
              <Icon size={14} />
              <span>{cat.label}</span>
            </button>
          );
        })}
      </div>

      {/* Visual Step Cards */}
      <div className="guide-cards-list">
        {visibleSlides.map((slide, idx) => (
          <article key={slide.id} className="guide-card">
            <div className="guide-card-head">
              <div className="guide-card-title-group">
                <span className="guide-step-badge">{slide.stepBadge}</span>
                <h2 className="guide-card-title">{slide.title}</h2>
              </div>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => setLightboxIdx(idx)}
              >
                <ZoomIn size={13} /> Phóng to ảnh
              </button>
            </div>

            <button
              type="button"
              className="guide-image-btn"
              onClick={() => setLightboxIdx(idx)}
              title="Bấm để phóng to toàn màn hình"
            >
              <img
                src={slide.image}
                alt={slide.title}
                width={slide.width}
                height={slide.height}
                className="guide-image"
                loading={idx < 2 ? "eager" : "lazy"}
              />
              <span className="guide-zoom-hint">
                <ZoomIn size={14} /> Phóng to
              </span>
            </button>

            <div className="guide-caption">{slide.caption}</div>

            <ul className="guide-bullets">
              {slide.bullets.map((b, bIdx) => (
                <li key={bIdx}>{b}</li>
              ))}
            </ul>
          </article>
        ))}

        {/* Section 5: Quick Usage Cheat-Sheet for VS Code Mini, Copilot, Runner & Privacy */}
        <article className="guide-card">
          <div className="guide-card-head">
            <div className="guide-card-title-group">
              <span className="guide-step-badge">Cẩm nang nhanh · VS Code Mini &amp; Bảo mật</span>
              <h2 className="guide-card-title">
                Phím tắt Copilot, Chạy code mọi ngôn ngữ &amp; Quy trình làm bài chuẩn
              </h2>
            </div>
            <button type="button" className="btn btn-xs btn-primary" onClick={onOpenSettings}>
              <Settings size={12} /> Mở Cài Đặt
            </button>
          </div>
          <ul className="guide-bullets">
            <li>
              <b>Copilot gợi ý code thời gian thực:</b> Gõ code hoặc gõ comment tiếng Việt (vd: <code># hàm tính tổng 2 số</code>) → chữ mờ tự hiện ra → bấm <b>Tab</b> để nhận, <b>Esc</b> để bỏ, hoặc bấm nút <b>Gợi ý</b> (<code>Alt + \</code>) để gọi ngay.
            </li>
            <li>
              <b>AI Sửa đoạn bôi đen (<code>Ctrl + I</code>):</b> Bôi đen 1 hàm/đoạn code → nhấn <code>Ctrl + I</code> (hoặc nút <b>AI Sửa</b>) → gõ yêu cầu ngắn (*"tối ưu O(n)"*, *"thêm xử lý lỗi"*) để AI sửa đúng đoạn đó.
            </li>
            <li>
              <b>Extensions tích hợp (nút <code>Ext</code>):</b> Bật/tắt Copilot, bộ Snippets &amp; IntelliSense 0ms cho 10 ngôn ngữ, <b>Live Server Preview</b> (HTML/CSS/JS), <b>Format Code</b> (<code>Shift + Alt + F</code>), tô màu ngoặc &amp; Word Wrap.
            </li>
            <li>
              <b>Chạy code trực tiếp (nút <code>▶ Run</code>):</b> Hỗ trợ <b>Python</b>, <b>Node.js</b>, <b>HTML/CSS Live Preview</b> ngay lập tức (+ <b>C, C++, TypeScript, SQL</b> trên Docker Render), có sẵn ô nhập <b>Input (stdin)</b> cho <code>input()</code> / <code>scanf()</code> / <code>cin &gt;&gt;</code> và nút <b>Test</b> chạy file test gốc (khóa chỉ đọc).
            </li>
            <li>
              <b>Nhận biết bài đã nộp &amp; Nhận xét GV:</b> Mọi bài đã nộp đều hiện nhãn xanh <b>✓ Đã nộp / ✓ Đạt / ⚠ Cần sửa</b> và banner chi tiết kèm nút tải lại code đã nộp; tab <b>Nhận xét &amp; Lỗi</b> tự đối chiếu nhận xét giảng viên bằng text &amp; xem <b>Diff</b> trước/sau sửa.
            </li>
            <li>
              <b>Bảo mật &amp; Ẩn IP:</b> Proxy Vercel tự cắt sạch IP thật, <code>User-Agent</code>, Cookie, <code>Referer</code>; ẩn danh SHA-256 ID người dùng; tự che token/email/SĐT trong API Log.
            </li>
          </ul>
        </article>
      </div>

      {/* Fullscreen Lightbox Modal rendered via Portal above topbar & footer LogDrawer */}
      {activeLightboxSlide &&
        lightboxIdx !== null &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="guide-lightbox-backdrop"
            onClick={() => setLightboxIdx(null)}
            role="dialog"
            aria-modal="true"
            aria-label={activeLightboxSlide.title}
          >
            <div className="guide-lightbox-inner" onClick={(e) => e.stopPropagation()}>
              <div className="guide-lightbox-top">
                <div>
                  <span className="guide-step-badge" style={{ marginRight: 8 }}>
                    {activeLightboxSlide.stepBadge}
                  </span>
                  <strong style={{ fontSize: 14, color: "#f8fafc" }}>
                    {activeLightboxSlide.title}
                  </strong>
                </div>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => setLightboxIdx(null)}
                  aria-label="Đóng ảnh phóng to"
                >
                  <X size={16} /> Đóng (ESC)
                </button>
              </div>
              <div className="guide-lightbox-img-wrap">
                <img
                  src={activeLightboxSlide.image}
                  alt={activeLightboxSlide.title}
                  width={activeLightboxSlide.width}
                  height={activeLightboxSlide.height}
                  className="guide-lightbox-img"
                />
              </div>
              <div className="guide-lightbox-footer">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    setLightboxIdx(
                      (lightboxIdx - 1 + visibleSlides.length) % visibleSlides.length
                    )
                  }
                >
                  <ChevronLeft size={14} /> Ảnh trước
                </button>
                <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                  {lightboxIdx + 1} / {visibleSlides.length} · Phím ← / → để chuyển ảnh
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    setLightboxIdx((lightboxIdx + 1) % visibleSlides.length)
                  }
                >
                  Ảnh tiếp <ChevronRight size={14} />
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
