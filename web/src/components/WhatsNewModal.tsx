import {
  ArrowRight,
  CheckCircle2,
  CloudUpload,
  Cpu,
  Mic,
  Sparkles,
  X,
  Zap,
} from "lucide-react";

export const WHATS_NEW_VERSION = "v2.3";
export const WHATS_NEW_STORAGE_KEY = `tinh_hoa_whats_new_seen_${WHATS_NEW_VERSION}`;

interface WhatsNewModalProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: "home" | "unlock" | "classquiz" | "homework" | "pttc1" | "guide" | "settings") => void;
}

const HIGHLIGHTS = [
  {
    id: "lang-drive",
    tag: "MỚI · NGOẠI NGỮ",
    tone: "indigo",
    icon: CloudUpload,
    title: "Google Drive Repo & Phòng Thu Ngoại Ngữ",
    desc: "Tự nhận diện môn Tiếng Nhật / Tiếng Anh: AI soạn kịch bản + Teleprompter tự cuộn, thu âm giọng thật, cắt im lặng xuất .WAV, gộp ảnh vở thành PDF, quét QR chụp từ điện thoại → tự mở Public trên Drive & nộp thẳng LMS 1-Click.",
    cta: "Mở Bài Tập Ngoại Ngữ",
    targetTab: "homework" as const,
  },
  {
    id: "ext-autocopy",
    tag: "EXTENSION v2.3",
    tone: "emerald",
    icon: Zap,
    title: "1-Click Đăng Nhập 2 LMS & Tự Gắn Key/Token",
    desc: "Extension đăng nhập đồng thời Rikkei LMS + LMS PTIT trên Windows/macOS/Android. Đặc biệt: chỉ cần bấm Copy GitHub Token hoặc Gemini API Key là hệ thống tự bắn thẳng vào Web, không cần dán tay.",
    cta: "Xem Hướng Dẫn & Tải",
    targetTab: "guide" as const,
  },
  {
    id: "ai-homework",
    tag: "NÂNG CẤP AI",
    tone: "amber",
    icon: Cpu,
    title: "AI Giải & Tự Sửa Bài Tập Chuẩn Test 100%",
    desc: "Đọc trọn vẹn file kiểm tra (kiem_tra.py), tự động chuyển sang AI tốt nhất khi timeout/quá tải, tự sửa tối đa 3 vòng chống lặp code cũ. Bảng Bài Tập mới lọc rõ Đạt · Không đạt · Đã nộp · Chưa nộp xếp chuẩn S1 → Sn.",
    cta: "Thử Giải Bài Tập",
    targetTab: "homework" as const,
  },
  {
    id: "fast-unlock",
    tag: "TỐC ĐỘ CAO",
    tone: "cyan",
    icon: Mic,
    title: "Unlock Song Song Nhiều Môn & Radar Quiz Lớp",
    desc: "Tối ưu 15 lớp tăng tốc mở khóa song song, đồng bộ đồng hồ máy chủ tự động, theo dõi Lịch học hôm nay & quét Radar Quiz đầu/cuối giờ ngay trên Trang Chủ.",
    cta: "Mở Unlock LMS PTIT",
    targetTab: "pttc1" as const,
  },
];

export function WhatsNewModal({ open, onClose, onNavigate }: WhatsNewModalProps) {
  if (!open) return null;

  const handleJump = (tab: WhatsNewModalProps["onNavigate"] extends (t: infer T) => void ? T : never) => {
    onClose();
    onNavigate(tab);
  };

  return (
    <div
      className="wn-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wn-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="wn-modal">
        <div className="wn-header">
          <div className="wn-header-left">
            <div className="wn-badge-row">
              <span className="wn-pill-new">
                <Sparkles size={11} /> CẬP NHẬT MỚI · {WHATS_NEW_VERSION}
              </span>
              <span className="wn-pill-sub">TINH HOA RIKKEI</span>
            </div>
            <h2 id="wn-title" className="wn-title">
              Có gì mới trong bản nâng cấp lần này?
            </h2>
            <p className="wn-subtitle">
              Loạt tính năng mạnh mẽ nhất cho cả môn Lập trình, Ngoại ngữ và tự động hóa 1-Click đã sẵn sàng.
            </p>
          </div>
          <button
            type="button"
            className="wn-close-btn"
            onClick={onClose}
            aria-label="Đóng thông báo tính năng mới"
          >
            <X size={16} />
          </button>
        </div>

        <div className="wn-grid">
          {HIGHLIGHTS.map((item) => {
            const Icon = item.icon;
            return (
              <div key={item.id} className={`wn-card tone-${item.tone}`}>
                <div className="wn-card-top">
                  <div className={`wn-card-icon tone-${item.tone}`}>
                    <Icon size={16} />
                  </div>
                  <span className={`wn-card-tag tone-${item.tone}`}>{item.tag}</span>
                </div>
                <h3 className="wn-card-title">{item.title}</h3>
                <p className="wn-card-desc">{item.desc}</p>
                <button
                  type="button"
                  className="wn-card-cta"
                  onClick={() => handleJump(item.targetTab)}
                >
                  <span>{item.cta}</span>
                  <ArrowRight size={12} />
                </button>
              </div>
            );
          })}
        </div>

        <div className="wn-footer">
          <div className="wn-footer-tip">
            <CheckCircle2 size={13} style={{ color: "#34d399", flexShrink: 0 }} />
            <span>Mẹo: Bấm nút <strong>Mới</strong> trên thanh trên cùng bất cứ lúc nào để xem lại bảng này.</span>
          </div>
          <button type="button" className="btn btn-primary wn-done-btn" onClick={onClose}>
            Đã hiểu, trải nghiệm ngay <ArrowRight size={13} />
          </button>
        </div>
      </div>
    </div>
  );
}
