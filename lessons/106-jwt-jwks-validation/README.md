# 106 · JWT/JWKS và rollover có thứ tự

Issuer ký access token với khóa riêng P-256. Resource kiểm tra chữ ký bằng khóa công khai từ JWKS của issuer đã cấu hình. CLI lấy một token, dùng token gọi resource và chỉ in kết quả cấp quyền.

```text
run ── POST /issue ──► issuer
run ── GET /value + Bearer ──► resource ── GET /jwks ──► issuer
```

## Chuẩn bị và chạy

Dùng Linux và Node **24.12 trở lên thuộc nhánh 24**. Runtime chỉ dùng module tích hợp của Node. Chạy `npm ci` ở thư mục gốc để cài compiler và type declarations đã pin. `make test` ở thư mục gốc cần Linux, Python 3, Make, `prlimit` (util-linux) và Docker chạy được cho môi trường kiểm thử cô lập.

Ở ba terminal, chuyển vào `lessons/106-jwt-jwks-validation`. Terminal 1 tạo bộ khóa demo trong thư mục mới, rồi chạy issuer:

```sh
demo_dir="$(mktemp -d)"
node issuer.mts --init "$demo_dir/keys"
KEY_DIR="$demo_dir/keys" PORT=4106 DEMO_CONTROL=1 TOKEN_TTL_SECONDS=2 node issuer.mts
```

Terminal 2 chạy resource:

```sh
ISSUER_ORIGIN=http://127.0.0.1:4106 PORT=4206 node resource.mts
```

Terminal 3 gọi CLI và quan sát rollover:

```sh
ISSUER_ORIGIN=http://127.0.0.1:4106 RESOURCE_ORIGIN=http://127.0.0.1:4206 node run.mts
curl -fsS http://127.0.0.1:4106/status
curl -fsS http://127.0.0.1:4106/rotation -H 'Content-Type: application/json' -d '{"action":"publish-new"}'
curl -fsS http://127.0.0.1:4106/jwks
curl -fsS http://127.0.0.1:4106/rotation -H 'Content-Type: application/json' -d '{"action":"sign-new"}'
sleep 2
curl -fsS http://127.0.0.1:4106/rotation -H 'Content-Type: application/json' -d '{"action":"retire-old"}'
```

CLI thành công in `{"value":"authorized"}`. Có thể đặt `PORT=0` để kernel chọn cổng, sau đó dùng cổng in ở dòng `READY issuer <port>` hoặc `READY resource <port>`. Origin phải là origin loopback cố định và hai vai trò dùng cổng khác nhau. Sau khi dừng hai server bằng Ctrl+C, xóa thư mục demo ở terminal 1 bằng `rm -r -- "$demo_dir"`.

## Hợp đồng và thứ tự đổi khóa

| Điểm vào | Hợp đồng |
| --- | --- |
| Issuer `GET /jwks` | 200 với `{keys:[...]}`, gồm một hoặc hai JWK công khai exact `{kty,crv,x,y,kid,use,alg}`. Giá trị ghim là EC, P-256, sig và ES256. Tọa độ base64url canonical dài 32 byte sau giải mã. |
| Issuer `GET /status` | 200 với `{active,published}`. Chỉ công bố ID khóa. |
| Issuer `POST /issue` | Chỉ có khi `DEMO_CONTROL=1`. JSON `{}` trả 200 với `{access_token,token_type,expires_in,scope}`, kiểu Bearer và scope `read:value`. TTL mặc định 30 giây, cấu hình từ 2 đến 30. Phản hồi của endpoint có `Cache-Control: no-store` và `Pragma: no-cache`. |
| Issuer `POST /rotation` | Chỉ có khi `DEMO_CONTROL=1`. JSON exact có một trường `action` với giá trị bên dưới. 200 trả cùng schema với status, 409 nếu sai thứ tự hoặc khóa cũ còn cần thiết. |
| Resource `GET /value` | Nhận `Authorization: Bearer <JWT>`, trả 200 với `{value:"authorized"}` khi đủ quyền. |

Ban đầu issuer chỉ công bố và ký bằng `old`. `publish-new` công bố cả hai trong khi vẫn ký bằng `old`. `sign-new` bật ký bằng `new` sau khi đã công bố. Hai token chưa hết hạn cùng hợp lệ ở giai đoạn này. `retire-old` rút public key `old` sau khi đã chuyển khóa ký và đồng hồ đạt mốc `exp` lớn nhất trong các token đã ký bằng `old`. Issuer cập nhật RAM trước khi trả phản hồi của `/rotation`. Nếu mất kết nối, caller có thể chưa biết thao tác đã có hiệu lực hay chưa. Gửi lại cùng thao tác đã áp dụng giữ nguyên khóa và mốc hết hạn. Với `/issue`, issuer ghi nhận hạn của token ký bằng khóa `old` trước khi gửi token. Gửi lại yêu cầu cấp token có thể tạo thêm token. Bước retire vẫn chờ các token cũ hết hạn, kể cả khi chưa biết caller có nhận được chúng hay không.

### Resource kiểm tra gì

Resource gọi đúng một lần tới `/jwks` trên origin cấu hình sau khi kiểm tra cấu trúc compact, encoding, schema header và claim, cùng các mốc thời gian của Bearer token. CLI cũng kiểm tra nội dung token trước khi gửi sang resource. Toàn bộ JWKS phải hợp lệ trước khi resource chọn một `kid` duy nhất. JWT dùng ba segment base64url canonical, tối đa 4096 byte. Header và payload sau giải mã giới hạn 512 và 2048 byte. Header exact `{alg:"ES256",typ:"at+jwt",kid}`. Chữ ký P-1363 dài 64 byte, kiểm trên chính chuỗi `header.payload` nhận được.

Payload exact gồm `iss` = `urn:lesson:106:issuer`, `aud` = `urn:lesson:106:resource`, `sub` = `demo-user`, `scope`, `iat`, `exp`, `jti`. JTI chứa 16 byte ngẫu nhiên mã hóa base64url. Thời điểm là giây nguyên an toàn, theo điều kiện `0 <= iat <= now < exp` và `exp - iat <= 30`. Sau khi xác minh chữ ký, resource đọc đồng hồ một lần để kiểm lại cả `iat <= now` và `now < exp`, rồi so scope theo policy tập chính xác gồm `read:value`. Token không hợp lệ trả 401 `invalid_token`. Token hợp lệ nhưng scope ngoài policy trả 403 `insufficient_scope`. Cả hai có `WWW-Authenticate: Bearer` kèm mã lỗi.

### Biên HTTP và lỗi

HTTP/1.1, mỗi kết nối xử lý request đầu tiên rồi đóng. Query chưa khai báo, target sai và dữ liệu sai profile trả 400. Route không tồn tại trả 404, method sai trả 405 kèm `Allow`. Header trên wire và payload sau transfer decoding có hai giới hạn riêng, mỗi giới hạn 8192 byte. Payload quá lớn trả 413, media sai trả 415, nhận body quá 500 ms trả 408 nếu còn gửi được phản hồi. Native parser có thể từ chối trước handler. Các lỗi ứng dụng có dạng `{error:{code,message}}` với `message` bằng `code`.

Kết nối outbound dùng `node:http` hoặc `node:https`, `agent:false`, một ngân sách đơn điệu 500 ms tính đến cuối body theo framing. Hai hop của CLI dùng chung một ngân sách. Body đủ theo Content-Length hoặc chunk cuối hoàn tất trước khi peer gửi TCP FIN. Redirect, dư bytes đã nhận, framing hoặc schema peer sai trả 502 `upstream_failure`. Hết ngân sách trả 504 `timeout`. Request thứ chín khi tám outbound còn bận trả 503 `busy`. Đóng hẳn kết nối caller hoặc dừng server hủy outbound đang chờ.

## Phạm vi thực hành

Khóa demo được tạo mới trên máy local. Nếu `--init` bị gián đoạn, thư mục có thể chỉ chứa một phần bộ khóa. Chọn đường dẫn thư mục mới chưa tồn tại để thử lại. Issuer đọc manifest tên cố định và hai file 0600 từ thư mục 0700 của người chạy. Không đưa bộ khóa vào Git. Trạng thái rollout và mốc hết hạn nằm trong RAM của một issuer. Khi bắt đầu thí nghiệm mới, khởi tạo bộ khóa mới. Thu hồi public key là bước dọn dẹp sau hết hạn. Nó không cung cấp chức năng thu hồi riêng từng token còn hạn.

JWKS chỉ sống trong request hiện tại. Cách này loại bỏ bài toán cache cũ nhưng mọi yêu cầu phụ thuộc vào issuer sẵn sàng và còn dung lượng. Demo giả định đồng hồ hai process đồng bộ. Trong sản phẩm, cần thiết kế cache có giới hạn tuổi, ghim trust origin và TLS, điều phối lịch rollout giữa nhiều replica, quản lý khóa chuyên dụng và bảo vệ điểm cấp token. HTTP loopback và `DEMO_CONTROL=1` chỉ dùng cho bài lab. HTTP profile cố tình hẹp, không hỗ trợ proxy, nén, trailer hoặc nâng cấp protocol. Phần giữ response khi caller gửi TCP FIN dựa vào hành vi HTTP server của Node 24.

## Kiểm thử và bài tập

Chạy từ thư mục gốc:

```sh
node --test --test-name-pattern=unit: lessons/106-jwt-jwks-validation/test/lesson.test.mts
node --test --test-timeout=15000 lessons/106-jwt-jwks-validation/test/lesson.test.mts
npm run check
make test
git diff --check
```

Unit test dùng thời gian tiêm cho cutoff. Integration test dùng hai process, cổng động và TTL 2 giây để quan sát token cũ hết hạn trước khi rút khóa. Thử chạy issuer với TTL 30, gọi CLI ngay trước khi chuyển khóa, rồi thử retire sớm để thấy 409. Sau đó vẽ lịch publish, sign và retire nếu verifier cache JWKS thêm 15 giây. Xác định các khoảng thời gian cần giữ hai khóa công khai.

Đọc thêm [RFC 7515 (JWS)](https://www.rfc-editor.org/rfc/rfc7515), [RFC 7517 (JWK)](https://www.rfc-editor.org/rfc/rfc7517), [RFC 7519 (JWT)](https://www.rfc-editor.org/rfc/rfc7519), [RFC 8725 (JWT BCP)](https://www.rfc-editor.org/rfc/rfc8725) và [RFC 9112 (HTTP/1.1)](https://www.rfc-editor.org/rfc/rfc9112).

### Giới hạn adapter Node 24

Mỗi socket chỉ được cấp một response. `maxRequestsPerSocket` của Node không
áp dụng giống nhau cho HTTP/1.0; guard ở application handler chạy sau khi Node
đã tạo response. Adapter kiểm shape `socket.parser.onIncoming` rồi chặn các
message sau trước bước cấp response; bỏ body và cờ upgrade của message sau,
không làm mất phản hồi đầu. Đây là API nội bộ Node 24, chỉ cho laboratory:
shape không hợp lệ đóng socket; cần kiểm lại adapter khi nâng major Node.
Kiểm thử chạy cả Node 24.12 và Node 24 hiện dùng. Không dùng ví dụ này làm
HTTP server production.
