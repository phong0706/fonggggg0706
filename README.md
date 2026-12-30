# Báo Cáo Đầy Đủ Các Chức Năng — Rikkei LMS Studio (`✦ Fong0706`)

> **Phạm vi báo cáo:** Tổng hợp toàn bộ chức năng đang hoạt động thực tế trong mã nguồn (`web/` — Frontend React 19 + Vite 6 & Backend Express 4 + `api/api_client.ts` + Python 3/`pytest`), kèm **tác dụng** và **lợi ích trực tiếp cho người dùng**.

---

## Tổng quan kiến trúc hệ thống

| Thành phần | Công nghệ / Cơ chế | Tác dụng & Lợi ích |
|---|---|---|
| **Frontend** | React 19 + Vite 6 + TypeScript (`web/src/`) | Giao diện nhanh, mượt trên cả máy tính lẫn điện thoại, build nhẹ (~488 KB JS). |
| **Backend** | Express 4 + `tsx` (`web/server/`), Python 3 + `pytest` | Kết nối trực tiếp `api/api_client.ts` (184 endpoints), hỗ trợ stream NDJSON dài và chạy test Python thật. |
| **Cơ sở dữ liệu** | Stateless (không lưu DB token người dùng) | Token LMS, GitHub PAT, Gemini API Key lưu cục bộ trong `localStorage` trình duyệt — an toàn, không lộ giữa các tài khoản. |
| **Xác thực** | JWT Access + Refresh Token + **401 Silent Refresh** | Tự động gia hạn token ngầm khi hết hạn 401, hạn chế tối đa việc bị văng đăng nhập trên điện thoại. |
| **Triển khai Cloud** | Vercel (FE + Same-Origin Proxy `web/api/proxy.js`) + Render Docker Singapore | Miễn phí, tránh lỗi CORS, IPv4-first DNS chống timeout 10s, hỗ trợ gọi trực tiếp qua `VITE_API_URL`. |

---

## 1. Trang Chủ (`Home`) & Thanh điều hướng toàn cục

| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **Logo `RIKKEI LMS` về thẳng Trang Chủ** | Nút bấm tích hợp trên logo góc trái trên. | Đang ở bất kỳ môn hay tab nào đều quay về Trang Chủ chỉ với 1 click. |
| **Hero Banner & Mascot 3D Mecha** | Màn hình chào mở đầu (`"HỌC ĐÉO HỌC LẠI CHEAT"`), giao diện Carbon-Titanium 3D với hiệu ứng HUD/8D (có nút bật/tắt **`8D ON/OFF`**). | Trải nghiệm trực quan, mạnh mẽ, có thể tắt hiệu ứng để nhẹ máy/tiết kiệm pin điện thoại. |
| **Thanh cảnh báo miễn trừ trách nhiệm** | Banner Mecha Carbon-Amber nêu rõ mục đích nghiên cứu học tập và tự chịu trách nhiệm với điều khoản. | Minh bạch mục đích sử dụng ngay khi mở web. |
| **4 thẻ KPI tổng quan** | Hiển thị số **Môn đang học**, **Môn đã hoàn thành**, **Tổng buổi đã mở khóa**, và **Tổng người sử dụng (Real-time)**. | Nắm ngay tiến độ học tập toàn khóa và lượng người dùng hệ thống chỉ trong 1 ánh nhìn. |
| **Lưới thẻ khóa học đang học & lối tắt nhanh** | Thẻ truy cập nhanh từng môn đang học kèm nút **Unlock song song**, **Quiz Đầu/Cuối Giờ**, **Mở Bài Tập & VS Code Mini**. | Rút ngắn thao tác, không cần lục tìm môn học trong danh sách dài. |
| **Bộ đếm người dùng Real-Time (Online + Offline)** | Kết nối **SSE (`/api/stats/stream`)** kết hợp heartbeat 15s và `sendBeacon` khi đóng tab; hiển thị pill **`● online / tổng`** trên topbar và thẻ KPI trên Trang Chủ. | Thấy chính xác tổng số người đã sử dụng (kể cả đã offline) tự cập nhật ngay lập tức không cần F5. |
| **Tìm kiếm toàn cục `Ctrl + K`** | Gọi `GET /api/lms/search` (`/v1/student/search`) kết hợp lọc nhanh khóa học cục bộ, hỗ trợ phím `↑ / ↓ / Enter / ESC`. | Gõ 2 ký tự là nhảy thẳng tới đúng khóa học, buổi học hoặc bài học trong toàn bộ hệ thống. |
| **Cột danh sách khóa học (Sidebar) đóng/mở** | Thu gọn/mở rộng, lọc theo *Đang học / Tất cả / Đã xong*, tìm kiếm tên môn, nút **`Chọn tất cả đang học`**. | Tiết kiệm không gian cho VS Code Mini và chọn nhanh nhiều môn để unlock song song. |

---

## 2. Unlock Tiến Độ (`SessionWorkspace`)

| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **Tách riêng màn hình `Trang Chủ` và `Unlock Tiến Độ`** | Khi chưa chọn môn ở tab Unlock, hiển thị màn hình chờ chọn khóa rõ ràng (không nhảy nhầm về Trang Chủ). | Điều hướng rõ ràng, không gây nhầm lẫn khi thao tác. |
| **1-Click `UNLOCK TẤT CẢ` (Auto-Sync)** | Tự động mở bài học, hoàn thành video (đúng ngưỡng server **3×** + buffer `+250ms`), bài đọc, Flashcard và AI giải & nộp Quiz theo đúng thứ tự. | Đồng bộ cả khóa học trong 1 nút bấm, không phải click thủ công từng bài. |
| **Unlock song song nhiều khóa học (`multi-sync-run`)** | Cho phép tick nhiều môn ở cột trái và chạy đồng thời để chồng thời gian chờ video lên nhau. | Giảm tổng thời gian unlock gấp **2–3 lần** so với chạy tuần tự từng môn. |
| **Chạy song song các bài học đã mở & bỏ qua mục không bắt buộc** | Chạy `Promise.all` cho các bài đã mở, tự bỏ qua các phần `required === false`, tự bỏ qua `translate.Lesson` / Flashcard 404 không có dữ liệu. | Tốc độ tối đa, không bị kẹt hay báo lỗi oan bởi bài phụ chưa xuất bản. |
| **Tối ưu tốc độ bước phụ** | Flashcard chạy batch **`12 thẻ/lượt`** (`delayMs: 20ms`), poll bài đọc/quiz nhanh hơn **~45%** (`650 → 900 → 1200ms`), buffer đọc `+0.25s`, `delayMs` mặc định `15ms`. | Hoàn thành nhanh các phần phụ mà vẫn giữ độ ổn định cao, hạn chế lỗi mạng. |
| **Tự động mở khóa Flashcard** | Quét và đánh dấu đã thuộc toàn bộ bộ Flashcard của buổi học đang mở (có nút riêng **`Flashcard (N)`**). | Xử lý nhanh yêu cầu Flashcard mà không cần lật tay từng thẻ. |
| **AI giải Quiz tự động (kèm ngữ cảnh bài đọc)** | Truyền nội dung bài đọc (`readingContext`) cho AI trước khi giải Quiz; hỗ trợ **giải ngầm 1-click** hoặc **mở QuizModal** xem chi tiết trước khi nộp. | Tăng độ chính xác đáp án, tránh tốn lượt `maxAttempts` nhờ cơ chế kiểm tra đủ câu trước khi nộp. |
| **Kho Slide & Tài nguyên buổi học** | Gọi `session-slides` + `class-resources` gộp vào ngăn kéo **`Slide & Tài liệu (N)`** có ô tìm kiếm và nút **`Slide`** ngay trên từng buổi. | Xem/tải nhanh toàn bộ slide bài giảng mà không cần mở lại tab LMS. |
| **Lối tắt sang Bài Tập từng buổi** | Nút **`Bài tập`** ngay trên mỗi dòng buổi học đã mở. | Mở thẳng đúng đề BTVN của buổi đó trong tab Bài Tập & GitHub. |

---

## 3. Quiz Đầu Giờ / Cuối Giờ (`ClassQuizWorkspace`)

| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **Live Radar canh Quiz (5 giây/lần)** | Quét liên tục các lớp đang theo học qua `/v1/student/class-quiz-sessions/current`. | Phát hiện ngay khoảnh khắc giảng viên bấm mở đề `PRE_CLASS` / `POST_CLASS`. |
| **Chế độ tự AI giải & nộp ngay khi mở đề** | Tùy chọn bật tự động giải và nộp ngay khi Radar bắt được phiên quiz `ACTIVE`. | Phản hồi cực nhanh trong giờ học trực tiếp, không lỡ thời gian làm bài. |
| **Lịch sử & Làm lại (Retake)** | Quét toàn bộ lịch sử quiz đầu/cuối giờ theo môn (batch song song **`24 buổi/lượt`**, `delayMs: 0ms`, cache FE 3 phút / BE 2 phút) và hỗ trợ nộp lại nếu còn quyền retake. | Tra cứu điểm nhanh chóng và tải lại cực nhanh khi chuyển giữa các môn. |

---

## 4. Bài Tập & GitHub + VS Code Mini (`HomeworkWorkspace`)

### 4.1. Đề bài đầy đủ, tốc độ tải & bộ lọc AI
| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **Đồng bộ đề bài đầy đủ + ảnh thật qua Token** | Gọi song song `getHomeworkById(hwId)` cho từng bài bằng token người dùng (`HomeworkDescriptionView.tsx`). | Hiển thị **100% nội dung đầy đủ**, tiêu đề, bảng, khối code, danh sách, **ảnh minh họa thật** (click phóng to toàn màn hình), link và tệp đính kèm. |
| **Bộ lọc gạch bỏ câu quy định AI / 0đ** | Tự động phát hiện và gạch bỏ trực quan (`ĐÃ GẠCH BỎ`) các dòng quy định AI/0đ; cho phép nhập thêm cụm từ tùy chỉnh. | Kiểm soát rõ phần nào đã được loại bỏ khỏi prompt trước khi gửi AI. |
| **Tách gọn 3 tab cột trái** | Chia rõ **`Đề bài`** · **`Nhận xét & Lỗi`** · **`Lịch sử (N)`** thay vì dồn dọc 1 cột dài. | Giao diện thoáng, dễ đọc, tập trung đúng việc đang làm. |
| **Tối ưu tốc độ chuyển buổi & bài** | Batch quét **`24 buổi/lượt`** (`delayMs: 0ms`), cache RAM + `sessionStorage` + BE cache, **tải trước ngầm + khi di chuột (hover prefetch)**, giữ nguyên code đang gõ theo từng bài (`HW_FILES_DRAFT_CACHE`), sửa vòng lặp `handleScanCourse` khi đổi chip buổi. | Chuyển qua lại giữa các buổi/bài gần như **0ms**, không giật lag hay nhảy ngược về bài cũ. |
| **Hỗ trợ bốc thêm bài tập (`order`)** | Cho phép chọn thêm bài từ danh sách `order-options` nếu buổi học cho phép. | Thao tác trọn gói ngay trên web, không cần chuyển qua lại LMS. |

### 4.2. Nhận xét giảng viên, AI Phân tích dòng lỗi & Đối chiếu Code
| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **Hiển thị nhận xét giảng viên (`teacher-reviews`)** | Tự động tải song song nhận xét giảng viên, điểm, trạng thái (`Chưa hoàn thành / Cần sửa`) và nhận xét chung buổi học. | Biết ngay bài nào cần sửa và giảng viên yêu cầu gì. |
| **Tự so sánh code cũ với nhận xét GV (chỉ text)** | Khi mở bài bị đánh chưa hoàn thành/có nhận xét, AI tự đọc code cũ (chế độ **chỉ đọc**) và chỉ ra **đúng tên tệp, số dòng `L_x–L_y`, đoạn code sai, `Tại sao sai:` và `Cách sửa:` bằng text** (`POST /api/ai/analyze-review`). | Hiểu rõ gốc rễ lỗi trước khi quyết định sửa; **không tự sửa code** trừ khi bạn bấm nút. |
| **Nút `AI Tự sửa code` + Đối chiếu Trước / Sau** | Chụp snapshot code cũ trước khi sửa, gửi cả nhận xét GV + danh sách dòng lỗi AI phân tích cho AI sửa chính xác; sau khi sửa tự hiện khung **`- dòng cũ` / `+ dòng mới`** và tự mở Diff song song. | Dễ kiểm chứng từng thay đổi của AI trước khi push/nộp bài, không bị xóa mất code đúng. |
| **Nút `Đối chiếu (Diff)` luôn sẵn sàng** | Gắn trực tiếp trên thanh công cụ VS Code Mini kèm nhãn **`← Code cũ (bản gốc trước khi sửa)` ↔ `Code mới (sau khi sửa) →`**. | So sánh trực quan mọi thay đổi (kể cả khi sửa tay hoặc AI sửa). |

### 4.3. VS Code Mini, Chạy Test Python thật & GitHub PAT
| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **Trình soạn code Monaco (VS Code Mini)** | Đầy đủ cây thư mục `Explorer`, tô màu cú pháp, `Minimap`, `DiffEditor`, Terminal tích hợp và chế độ **Phóng to toàn màn hình (`⛶`)** render qua Portal (`z-index: 9998`, nhấn `ESC` để thoát). | Viết/sửa/so sánh code như trên VS Code thật ngay trên trình duyệt, không bị thanh menu web che mất công cụ khi phóng to. |
| **Chạy file test Python thật (khóa chỉ đọc)** | Chạy `pytest -v` / `unittest -v` / `python` với **chỉ** các file test có sẵn (`test_*.py`, `*_test.py`, `kiem_tra*.py`, `tests.py`), khóa cứng không cho AI sửa file test và hiện từng case đạt/lỗi + nút **`Gửi lỗi cho AI tự sửa`**. | Đảm bảo kết quả chấm sát thực tế, không bị làm giả hoặc sửa đề test. |
| **Terminal Run hỗ trợ `stdin`** | Chạy thử trực tiếp file `.py` đang mở với dữ liệu đầu vào `input()` tùy chỉnh. | Kiểm tra nhanh kịch bản nhập xuất bàn phím ngay trong web. |
| **AI giải bài tập nối tiếp code cũ (Incremental Mode)** | Tự đọc file có sẵn trong repo/folder trước khi giải để **viết tiếp phần còn thiếu** (không ghi đè mất code cũ), kiểm soát hoàn chỉnh tránh `TODO`/`pass` sót và bảo vệ tuyệt đối file test. | An toàn với bài tập làm nhiều phần trên cùng một repo. |
| **Quản lý GitHub PAT nâng cao** | Liệt kê repo có sẵn theo token (có tìm kiếm, ghim sao & gần đây), cây folder con đóng/mở nhiều cấp, tùy chỉnh commit message, đẩy 1 commit gọn bằng Git Data API và **tách riêng nút `Push GitHub` với `Nộp lên LMS`**. | Chủ động kiểm tra repo/folder/commit trước khi nộp chính thức lên LMS. |

---

## 5. Trang Hướng Dẫn trực quan (`TokenGuidePage`)

| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **8 hình ảnh minh họa Chrome có mũi tên chi tiết** | Bao phủ đủ: **LMS Bookmarklet 1-Click**, **LMS F12 → Cookies**, **LMS dự phòng qua tab Network**, **Tạo GitHub PAT (`repo`)**, **Copy & kết nối GitHub**, **Lấy Gemini API Key**, và **Đồng bộ `RKSYNC` Máy tính ↔ Điện thoại**. | Người mới làm theo từng mũi tên `(1) → (2) → (3) → (4)` là kết nối được ngay mà không bị nhầm. |
| **Bộ lọc chủ đề & Lightbox phóng to** | Lọc theo từng dịch vụ (`LMS / GitHub / AI / Đồng bộ`); click ảnh mở phóng to qua Portal (`z-index: 9999`), hỗ trợ phím `← / → / ESC`. | Xem rõ từng dòng chữ trên cả màn hình máy tính lẫn điện thoại. |
| **Dùng 100% token mẫu đã che** | Tất cả hình ảnh đều dùng giá trị giả định và được cấu hình loại trừ `/guides/` trong `web/vercel.json`. | Tuyệt đối không lộ thông tin cá nhân khi deploy public. |

---

## 6. Cài Đặt (`SettingsPanel`), Đồng bộ & Độ tin cậy

| Chức năng | Tác dụng | Lợi ích cho người dùng |
|---|---|---|
| **Lấy & dán nhanh 1-Click cho cả 3 khóa** | Bookmarklet kéo thả + Smart Paste (tự tách JSON `{accessToken, refreshToken}`) cho LMS; nút mở thẳng trang tạo GitHub PAT (điền sẵn tên & tick `repo`) và Google AI Studio kèm nút **`Dán & Kết nối / Test ngay`**. | Rút gọn tối đa thao tác cấu hình ban đầu. |
| **Đồng bộ nhanh Máy tính ↔ Điện thoại (`RKSYNC`)** | Xuất/nhập trọn bộ 3 khóa (LMS + GitHub + AI) qua 1 chuỗi mã `RKSYNC:...`. | Chỉ cấu hình trên máy tính 1 lần, dán sang điện thoại trong 1 giây. |
| **Đa key AI xoay vòng tránh lỗi `429`** | Hỗ trợ dán nhiều Gemini API Key cách nhau dấu phẩy, chế độ `auto-fastest` tự chuyển model/key khi quá tải hoặc timeout. | Giảm lỗi nghẽn AI khi giải nhiều bài hoặc nhiều quiz liên tiếp. |
| **Quản lý `api/.env` (khi chạy local)** | Đọc/lưu token cục bộ và xóa phiên trình duyệt nhanh. | Tiện lợi cho cả chế độ chạy local lẫn cloud. |
| **Live API Request / Response Log** | Ngăn kéo log thu gọn ở chân trang, hiển thị trạng thái HTTP, thời gian `ms` và nội dung phản hồi/lỗi của từng request. | Dễ theo dõi tốc độ và bắt đúng lỗi ngay khi mạng chập chờn. |
| **Chống lỗi mạng & bảo vệ riêng tư Proxy** | Ép DNS **IPv4-first** cho Node 22 Docker trên Render, tự retry tối đa 3 lần cho request `GET` khi gặp lỗi mạng tạm thời, proxy Vercel lọc bỏ header IP gốc (`x-forwarded-for`, `x-real-ip`...) và bỏ `content-length` tránh cắt cụt JSON. | Chạy ổn định trên Render + Vercel, không còn lỗi cắt JSON khi đăng nhập hay treo 10s vì IPv6. |

---

## Gợi ý sử dụng để đạt tốc độ cao nhất
1. **Lần đầu dùng:** Mở tab **`Hướng Dẫn`** → thiết lập đủ 3 khóa trong **`Cài Đặt`** (nên kèm **Refresh Token** để tự gia hạn ngầm).
2. **Khi dùng trên điện thoại:** Bấm **`Copy Mã Đồng Bộ (RKSYNC)`** trên máy tính rồi dán sang điện thoại.
3. **Khi unlock nhiều môn:** Tick các môn đang học ở cột trái → bấm **`Unlock song song`** để chồng thời gian chờ video lên nhau.
4. **Khi sửa BTVN bị nhận xét:** Mở tab **`Nhận xét & Lỗi`** đọc phân tích dòng sai (chỉ text) → bấm **`AI Tự sửa code`** → xem khung **Đối chiếu Trước / Sau** và nhấn **`⛶`** phóng to VS Code Mini để kiểm tra trước khi Push & Nộp.
