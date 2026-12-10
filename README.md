# Model Gateway

Gateway nhận key phụ và gọi Gemini, Claude, DeepSeek bằng key gốc do chủ server cấu hình. Ba tài khoản gốc vẫn chịu toàn bộ chi phí của các yêu cầu tương ứng.

## Chạy thử trên máy

1. Cài Node.js 22 trở lên và mở terminal trong thư mục `model-server`.
2. Sao chép `.env.example` thành `.env`, rồi nhập key gốc cho các nhà cung cấp muốn bật. Đặt `ADMIN_PASSWORD` tối thiểu 20 ký tự để đăng nhập web quản trị. Chỉ đặt file này ở nơi chạy server.
3. Chạy `npm start`. Mặc định server nghe ở `127.0.0.1:8787`.
4. Mở `http://127.0.0.1:8787/admin`, đăng nhập, chọn hạn và tạo key. Nếu muốn thao tác qua terminal, dùng các lệnh bên dưới.

```powershell
npm run key -- issue 1h gemini
npm run key -- issue 12h claude
npm run key -- issue 1d deepseek
npm run key -- issue 1w gemini
```

`24h` và `1d` cùng hết hạn sau 24 giờ. Chọn `gemini`, `claude` hoặc `deepseek` khi tạo key. Mỗi key mới chỉ dùng được với nhà cung cấp đó. Key cũ đã tạo trước bản này vẫn dùng chung ba nhà cung cấp cho đến khi hết hạn hoặc bị thu hồi. Lệnh tạo key in key phụ, ID thu hồi và thời điểm hết hạn theo UTC. Lưu key phụ ngay khi tạo. Thu hồi bằng `npm run key -- revoke <id>`.

Web quản trị kiểm tra quyền truy cập danh sách model bằng key gốc trước khi cấp key phụ. Khi kiểm tra thất bại, web báo lỗi và không lưu key mới. Bước này không gửi yêu cầu tạo nội dung. Để kiểm thử model, dùng lệnh ở phần làm mới danh sách model bên dưới.

Trong app mở **Cài đặt AI → Model Gateway**, nhập URL và dán từng key phụ vào ô Gemini, Claude hoặc DeepSeek tương ứng. Khi thử trên cùng máy, dùng `http://127.0.0.1:8787`.

## Dùng với bản app phát hành

### Triển khai trên Render

1. Giải nén `model-server-render.zip` và đưa các file đã giải nén vào thư mục gốc của một repository Git riêng. Bản ZIP chỉ chứa file cần triển khai. Giữ `api key ai.md`, `.env` và `.keys` trên máy bạn.
2. Trong Render chọn **New → Blueprint**, kết nối repository đó rồi chọn `render.yaml`. Cấu hình tạo Web Service trả phí với một ổ đĩa bền vững dung lượng 1 GB để giữ key phụ qua lần khởi động lại hoặc deploy. Gói Free có thể ngủ sau khi không có truy cập, còn bản này dùng gói trả phí để chạy liên tục. [Render Free](https://render.com/docs/free) · [Persistent Disks](https://render.com/docs/disks)
3. Nhập giá trị của `GEMINI_API_KEY`, `DEEPSEEK_API_KEY` và `ANTHROPIC_API_KEY` vào các ô secret Render yêu cầu. Biến trong `render.yaml` chỉ chứa tên, Render lưu giá trị trong môi trường của server. [Render Environment Variables](https://render.com/docs/configure-environment-variables)
4. Blueprint tự sinh `ADMIN_PASSWORD`. Mở tab **Environment** của service để xem hoặc đổi giá trị. Vào `https://<tên-service>.onrender.com/admin`, đăng nhập và chọn hạn để tạo key. Trang cũng cho phép xem hạn dùng và thu hồi. Nếu dùng tên miền riêng, đặt `ADMIN_ORIGIN` thành URL gốc HTTPS của tên miền đó.
5. Trong app, nhập URL gốc `https://<tên-service>.onrender.com` và key phụ vào ô của nhà cung cấp tương ứng trong **Cài đặt AI → Model Gateway**. Có thể mở `/healthz` để kiểm tra gateway đang chạy.

Nếu chạy trên nền tảng khác, cấu hình reverse proxy HTTPS, đặt `HOST=0.0.0.0` và trỏ `KEY_DIRECTORY` vào ổ đĩa bền vững. File `.env`, thư mục key và mã gateway nằm ngoài bộ cài Electron.

Tạo key riêng cho từng người hoặc nhóm cần thu hồi độc lập. Người giữ key phụ vẫn có thể gửi yêu cầu tính phí trong thời gian key còn hiệu lực. Giới hạn số yêu cầu của gateway giúp giảm lạm dụng, còn ngân sách chi tiêu nên được đặt trên từng tài khoản API gốc. Key hết hạn hoặc bị thu hồi sẽ từ chối yêu cầu mới.

Web quản trị lưu bản ghi key trên ổ đĩa theo ID băm, không dùng SQL. Mọi thao tác quản trị cần phiên đăng nhập. Phiên dùng cookie HttpOnly, SameSite Strict và Secure trên HTTPS. Các yêu cầu thay đổi dữ liệu kiểm tra Origin. Phần chặn phím tắt và che trang chỉ áp dụng khi trình duyệt chuyển sự kiện cho trang hoặc DevTools gắn cạnh làm thay đổi đủ kích thước cửa sổ. Quyền truy cập key vẫn do server quyết định. [Chrome DevTools](https://developer.chrome.com/docs/devtools/open) · [OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)

## Kiểm thử

Chạy `npm test` trong thư mục này. Bài thử dùng server HTTP cục bộ và giả lập ba dịch vụ để không phát sinh chi phí.

### Làm mới danh sách model

Menu trong app dùng danh sách model đã trả lời thành công qua API tạo nội dung. Khi đổi key gốc, chạy `npm run check-models` trong Shell của Render để kiểm tra lại. Lệnh gửi một yêu cầu văn bản ngắn cho mỗi model phù hợp nên có thể tính phí token. Kết quả chỉ ghi tên model, thời điểm kiểm tra và trạng thái nhà cung cấp. App lấy danh sách mới khi mở lại hoặc lưu cấu hình Gateway.

Với Claude qua gateway tương thích Anthropic như cấu hình Claude Code, đặt `CLAUDE_BASE_URL` và `CLAUDE_AUTH_MODE=bearer` trong Environment của Render. Token Bearer được lưu ở `ANTHROPIC_API_KEY`. Cấu hình mặc định dùng API chính thức với `x-api-key`. Dùng `npm run check-models -- claude` để kiểm tra riêng Claude và giữ kết quả Gemini, DeepSeek hiện tại.
# Giới hạn và nhật ký bảo mật

Gateway lưu bộ đếm theo phút trong `KEY_DIRECTORY` để giữ qua lần khởi động lại. Cần ổ đĩa lưu trữ bền vững và chỉ chạy **một instance**: tệp này không đồng bộ an toàn giữa nhiều tiến trình hoặc máy chủ. Mỗi key được phép tối đa 20 yêu cầu/phút, thêm giới hạn 120 yêu cầu/phút theo địa chỉ kết nối và giới hạn đăng nhập 8 lần/phút cho mỗi địa chỉ, 200 lần/phút tổng cộng. Nhật ký sự kiện được ghi ra stdout/stderr của dịch vụ, không ghi mật khẩu hoặc key gốc.

Địa chỉ kết nối là địa chỉ socket trực tiếp; gateway không tin `X-Forwarded-For` do người dùng có thể giả mạo. Sau proxy như Render, nhiều khách có thể cùng xuất hiện dưới địa chỉ proxy và cùng bị giới hạn. Cần cấu hình thêm rate limiting theo IP thực tại gateway/WAF đáng tin cậy; không xem bộ đếm này là bảo vệ đầy đủ trước tấn công phân tán. Giới hạn tốc độ không phải hạn mức token hay chi phí.

