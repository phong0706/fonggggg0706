import { useState } from "react";
import {
  ArrowRight,
  BookOpen,
  Bot,
  Check,
  Copy,
  ExternalLink,
  FileCode2,
  GitCompare,
  Github,
  KeyRound,
  MessageCircleHeart,
  Radio,
  Rocket,
  Search,
  Settings,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Users,
  Zap,
} from "lucide-react";
import { Mascot3D } from "./Mascot3D";
import type { LiveUserStats } from "../types";

export type IntroTargetTab =
  | "home"
  | "unlock"
  | "classquiz"
  | "homework"
  | "guide"
  | "settings";

interface IntroLandingPageProps {
  liveUserStats: LiveUserStats;
  onNavigate: (tab: IntroTargetTab) => void;
}

const FEATURES: Array<{
  tab: IntroTargetTab;
  tag: string;
  title: string;
  desc: string;
  accent: "orange" | "cyan" | "emerald" | "purple" | "amber" | "blue";
  icon: typeof Zap;
  cta: string;
}> = [
  {
    tab: "unlock",
    tag: "TỐC ĐỘ 3× · SONG SONG",
    title: "Unlock Tiến Độ & Flashcard 1-Click",
    desc: "Mở bài học, video, bài đọc, Flashcard (batch 12 thẻ/lượt) và AI giải Quiz có kèm ngữ cảnh bài đọc. Hỗ trợ tick nhiều môn chạy song song cùng lúc.",
    accent: "orange",
    icon: Zap,
    cta: "Vào Unlock Tiến Độ",
  },
  {
    tab: "classquiz",
    tag: "LIVE RADAR · 5 GIÂY",
    title: "Quiz Đầu Giờ / Cuối Giờ",
    desc: "Radar tự quét phát hiện ngay khoảnh khắc giảng viên mở đề PRE_CLASS / POST_CLASS. Tùy chọn tự AI giải & nộp tức thì và xem lịch sử theo môn.",
    accent: "amber",
    icon: Radio,
    cta: "Mở Live Radar",
  },
  {
    tab: "homework",
    tag: "VS CODE MINI + GIT PAT",
    title: "Bài Tập & GitHub Trọn Gói",
    desc: "Đồng bộ 100% đề bài đầy đủ + hình ảnh minh họa thật qua token, trình soạn code Monaco có phóng to toàn màn hình, chạy test Python thật & đẩy thẳng GitHub.",
    accent: "cyan",
    icon: FileCode2,
    cta: "Mở Bài Tập & GitHub",
  },
  {
    tab: "homework",
    tag: "AI REVIEW · DIFF",
    title: "Phân Tích Nhận Xét GV & Đối Chiếu Code",
    desc: "Tự so sánh code cũ với nhận xét giảng viên bằng text (không tự sửa code), chỉ đúng dòng sai. Khi bấm AI Tự sửa sẽ hiện Diff Trước / Sau song song cực rõ.",
    accent: "emerald",
    icon: GitCompare,
    cta: "Xem & Đối Chiếu",
  },
  {
    tab: "unlock",
    tag: "CTRL + K · SLIDE",
    title: "Kho Slide & Tìm Kiếm Toàn Cục",
    desc: "Gom toàn bộ slide bài giảng & tài liệu lớp học vào ngăn kéo gọn nhẹ. Nhấn Ctrl + K ở bất kỳ đâu để nhảy thẳng tới đúng môn, buổi hoặc bài học.",
    accent: "purple",
    icon: Search,
    cta: "Khám Phá Ngay",
  },
  {
    tab: "guide",
    tag: "8 ẢNH · ĐỒNG BỘ RKSYNC",
    title: "Hướng Dẫn Trực Quan & Đồng Bộ ĐT",
    desc: "Trang hướng dẫn 8 ảnh có mũi tên chi tiết (Bookmarklet, F12, GitHub PAT, Gemini AI) kèm mã RKSYNC đồng bộ cả 3 khóa sang điện thoại trong 1 giây.",
    accent: "blue",
    icon: BookOpen,
    cta: "Xem Hướng Dẫn",
  },
];

export function IntroLandingPage({
  liveUserStats,
  onNavigate,
}: IntroLandingPageProps) {
  const [copiedUrl, setCopiedUrl] = useState(false);

  const shareUrl =
    typeof window !== "undefined" && !window.location.hostname.includes("127.0.0.1")
      ? window.location.origin
      : "https://lms-student-sigma.vercel.app";

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      // ignore
    }
  };

  return (
    <div className="landing-page">
      {/* HERO SECTION */}
      <section className="landing-hero">
        <div className="landing-hero-content">
          <div className="landing-badge-row">
            <span className="landing-kicker">
              <Sparkles size={12} /> RIKKEI LMS STUDIO · ✦ Fong0706
            </span>
            <span className="landing-live-pill">
              <span className="live-online-dot" />
              {liveUserStats.onlineUsers} đang online ·{" "}
              <Users size={11} style={{ color: "#38bdf8" }} />{" "}
              {liveUserStats.totalUsers} đã sử dụng
            </span>
          </div>

          <h1 className="landing-title">
            Tăng tốc học tập &amp; làm bài{" "}
            <span className="landing-title-accent">Rikkei LMS</span> trên một nền
            tảng duy nhất
          </h1>

          <p className="landing-subtitle">
            Tích hợp <b>Unlock song song nhiều khóa</b>, <b>Radar Quiz đầu/cuối giờ</b>,{" "}
            <b>VS Code Mini + chạy test Python thật</b>, <b>AI soi nhận xét giảng viên</b>{" "}
            và <b>đẩy bài GitHub PAT</b> — tất cả đồng bộ trực tiếp bằng token cá nhân
            ngay trên trình duyệt, mượt trên cả máy tính lẫn điện thoại.
          </p>

          <div className="landing-cta-row">
            <button
              type="button"
              className="btn btn-primary landing-cta-main"
              onClick={() => onNavigate("home")}
            >
              <Rocket size={16} />
              Vào Trang Chủ ngay
              <ArrowRight size={16} />
            </button>
            <button
              type="button"
              className="btn landing-cta-sec"
              onClick={() => onNavigate("unlock")}
            >
              <Zap size={15} />
              Unlock Tiến Độ
            </button>
            <button
              type="button"
              className="btn landing-cta-sec"
              onClick={() => onNavigate("guide")}
            >
              <BookOpen size={15} />
              Hướng dẫn lấy Token
            </button>
          </div>

          <div className="landing-url-bar">
            <span className="landing-url-label">Link truy cập trực tiếp:</span>
            <a
              href={shareUrl}
              className="landing-url-link mono"
              onClick={(e) => {
                if (
                  typeof window !== "undefined" &&
                  shareUrl === window.location.origin
                ) {
                  e.preventDefault();
                  onNavigate("home");
                }
              }}
            >
              {shareUrl} <ExternalLink size={12} />
            </a>
            <button
              type="button"
              className="btn btn-xs"
              onClick={handleCopyUrl}
            >
              {copiedUrl ? <Check size={12} /> : <Copy size={12} />}
              {copiedUrl ? "Đã copy link" : "Copy"}
            </button>
          </div>
        </div>

        <div className="landing-hero-visual">
          <div className="landing-mascot-ring">
            <Mascot3D size={196} />
          </div>
          <div className="landing-stat-chips">
            <div className="landing-stat-chip">
              <strong className="mono">184</strong>
              <span>API LMS tích hợp</span>
            </div>
            <div className="landing-stat-chip">
              <strong className="mono">0ms</strong>
              <span>Chuyển bài có cache</span>
            </div>
            <div className="landing-stat-chip">
              <strong className="mono">100%</strong>
              <span>Lưu token cục bộ</span>
            </div>
          </div>
        </div>
      </section>

      {/* FEATURE GRID */}
      <section className="landing-section">
        <div className="landing-section-head">
          <h2 className="landing-section-title">
            Tính năng nổi bật — bấm vào để mở thẳng
          </h2>
          <p className="landing-section-sub">
            Mỗi thẻ bên dưới trỏ thẳng tới đúng chức năng trong web.
          </p>
        </div>

        <div className="landing-feature-grid">
          {FEATURES.map((f) => {
            const Icon = f.icon;
            return (
              <button
                key={f.title}
                type="button"
                className={`landing-feature-card accent-${f.accent}`}
                onClick={() => onNavigate(f.tab)}
              >
                <div className="landing-feature-top">
                  <div className="landing-feature-icon">
                    <Icon size={20} />
                  </div>
                  <span className="landing-feature-tag mono">{f.tag}</span>
                </div>
                <h3 className="landing-feature-title">{f.title}</h3>
                <p className="landing-feature-desc">{f.desc}</p>
                <span className="landing-feature-cta">
                  {f.cta} <ArrowRight size={13} />
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 3-STEP QUICK START */}
      <section className="landing-section">
        <div className="landing-steps-box">
          <div className="landing-steps-head">
            <h2 className="landing-section-title" style={{ margin: 0 }}>
              Bắt đầu chỉ trong 3 bước đơn giản
            </h2>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => onNavigate("settings")}
            >
              <Settings size={13} /> Thiết lập Token ngay
            </button>
          </div>

          <div className="landing-steps-grid">
            <div className="landing-step-item">
              <div className="landing-step-num mono">01</div>
              <div>
                <div className="landing-step-title">
                  <KeyRound size={14} /> Lấy Token LMS, GitHub &amp; AI
                </div>
                <p className="landing-step-desc">
                  Làm theo trang Hướng Dẫn 8 ảnh có mũi tên (Bookmarklet hoặc F12) chỉ mất 1 phút.
                </p>
              </div>
            </div>

            <div className="landing-step-item">
              <div className="landing-step-num mono">02</div>
              <div>
                <div className="landing-step-title">
                  <Smartphone size={14} /> Tự gia hạn &amp; Đồng bộ ĐT
                </div>
                <p className="landing-step-desc">
                  Tự động gia hạn 401 Silent Refresh và dùng mã <b>RKSYNC</b> chép đủ 3 khóa sang điện thoại.
                </p>
              </div>
            </div>

            <div className="landing-step-item">
              <div className="landing-step-num mono">03</div>
              <div>
                <div className="landing-step-title">
                  <Bot size={14} /> Chạy học &amp; Nộp bài tự động
                </div>
                <p className="landing-step-desc">
                  Chọn môn để Unlock song song, bật Radar Quiz, hoặc mở VS Code Mini làm &amp; push <Github size={12} style={{ display: "inline", verticalAlign: "-1px" }} /> GitHub.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* BOTTOM CTA & DISCLAIMER */}
      <section className="landing-bottom-cta">
        <div className="landing-bottom-cta-inner">
          <div>
            <h2 className="landing-bottom-title">Sẵn sàng tăng tốc học tập ngay bây giờ?</h2>
            <p className="landing-bottom-sub">
              Hỗ trợ F5 giữ nguyên đúng chức năng đang mở — không bao giờ văng lại về Trang Chủ.
            </p>
          </div>
          <div className="btn-group">
            <button
              type="button"
              className="btn btn-primary landing-cta-main"
              onClick={() => onNavigate("home")}
            >
              <Rocket size={16} /> Mở Web Ngay
              <ArrowRight size={15} />
            </button>
          </div>
        </div>

        <a
          href="https://www.facebook.com/nguyen.tan.phong.546333"
          target="_blank"
          rel="noreferrer"
          className="support-feedback-banner"
        >
          <div className="support-feedback-icon" aria-hidden="true">
            <MessageCircleHeart size={20} />
          </div>
          <div className="support-feedback-body">
            <div className="support-feedback-kicker">
              HỖ TRỢ LỖI &amp; GÓP Ý · FACEBOOK
            </div>
            <p className="support-feedback-text">
              Những góp ý của bạn rất cần thiết cho sự phát triển web !
            </p>
          </div>
          <span className="support-feedback-cta">
            Báo lỗi / Góp ý <ExternalLink size={12} />
          </span>
        </a>

        <div className="landing-disclaimer">
          <ShieldAlert size={15} style={{ color: "#fbbf24", flexShrink: 0 }} />
          <span>
            Mục đích sử dụng để nghiên cứu học tập, mọi vi phạm về điều khoản tự chịu trách nghiệm.
          </span>
        </div>
      </section>
    </div>
  );
}
