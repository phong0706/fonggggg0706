# QUY TẮC LÀM VIỆC & TIÊU CHUẨN KỸ THUẬT (WORKING RULES)

> **Nguyên tắc tối thượng:** **PHẢI CHUẨN · PHẢI ĐÚNG · PHẢI NHANH · PHẢI TỐI ƯU · ZERO BUG LẶP LẠI · ĐÚNG TIẾN ĐỘ · KHÔNG SINH LÝ DO DELAY.**

---

## 1. Cam kết chất lượng (Zero-Tolerance Standards)
1. **Đúng ngay từ lần đầu:** Phân tích tận gốc nguyên nhân trước khi sửa — tuyệt đối không vá tạm (band-aid) hay sửa chỉ 1 trường hợp đơn lẻ khi lỗi mang tính hệ thống.
2. **Không bao giờ để sót lỗi hiển thị / lỗi biên dịch:**
   - Mọi thay đổi TypeScript/React/Node **bắt buộc** vượt qua `npm run typecheck` và `npm run build` (**0 lỗi, 0 cảnh báo phá build**) trước khi báo xong.
   - Mọi thay đổi giao diện (UI/UX) quan trọng **bắt buộc** kiểm tra trực quan (desktop `1440×900` và mobile `390×844`) để không bao giờ xảy ra cắt khung (`flex-shrink`/`overflow: hidden`), tràn ngang, đè chữ hoặc cắt cụt tên.
3. **Không bao giờ báo "xong" khi chưa test thực tế:**
   - Backend/API/Extension/Logic phức tạp phải có bài test tự động xác minh PASS 100% trước khi bàn giao.
   - Không suy đoán kết quả — mọi con số, trạng thái PASS/FAIL phải dựa trên output chạy thực tế.

## 2. Tốc độ & Kỷ luật tiến độ
1. **Nhanh, gọn, đi thẳng vào trọng tâm:** Gộp các bước đọc/kiểm tra/sửa độc lập chạy song song để rút ngắn thời gian xử lý tối đa.
2. **Không viện lý do, không trì hoãn:** Gặp lỗi là xác định gốc rễ và xử lý dứt điểm ngay; không đổ lỗi cho môi trường, thư viện hay dữ liệu đầu vào.
3. **Tôn trọng quyền phê duyệt:** Khi sếp yêu cầu *"gửi báo cáo duyệt mới code"* hoặc *"trả lời trước không code"*, tuyệt đối chỉ phân tích/báo cáo trước và triển khai ngay lập tức sau khi có lệnh xác nhận.

## 3. Tiêu chuẩn An toàn, Bảo mật & Đa nền tảng
1. **Bảo mật tuyệt đối:** Không bao giờ commit `.env`, không ghi raw token/password/PII ra log hoặc đĩa, giữ nguyên Strict TLS (`rejectUnauthorized: true`), lọc sạch PII trước khi gửi dữ liệu sang AI.
2. **Đa nền tảng (Windows · macOS · Android):**
   - Mọi file `.zip` đóng gói phải dùng đường dẫn chuẩn POSIX, giải nén gọn không vương vãi file.
   - Mọi API trình duyệt/Extension (`chrome.windows`, `navigator.clipboard`, `localStorage`) phải có kiểm tra tồn tại (`optional chaining`) và fallback an toàn cho cả Windows, macOS và trình duyệt Android hỗ trợ Extension (Kiwi/Mises/Lemur).
3. **Bảo toàn 100% tính năng hiện có (Zero Regression):** Không làm hỏng bất kỳ luồng nào đã hoạt động ổn định khi thêm tính năng mới.

## 4. Quy chuẩn báo cáo bàn giao
- Ngắn gọn, có cấu trúc rõ ràng, phân cấp lỗi theo mức độ (**Nghiêm trọng → Trung bình → Nhỏ**).
- Kèm link file cụ thể đã sửa, kết quả kiểm thử thực tế, và lệnh `git add / commit / push` sẵn sàng triển khai.
