# Vận hành lịch học Microservices

Chủ repo đã cho phép lịch09:15 Asia/Ho_Chi_Minh làm một bài tiếp theo trong
`curriculum.json`, có PR và squash merge sau test/review/CI đạt. Lộ trình hữu
hạn110 bài (bổ sung bài13–15 ngày2026-11-02 và bài16–20 theo yêu cầu chạy thêm
năm bài ngày2026-11-03 và bài21–25 theo yêu cầu đã chốt ngày2026-11-04
của chủ repo; bài26–30 theo yêu cầu chạy năm bài ngày2026-11-05 và bài31–35 theo yêu cầu chạy năm bài ngày2026-11-06 và bài36–40 theo yêu cầu chạy tiếp năm bài ngày2026-11-08 và bài41–45 theo yêu cầu chạy năm bài ngày2026-11-09 và bài46–50 theo yêu cầu chạy năm bài ngày2026-11-10 và bài51–55 theo yêu cầu chạy tiếp năm bài ngày2026-11-11 và bài56–60 theo yêu cầu chạy năm bài ngày2026-11-12 và bài61–65 theo yêu cầu chạy năm bài ngày2026-11-13 và bài66–70 theo yêu cầu thêm năm bài mới ngày2026-11-16; bài71–75 ngày2026-11-17 và bài76–80 theo yêu cầu chạy tiếp năm bài ngày2026-11-18);
không tự gia hạn,
không tạo bài để đủ quota. Không sửa repo thuật toán
hoặc cron09:00. Máy tắt vào giờ chạy thì bỏ lỡ lượt đó, không chạy bù hàng loạt.

## Bản đã cài

```text
~/.local/share/microservices-from-scratch/daily.py
~/.local/share/microservices-from-scratch/checkout/
~/.local/share/microservices-from-scratch/state.json
~/.local/share/microservices-from-scratch/daily.log
```

Controller là bản đã review, **không tự cập nhật từ repo**. Máy cần Linux,
bubblewrap, Docker daemon, Node24/npm, Python, git, gh và Codex CLI0.165.0+
đã đăng nhập (cần hỗ trợ named permissions profiles).
Cron được cài PATH trỏ đến Node của máy; khi chuyển/xóa phiên bản Node cần cập
nhật PATH của job. Codex dùng đăng nhập ChatGPT hiện có và tiêu thụ hạn mức của
tài khoản; không cần đặt API key trong repo/crontab.

## Trình tự một lượt

1. Lấy khóa, kiểm tra trạng thái lần trước; thành công cùng ngày thì bỏ qua.
2. Xác minh tài khoản `dattk2002`, mọi fetch/push URL, checkout sạch và main
   đúng base mới fetch. Gặp bài dở/PR hằng ngày còn mở thì dừng.
3. Chọn một bài chưa làm. Worker chỉ thêm README/manifest/.mts trong thư mục
   mới, không thay package, workflow, bài cũ hay curriculum; có giới hạn file/byte.
4. Trước worker, controller chạy guard tests với cache Python riêng. Worker Codex
   chạy trong PID namespace; filesystem mặc định từ chối đọc, chỉ cấp đọc repo và
   toolchain, chỉ ghi thư mục bài mới. Repo còn được mount chỉ đọc ngoài thư mục
   đó; không thể cấy bytecode vào controller/tests. Công cụ không được đọc
   auth.json, cấu hình gh hay SSH, không có mạng và không nhận token qua env.
   TDD unit test không dùng socket; log được giới hạn ngay trong lúc chạy.
5. Controller chạy tsc + toàn bộ HTTP integration trong Docker
   non-root, source/root chỉ đọc, network none (loopback riêng), không home,
   token hoặc Docker socket, có giới hạn memory/CPU/PID. Node compile cache chỉ nằm
   trong tmpfs `/tmp` riêng của container và được truyền rõ ràng cho child service;
   cache bị hủy cùng container, không tái sử dụng qua lượt chạy. Container theo UUID được
   dọn trong finally nếu Docker CLI timeout; không dọn container của ứng dụng khác.
   Ngân sách mặc định cho toàn bộ tsc + test là 600 giây; deadline riêng của
   từng request/test và giới hạn memory/CPU/PID giữ nguyên. Hết ngân sách vẫn
   dừng cả nhóm tiến trình và dọn đúng container thuộc lượt chạy đó.
6. Codex read-only review thực tế file mới. Chưa được duyệt thì không publish.
7. Ghi state bền trước push/tạo PR/merge, chờ CI đúng head và base chưa đổi,
   squash giữ trailer `Co-authored-by: OpenAI Codex <codex@openai.com>`.
8. Xác minh PR thật sự MERGED rồi ghi thành công. Bất kỳ trạng thái dở/không
   chắc chắn nào cũng được giữ lại để kiểm tra, không tự phát lại thao tác ghi.

## Kiểm tra kiểu TypeScript

`npm run typecheck` đọc toàn bộ chương trình theo `tsconfig.json`, kể cả thư viện kiểu
và mô-đun được import. Sau bước kiểm tra cấu hình, cú pháp và khai báo toàn cục,
`automation/typecheck.mjs` chạy tuần tự từng tiến trình Node với giới hạn heap 320 MiB.
Mỗi tiến trình nạp lại cùng chương trình, đối chiếu danh sách tệp rồi kiểm tra kiểu
cho tối đa 50 tệp. Cách này giữ được khai báo toàn cục giữa các bài và giải phóng
bộ nhớ của trình kiểm tra kiểu sau mỗi nhóm.

## Kiểm tra và dừng

```sh
python3 ~/.local/share/microservices-from-scratch/daily.py --check
crontab -l
```

`--check` không gọi Codex hoặc ghi GitHub; có thể tạo thư mục state/file khóa.
Nếu hôm nay đã hoàn tất, lệnh báo bỏ qua. Để dừng, dùng `crontab -e`, chỉ xóa dòng
có nhãn `microservices-from-scratch-daily`, giữ các job khác.

## Khi có lỗi

Đọc `daily.log`, `YYYY-MM-DD-implementation.log`, `YYYY-MM-DD-review.log`,
`YYYY-MM-DD-review.json` và `state.json`. Đối chiếu branch/PR/head/merge commit
trên GitHub trước khi quyết định tiếp tục. Không xóa state rồi chạy lại mù quáng,
không reset hard hoặc xóa bài dở. Base thay đổi, CI lỗi hay review từ chối đều
để nguyên công việc; sửa trong phiên có giám sát rồi mới khôi phục lịch.

Kiểm thử controller và runner từ repo:

```sh
make test
```

Hai test Docker thật kiểm tra source chỉ đọc/mạng ngoài bị chặn/loopback dùng
được và cleanup container khi timeout. Node HTTP tests chạy ở tiến trình riêng,
không phải chỉ kiểm tra mock của client.

Ngày 2026-11-19, chủ repo yêu cầu thêm đúng năm bài 81–85 (SSE replay, HTTP Range, gzip có giới hạn, rendezvous hashing, stale-while-revalidate) và hoàn tất các bài còn mở. Lộ trình hữu hạn 85 bài, không tự gia hạn. Tổng ngân sách tsc + test Docker được chủ repo duyệt tăng lên 240 giây; deadline từng request/test và giới hạn CPU/RAM/PID/cô lập giữ nguyên.

Ngày 2026-11-20, chủ repo yêu cầu thêm đúng năm bài 86–90: TCP framing, HTTP/2 multiplexing, revision long polling, JSON Merge Patch và Content-Digest trong HTTP trailers. Lộ trình hữu hạn 90 bài, không tự gia hạn. Ngân sách Docker 240 giây và các giới hạn request/test, CPU/RAM/PID/cô lập giữ nguyên.

Ngày 2026-11-24, chủ repo xác nhận thêm đúng năm bài 91–95: thương lượng nội dung bằng Accept, Expect: 100-continue, HTTP qua Unix socket, redirect có allowlist và deadline toàn chuỗi, và HTTP/2 GOAWAY. Lộ trình hữu hạn 95 bài, không tự gia hạn. Giữ nguyên ngân sách Docker 240 giây và các giới hạn request/test, CPU/RAM/PID/cô lập.

Ngày 2026-11-28, chủ repo xác nhận thêm đúng năm bài 96–100: danh tính dịch vụ bằng mTLS, kiểm soát luồng HTTP/2, DNS cache theo TTL, WebSocket có giới hạn và heartbeat, và worker threads với hàng đợi CPU có giới hạn. Lộ trình hữu hạn 100 bài, không tự gia hạn. Controller hỗ trợ riêng mã bài 100 bên cạnh mã hai chữ số; không nhận mã ba chữ số khác. Bài 96 được kiểm tra, review và push trước khi triển khai bài 97. Giữ nguyên ngân sách toàn bộ tsc + test Docker 360 giây cùng deadline request/test và giới hạn CPU/RAM/PID/cô lập.

Ngày 2026-11-30, chủ repo duyệt đúng năm bài 101–105: JSON Patch nguyên tử, nhân bản log theo đa số trong leader epoch cố định, kiểm chứng linearizability, Authorization Code với PKCE S256, và xoay vòng chứng chỉ có overlap hữu hạn. Thiết kế và kế hoạch trong docs/superpowers/ được duyệt trước triển khai. Lộ trình hữu hạn 105 bài; ID chỉ mở thêm 101–105, không nhận 106 hoặc mã ba chữ số khác. Giữ nguyên ngân sách toàn bộ Docker 360 giây cùng mọi deadline request/test và CPU/RAM/PID/cô lập. Bài 101 phải được test, review và push trước khi author bài 102–105; mỗi PR một bài, CI đúng head và squash có Codex credit.

Ngày 2026-12-02, chủ repo cho phép thực hiện đúng năm bài 106–110 theo thiết kế đã review: JWT/JWKS và rollover, DPoP, token introspection/revocation, token exchange/delegation và device authorization. Lộ trình hữu hạn110 bài, không tự gia hạn; bài111 vẫn bị từ chối. Bài106 được kiểm tra, review và push trước khi author107–110 bắt đầu. Giữ nguyên Docker360 giây, deadline request/test và giới hạn CPU/RAM/PID/cô lập.

Ngân sách hiện hành cho toàn bộ typecheck và test Docker là 600 giây; job CI có tối đa 15 phút để bao gồm cài đặt, guard tests và dọn dẹp. Các giới hạn 512 MiB, 2 CPU, PID, mạng cô lập và deadline từng request/test giữ nguyên. Các mốc 360 giây ở phần lịch sử mô tả cấu hình trước điều chỉnh. Xem [phạm vi điều chỉnh](../docs/superpowers/plans/2026-12-14-check-budget-amendment.md).

Controller chờ trạng thái CI tối đa 20 phút: bao trọn job 15 phút và tối đa 5 phút chờ hàng đợi. Hết thời gian vẫn giữ PR mở để kiểm tra, không tự phát lại thao tác merge.
