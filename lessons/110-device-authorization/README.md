# 110 · Device grant và durable polling schedule

Bài này triển khai OAuth 2.0 Device Authorization Grant. Thiết bị xin hai mã.
Người dùng nhập mã ngắn để xác nhận ở một tiến trình khác. Thiết bị giữ mã dài
và poll theo lịch. Auth lưu lịch cùng quyết định trong SQLite để lần khởi động
sau tiếp tục xử lý grant cũ. Resource xác minh JWT bằng khóa công khai cục bộ.

## Chạy thử

Dùng Node.js nhánh 24 từ 24.12 trở lên trên Linux. Runtime chỉ dùng module có
sẵn của Node, gồm `node:sqlite`. Từ thư mục gốc, chạy `npm ci` để cài đúng bản
TypeScript và kiểu Node trước khi kiểm tra. `make test` của repo cần Linux,
Python 3, Make, `prlimit` và Docker. Test tích hợp dùng process group trên
Linux để dừng cả tiến trình con và các tiến trình do nó tạo.

Cửa sổ thứ nhất, từ thư mục gốc:

```bash
cd lessons/110-device-authorization
lab=$(mktemp -d)
printf '%s\n' "$lab"
node auth.mts --init "$lab/keys"
KEY_DIR="$lab/keys" DB_PATH="$lab/grants.sqlite" DEMO_CONTROL=1 PORT=0 node auth.mts
```

Cửa sổ thứ hai, dùng giá trị `lab` đã in:

```bash
cd lessons/110-device-authorization
read -r -p 'Đường dẫn lab: ' lab
KEY_DIR="$lab/keys" PORT=0 node resource.mts
```

Hai server báo `READY auth <port>` và `READY resource <port>`. Trước khi
chạy thiết bị, chuẩn bị cửa sổ duyệt và nhập sẵn cổng auth:

```bash
cd lessons/110-device-authorization
read -r -p 'Cổng auth: ' auth_port
read -r -p 'User code: ' user_code
node auth.mts --decision "http://127.0.0.1:$auth_port" "$user_code" approve
```

Để cửa sổ duyệt chờ ở lời nhắc `User code`. Trong cửa sổ khác, chạy thiết bị:

```bash
cd lessons/110-device-authorization
read -r -p 'Cổng auth: ' auth_port
read -r -p 'Cổng resource: ' resource_port
AUTH_ORIGIN="http://127.0.0.1:$auth_port" \
RESOURCE_ORIGIN="http://127.0.0.1:$resource_port" node device.mts
```

CLI ghi mã người dùng và URI ra stderr. Dán mã ngay vào cửa sổ duyệt.
Server cần ghi nhận quyết định trước lần poll cuối. Với nhịp 1 giây bình
thường, lần thứ năm đến sau khoảng 5 giây. Giới hạn 12 giây áp dụng cho
toàn bộ lần chạy và CLI có thể kết thúc sớm khi đã dùng hết 5 lượt poll.

Đổi `approve` thành `deny` cho lần thử từ chối với grant mới. Nếu thành công,
thiết bị in `{"value":"authorized"}` ra stdout. `GET /verify` trả hướng dẫn
tương ứng. Dừng tiến trình bằng Ctrl+C. Thử lại với cùng DB và khóa để giữ dữ
liệu hoặc tạo thư mục lab mới để bắt đầu với store rỗng.

## Hợp đồng

| Endpoint | Đầu vào | Thành công |
| --- | --- | --- |
| `POST /device_authorization` | Form `client_id=demo-device`, `scope=read:value` | JSON `device_code,user_code,verification_uri,expires_in,interval`, thời hạn 30 s, nhịp ban đầu 1 s |
| `GET /verify` | Không body hoặc query | JSON hướng dẫn chọn quyết định |
| `POST /decision` | JSON `{user_code,decision}`, chọn `approve` hoặc `deny` | JSON `{"state":"recorded"}` |
| `POST /token` | Form `client_id,grant_type,device_code`, grant type `urn:ietf:params:oauth:grant-type:device_code` | JSON `access_token,token_type,expires_in,scope`, Bearer, thời hạn 30 s |
| `GET /value` | Header `Authorization: Bearer …` | JSON `{"value":"authorized"}` |

Form chỉ nhận `application/x-www-form-urlencoded`, chấp nhận charset UTF-8
tường minh. Tất cả trường phải xuất hiện đúng một lần sau decode. JSON cũng
kiểm key trùng sau decode và kiểm schema từ dữ liệu chưa định kiểu. Mọi route
từ chối query. Đường dẫn được đối chiếu nguyên dạng và absolute-form phải dùng
authority cục bộ hợp lệ.

Hai endpoint OAuth trả lỗi `{"error":"mã_lỗi"}` và gửi
`Cache-Control: no-store`, `Pragma: no-cache` kể cả khi lỗi. 400 gồm
`invalid_request`, `invalid_client`, `unsupported_grant_type`, `invalid_grant`,
`expired_token`, `access_denied`, `authorization_pending`, `slow_down`.
Sai method trả 405 kèm `Allow`. Hết hạn đọc, quá cap và sai media trả
408/413/415 với `invalid_request`. Đầy store trả 503
`temporarily_unavailable`. Lỗi lưu trữ hoặc lỗi bất ngờ trả 500 `server_error`.

Route thường dùng `{error:{code,message}}` với message bằng code. Route chưa
đăng ký trả 404. Quyết định sai schema trả 400 `invalid_request`. Mã hợp lệ
về hình thức nhưng không có trong store trả 400 `invalid_user_code`.
Quyết định trái với trạng thái đã ghi, grant đã dùng hoặc hết hạn trả
409 `invalid_decision`. Từ lần thử thứ chín trong cửa sổ trượt một giây,
mỗi process trả 429 `rate_limited` trước khi lookup. Resource trả 401
`invalid_token` nếu thiếu hoặc sai JWT và 403 `insufficient_scope` nếu JWT
hợp lệ nhưng tập scope sai chính sách. Cả hai kèm thử thách
`WWW-Authenticate: Bearer error="…"`.

## Trạng thái và thời gian

Grant bắt đầu ở `pending`. Quyết định hợp lệ chuyển sang `approved` hoặc
`denied`. Lặp lại cùng quyết định khi grant còn hiệu lực trả cùng kết quả và
giữ nguyên lịch poll. Poll xét mã không tồn tại hoặc đã consume trước, tiếp
theo là hết hạn, sau đó mới đến từ chối và nhịp poll. Vì vậy một grant bị từ
chối rồi hết hạn trả `expired_token`, còn grant đã dùng trả `invalid_grant`.

Lần poll đầu được phép từ `issuedAt + 1000 ms`. Poll sớm tăng interval thêm
5000 ms và đặt lịch tiếp theo từ lúc poll hiện tại. Pending đến đúng lịch giữ
interval hiện hành và đặt lịch mới từ lần poll đó. Approval giữ nguyên lịch.
Chỉ approved còn hạn và đã đến lịch mới có thể mint. SQLite khóa ghi bằng
`BEGIN IMMEDIATE`, đọc bản ghi mới nhất, cập nhật có điều kiện rồi COMMIT.
Sau khi ký, store kiểm lại grant và khoảng hiệu lực `iat <= now < exp` của
token tại cùng một mẫu wall clock trước khi consume. Nếu đồng hồ lùi khiến
`iat` nằm trong tương lai dù grant vẫn tới lịch poll, giao dịch rollback và
trả `500 server_error`. Token chỉ đi ra sau COMMIT thành công.
Nếu kết nối đứt sau COMMIT, thiết bị
có thể mất token dù grant đã dùng. Thử lại không cấp thêm token.

Store giữ tối đa tám grant pending hoặc approved còn hạn và 16 bản ghi tổng
cộng. Thời điểm cấp grant quyết định quota sống, nên một grant vừa hết hạn
tự giải phóng quota đó ngay cả khi không có request chạm đến nó. Lịch sử
terminal vẫn chiếm quota 16 trong bài lab. DB lưu metadata gắn với fingerprint
khóa công khai, issuer và client. Giữ cả DB lẫn bộ khóa nếu cần restart.

SQLite lưu epoch millisecond cho created, expiry và next poll, giả định wall
clock của máy đáng tin cậy qua lần restart. Nếu đồng hồ nhảy, thời điểm hết
hạn hoặc lần poll hợp lệ có thể dịch theo. Deadline HTTP, khoảng chờ CLI và
rate limit nội bộ dùng đồng hồ đơn điệu. CLI có tối đa năm poll trong 12 giây,
chờ 5 giây nếu peer bỏ interval, cộng 5 giây sau `slow_down` và nhân đôi
khoảng chờ sau timeout kết nối. Lỗi terminal kết thúc flow. SIGTERM hủy
request hoặc timer đang chờ. Nếu nhận SIGTERM trong lúc chờ socket đóng sau
khi nhận phản hồi, CLI không in thông báo thành công. Với `--decision`, server
có thể đã commit quyết định trước khi lệnh bị hủy.

## Ranh giới lab

`DEMO_CONTROL=1` bật endpoint điều khiển phục vụ bài học, gắn với principal
cố định `demo-user`. Bản triển khai thực tế cần xác thực người dùng, xác nhận
thiết bị và scope, TLS, chính sách chống dò mã phân tán và quản lý vòng đời
khóa. Client ID là định danh công khai. Mã thiết bị dùng 32 byte ngẫu nhiên.
Mã người dùng dùng tám ký tự từ alphabet 32 ký tự. Mã thiết bị luôn nằm
trong body, còn URI xác minh lấy từ địa chỉ thật của auth. CLI chỉ hiển thị
mã người dùng và URI dành cho bước xác nhận.

JWT ES256 có `kid=issuer`, `iss=urn:lesson:110:issuer`,
`aud=urn:lesson:110:resource`, `sub=demo-user` và `scope=read:value`.
Resource chỉ cần khóa public đã provision. Nó xác minh đúng bytes JWS, kiểm
các claim và kiểm lại expiry tại điểm cấp quyền. Thư mục khóa mới ở mode
0700 và các file mode 0600. Đặt SQLite trong thư mục cục bộ do bạn quản lý.
Dữ liệu lab giữ device code để minh họa replay và consumption. Production
cần quyết định chính sách lưu trữ, dọn lịch sử và bảo vệ mã tại rest.

HTTP dùng loopback IPv4, một request trên mỗi kết nối, chỉ HTTP/1.1.
Giới hạn 8192 byte áp riêng cho header trên wire và payload sau transfer
decoding. Body inbound có 500 ms từ lúc nhận headers. Mỗi RPC outbound
có tối đa 500 ms tới hết body theo framing và còn chịu deadline tổng của CLI.
Device CLI dùng thời điểm nhận đủ body của `/value` để tính deadline HTTP.
Việc chờ socket đóng có thể kéo dài qua mốc 12 giây. Trước khi in
`authorized`, CLI vẫn kiểm lại hạn token theo wall clock và tín hiệu hủy.
Flow không cần đợi TCP FIN khi đã nhận đủ body. Transport từ chối redirect,
bytes peer thừa đã nhận, framing mâu thuẫn, compression, trailer, chunk
extension, Expect, Upgrade và CONNECT. Parser native có thể từ chối trước
khi handler tạo được JSON. Hai server phục vụ cục bộ và CLI chỉ gọi tuần tự.
Raw observer cùng adapter parser nhắm đến Node 24 và profile hẹp của bài.

## Kiểm tra và bài tập

Từ thư mục gốc:

```bash
npm run typecheck
node --test --test-timeout=15000 lessons/110-device-authorization/test/*.test.mts
npm run test:unit
npm run check
make test
git diff --check
```

- Dùng clock tiêm để dự đoán lần poll hợp lệ tiếp theo sau hai lần gọi sớm.
- So sánh replay trước và sau khi hết hạn đối với một grant đã consume.
- Thử restart auth giữa approval và poll, rồi kiểm tra lịch không đổi.
- Phác thảo quy trình dọn lịch sử giữ được thông tin cần thiết để phân biệt
  consumed, denied và expired trong khoảng thời gian đã cam kết.

Nguồn chính [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628),
[RFC 6749](https://www.rfc-editor.org/rfc/rfc6749),
[RFC 9112](https://www.rfc-editor.org/rfc/rfc9112) và
[RFC 7515](https://www.rfc-editor.org/rfc/rfc7515).

Node 24 có thể diễn giải sai HTAB cuối giá trị Transfer-Encoding. Bộ quan sát
đếm byte gốc rồi đổi HTAB thành SP tương đương chỉ trong giá trị header này
của request đầu, trước parser. Payload và extension headers giữ nguyên byte.
Phản hồi dùng framing đã kiểm chứng để kết thúc ở HTTP body EOF, không chờ TCP FIN.

Adapter Node 24 giữ `agent:false`: lấy và kiểm tra agent tạm của ClientRequest
để thu hồi cả socket chưa phát event `socket`. Mỗi lần gọi hủy agent riêng và
chờ request/socket đóng; không pool hoặc tái sử dụng kết nối.

Kiểm thử descendant cần PID 1 có chức năng reap orphan: fixture chỉ nhận diện
`init` (SysV init), `init` (SysV init), `systemd`, `docker-init`, `tini` hoặc `dumb-init` qua `/proc/1/comm` và kiểm tra
trước khi tạo descendant. Khi chạy trong container, dùng `--init`; `make test`
đã bật tùy chọn này. Container đặt Node hoặc shell làm PID 1 không thuộc môi
trường của ca kiểm thử đó. Xem [Docker về init và reap process](https://docs.docker.com/reference/cli/docker/container/run/#specify-an-init-process).

Deadline nhận body được phân loại bằng mốc EOF của framing trong wire observer, trước khi callback native hoặc continuation có thể chạy muộn. EOF phải đến trước cutoff; native parser vẫn phải hoàn tất và số byte decoded phải khớp trước khi route được gọi.

Wire observer ghi mốc headers, EOF và lỗi framing khi nhận batch byte. Budget nhận body bắt đầu ở wire header EOF. Inbound chờ native parser hoàn tất và payload khớp byte trước route. Outbound dùng status/header từ native response event và EOF từ raw framing đã kiểm tra, sau đó join request/socket; outbound không chờ native body end. EOF đúng hạn kết thúc timer body. Bodyless route nhận cả fixed-length và chunked dưới cùng budget rồi mới từ chối payload; declared length quá cap vẫn trả 413 ngay. Kiểm tra target đi trước route/method; HTTP version được kiểm tra sau route/method.
