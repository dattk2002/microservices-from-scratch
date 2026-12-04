# microservices-from-scratch

Học Microservices từ nền tảng bằng **TypeScript/Node.js**, qua từng bài thực hành
chạy được, có kiểm thử tự động và giải thích tiếng Việt.

## Bắt đầu

- Node.js24.12+ thuộc nhánh24, npm, Python3.9+, Make.
- Docker đang chạy và tài khoản hiện tại dùng được Docker.
- Linux với bubblewrap và util-linux cho `make test`/lịch tự động; test dịch vụ chạy trong Docker.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check                 # Typecheck nghiêm ngặt + unit/HTTP integration
make test                     # Guard tests + tất cả bài trong Docker cô lập
```

Không có dependency runtime: dịch vụ dùng HTTP, fetch và test runner tích hợp.
TypeScript được **kiểm tra kiểu bằng tsc**, rồi Node chạy `.mts` bằng type stripping.

## Bài học

- [01 — Ranh giới dịch vụ và HTTP](lessons/01-service-boundaries-http/README.md)
- [Lộ trình hữu hạn110 bài](curriculum.json): hợp đồng API, dữ liệu riêng,
  deadline, idempotency, retry, circuit breaker, correlation log, gateway,
  graceful shutdown, outbox, saga, bulkhead, rate limiting, CQRS, cache-aside,
  job bất đồng bộ, xác thực dịch vụ, metrics, chuyển đổi Strangler Fig, discovery,
  optimistic concurrency, tracing, schema migration, event sourcing, dead-letter,
  tiến hóa schema sự kiện, phân trang keyset, anti-corruption layer và hedging.
  Bài hoàn chỉnh được thêm lần lượt trong `lessons/`.

Mỗi bài có `lesson.json`, mã nguồn, test gọi HTTP giữa các tiến trình thật,
hướng dẫn chạy, ví dụ, phân tích lỗi/đánh đổi và bài tự luyện. Không cần chạy
các bài trước để chạy một bài sau. Xem lịch sử PR để theo dõi từng phần thực hành.

## Chạy bài01 bằng Docker Compose

```sh
docker compose -f compose/01-service-boundaries.yaml up --build --wait
curl http://127.0.0.1:3101/products/pencil
curl -i http://127.0.0.1:3102/orders \
  -H 'Content-Type: application/json' \
  -d '{"productId":"pencil","quantity":2}'
docker compose -f compose/01-service-boundaries.yaml down
```

Catalog và Orders là hai container riêng. Chỉ mở cổng trên loopback của máy;
không có tài nguyên cloud hoặc dịch vụ trả phí. Bài01 lưu dữ liệu trong RAM,
chưa có lưu bền, xác thực hay idempotency; các bài sau giải quyết từng phần.

## Lịch học09:15

Lịch **09:15 Asia/Ho_Chi_Minh** dùng Codex đã đăng nhập để làm tối đa một bài
tiếp theo trong curriculum, chạy test cô lập, review độc lập, tạo PR, chờ CI
đúng commit rồi merge. Giữ trailer đồng tác giả Codex. Nếu có lỗi hoặc bài dở,
giữ nguyên công việc để kiểm tra; hết lộ trình thì dừng.

Máy cài lịch cần bật/có mạng, Docker chạy và Codex/GitHub CLI còn đăng nhập.
Lượt chạy dùng hạn mức Codex hiện có; không lưu token trong repo hoặc crontab.
Lịch mới độc lập với repo thuật toán lúc09:00; không chạy bù hàng loạt khi máy tắt.

Xem [vận hành, dừng lịch và khôi phục](automation/README.md).

Ngày 2026-11-19, chủ repo yêu cầu thêm đúng năm bài 81–85 (SSE replay, HTTP Range, gzip có giới hạn, rendezvous hashing, stale-while-revalidate) và hoàn tất các bài còn mở. Lộ trình hữu hạn 85 bài, không tự gia hạn. Tổng ngân sách tsc + test Docker được chủ repo duyệt tăng lên 240 giây; deadline từng request/test và giới hạn CPU/RAM/PID/cô lập giữ nguyên.

Ngày 2026-11-20, chủ repo yêu cầu thêm đúng năm bài 86–90: TCP framing, HTTP/2 multiplexing, revision long polling, JSON Merge Patch và Content-Digest trong HTTP trailers. Lộ trình hữu hạn 90 bài, không tự gia hạn. Ngân sách Docker 240 giây và các giới hạn request/test, CPU/RAM/PID/cô lập giữ nguyên.

Ngày 2026-11-24, chủ repo xác nhận thêm đúng năm bài 91–95: thương lượng nội dung bằng Accept, Expect: 100-continue, HTTP qua Unix socket, redirect có allowlist và deadline toàn chuỗi, và HTTP/2 GOAWAY. Lộ trình hữu hạn 95 bài, không tự gia hạn. Giữ nguyên ngân sách Docker 240 giây và các giới hạn request/test, CPU/RAM/PID/cô lập.

Ngày 2026-11-25, kiểm tra CI của bài 91 chạm ngân sách toàn bộ 240 giây khi còn chạy bài cũ. Ngân sách tsc + test Docker tăng lên 360 giây để kiểm tra đủ lộ trình 95 bài; mức song song vẫn là 2, deadline từng request/test và giới hạn CPU/RAM/PID/cô lập giữ nguyên.

Ngày 2026-11-28, chủ repo xác nhận thêm đúng năm bài 96–100: danh tính dịch vụ bằng mTLS, kiểm soát luồng HTTP/2, DNS cache theo TTL, WebSocket có giới hạn và heartbeat, và worker threads với hàng đợi CPU có giới hạn. Lộ trình hữu hạn 100 bài, không tự gia hạn. Controller hỗ trợ riêng mã bài 100 bên cạnh mã hai chữ số; không nhận mã ba chữ số khác. Bài 96 được kiểm tra, review và push trước khi triển khai bài 97. Giữ nguyên ngân sách toàn bộ tsc + test Docker 360 giây cùng deadline request/test và giới hạn CPU/RAM/PID/cô lập.

Ngày 2026-11-30, chủ repo duyệt đúng năm bài 101–105: JSON Patch nguyên tử, nhân bản log theo đa số trong leader epoch cố định, kiểm chứng linearizability, Authorization Code với PKCE S256, và xoay vòng chứng chỉ có overlap hữu hạn. Thiết kế và kế hoạch trong docs/superpowers/ được duyệt trước triển khai. Lộ trình hữu hạn 105 bài; ID chỉ mở thêm 101–105, không nhận 106 hoặc mã ba chữ số khác. Giữ nguyên ngân sách toàn bộ Docker 360 giây cùng mọi deadline request/test và CPU/RAM/PID/cô lập. Bài 101 phải được test, review và push trước khi author bài 102–105; mỗi PR một bài, CI đúng head và squash có Codex credit.

Ngày 2026-12-02, chủ repo cho phép thực hiện đúng năm bài 106–110 theo thiết kế đã review: JWT/JWKS và rollover, DPoP, token introspection/revocation, token exchange/delegation và device authorization. Lộ trình hữu hạn110 bài, không tự gia hạn; bài111 vẫn bị từ chối. Bài106 được kiểm tra, review và push trước khi author107–110 bắt đầu. Giữ nguyên Docker360 giây, deadline request/test và giới hạn CPU/RAM/PID/cô lập.
