# 104. Authorization Code với PKCE S256

Ba tiến trình Node độc lập minh họa Authorization Code cho public client.
Authorization server (AS) giả định principal cố định `demo-user` đã đồng ý
cấp quyền `read:value`. CLI đóng vai user agent. Bài dùng HTTP loopback trong
phòng thực hành. Hệ thống OAuth triển khai thực tế cần HTTPS và các biện pháp
bảo vệ, xác thực và quản lý phiên phù hợp với OAuth Security BCP.

## Chạy thử

Cần Node.js **24.12.0 trở lên trong nhánh 24**. Runtime chỉ dùng built-ins.
Từ thư mục gốc repository, chạy các lệnh sau trong Bash. Cần ba cổng loopback
dưới đây còn trống.

```bash
cd lessons/104-authorization-code-pkce
key_parent=$(mktemp -d)
trap 'for pid in ${auth_pid:-} ${resource_pid:-} ${client_pid:-}; do kill "$pid" 2>/dev/null || true; done; wait; rm -rf -- "$key_parent"' EXIT
export KEY_DIR="$key_parent/keys"
export AUTH_ORIGIN=http://127.0.0.1:8411
export CLIENT_ORIGIN=http://127.0.0.1:8412
export RESOURCE_ORIGIN=http://127.0.0.1:8413

node auth.mts --init-keys
PORT=8411 node auth.mts & auth_pid=$!
PORT=8413 node resource.mts & resource_pid=$!
PORT=8412 node client.mts & client_pid=$!
```

Sau khi cả ba tiến trình in `READY <port>`, chạy trong cùng shell:

```bash
node run.mts
# {"value":"authorized"}
exit
```

`--init-keys` tạo mới thư mục đích với khóa Ed25519, từ chối đích đã tồn tại
và không mở listener. AS đọc private key, resource chỉ đọc public key.
Gateway và CLI chỉ cần ba origin. Mỗi HTTP server nhận `PORT=0` và in cổng
thực để trình chạy kiểm thử sử dụng. Khi chạy cả cụm, cấu hình đồng nhất
ba origin với các cổng đã chọn trước để đăng ký callback chính xác.

Từ gốc repository, dùng Node 24.12+ thuộc nhánh 24 và các development
dependencies đã ghim để chạy kiểm thử native:

```bash
node --test --test-name-pattern=unit: lessons/104-authorization-code-pkce/test/lesson.test.mts
node --test --test-timeout=15000 lessons/104-authorization-code-pkce/test/lesson.test.mts
npm run check
git diff --check
```

`make test` chạy kiểm tra Python và dùng controller của repository để chạy bộ
kiểm thử trong Docker. Cần môi trường Linux, GNU Make, Python 3, `prlimit`
(từ util-linux), Docker CLI và Docker daemon đang chạy. Chạy dưới tài khoản
không phải root có quyền truy cập Docker daemon.

```bash
make test
```

## Luồng và hợp đồng

| Bước | Request | Kết quả thành công |
| --- | --- | --- |
| 1 | User agent gọi client `GET /start` | 302 tới đúng origin AS và path `/authorize` |
| 2 | User agent gọi AS `GET /authorize` | 302 tới callback đã đăng ký cùng `code` và `state` |
| 3 | User agent gọi client `GET /callback` | Client đổi code và gọi resource trước khi gửi JSON `{"value":"authorized"}` |
| 3a | Client gửi AS `POST /token` | JSON có đúng `access_token`, `token_type:"Bearer"`, `expires_in:30`, `scope:"read:value"` |
| 3b | Client gọi resource `GET /value` với một header `Authorization: Bearer …` | `200 {"value":"authorized"}` |

CLI chỉ đi theo hai đích chuyển hướng dự kiến, tối đa ba request trong
3 giây, với tối đa 500 ms cho mỗi hop. Client gửi `response_type=code`, `client_id=demo-client`, callback
chính xác `CLIENT_ORIGIN/callback`, `scope=read:value`, `state`,
`code_challenge` và `code_challenge_method=S256`. AS từ chối tại chỗ nếu
query có khóa lặp, khóa thừa hoặc giá trị sai. Callback nhận đúng `code`
và `state`. Code, state và challenge là base64url canonical của 32 byte.
Trước mỗi lần gửi request tiếp theo, CLI kiểm đúng tập tham số và các giá
trị cố định, đồng thời đối chiếu state của callback với state từ hop đầu.

Client lưu verifier ngẫu nhiên 32 byte dưới dạng base64url cùng state ngẫu
nhiên. AS lưu code cùng client, callback, scope và challenge. Hai bảng
chứa tối đa tám mục sống, hết hạn sau 30 giây theo đồng hồ đơn điệu. Đầy
bảng trả 503 tại bước tạo flow hoặc cấp code. TTL được kiểm ngay khi tra
cứu và lấy mục. State sai, quá hạn hoặc đã dùng bị từ chối trước khi gọi AS.
State hợp lệ được lấy một lần trước outbound. AS kiểm S256 bằng
`timingSafeEqual` trên hai digest 32 byte và chỉ tiêu thụ code sau khi
xác thực và nhận permit. Verifier đầu vào được phép dài 43–128 ký tự thuộc
tập unreserved (gồm `.` và `~`). Hai exchange đúng đồng thời chỉ có một
lần nhận token.

### Hợp đồng riêng của token endpoint

`POST /token` nhận `application/x-www-form-urlencoded` với charset UTF-8
tùy chọn. Form có đúng `grant_type=authorization_code`, `code`,
`client_id`, `redirect_uri`, `code_verifier`. Cả thành công và lỗi ứng dụng
đều gửi `Cache-Control: no-store` và `Pragma: no-cache`. Lỗi có đúng một
trường chuỗi `error`.

| HTTP | error | Điều kiện |
| --- | --- | --- |
| 400 | `invalid_request` | Query, header/framing, Authorization, UTF-8 hoặc shape form sai |
| 400 | `invalid_client` | Sai public client |
| 400 | `unsupported_grant_type` | Sai grant type sau bước kiểm client |
| 400 | `invalid_grant` | Code sai/đã dùng/hết hạn, callback hoặc verifier sai |
| 405 | `invalid_request` | Sai method, có `Allow: POST` |
| 408 | `invalid_request` | Nhận body quá 500 ms nếu còn gửi được response |
| 413 | `invalid_request` | Body vượt 8192 byte |
| 415 | `invalid_request` | Media type sai |
| 503 | `temporarily_unavailable` | Tám exchange permit đang bận, code còn nguyên |
| 500 | `server_error` | Lỗi nội bộ bất ngờ |

Thứ tự kiểm là route/method, transport/media/body, form, client, grant,
code binding/TTL/PKCE, permit rồi mới tiêu thụ và ký. Bảng chứa tám code
đang sống vẫn cho đổi code hợp lệ. Permit được giữ đến khi response kết
thúc hoặc đóng. Hai lỗi 503 và 500 và các status transport thuộc profile
cục bộ của bài. Node có thể từ chối HTTP malformed trước khi route và
gửi lỗi parser gốc.

### Token và resource

Token là định dạng cục bộ gồm payload JSON canonical base64url và chữ ký
Ed25519 base64url, ngăn cách bởi dấu chấm. Payload có `issuer`, `audience`,
`subject`, `clientId`, `scope`, `expiresAt` (epoch ms) và `tokenId` ngẫu
nhiên. Resource kiểm chữ ký, schema, canonical bytes, issuer, audience,
subject, client, hạn còn tối đa 30 giây và scope. Token sai trả 401
`invalid_token`. Token hợp lệ có scope sai trả 403 `insufficient_scope`.
Định dạng này chỉ dùng trong bài; hệ thống JWT và OIDC có các đặc tả riêng.
Gateway kiểm schema, giá trị claim và bytes canonical trước khi chuyển token.
Resource xác minh chữ ký bằng public key của AS.

Token chỉ đi trong response của AS và header Bearer tới resource. Code và
state đi qua query như trong flow, vì vậy hãy tránh ghi query vào log.

### Transport và kết quả chưa chắc chắn

Các route thông thường trả JSON UTF-8 với lỗi
`{"error":{"code":"…","message":"…"}}`; message bằng code. Route sai trả
404, method sai trả 405 kèm Allow. Query không khai báo, body trên route
bodyless và framing/header bất thường trả 400 ở lớp ứng dụng. Host inbound
chấp nhận một authority loopback duy nhất là `127.0.0.1` hoặc `localhost`,
với cổng tùy chọn từ 1 đến 65535. Các đích RPC lấy từ cấu hình origin. Header và
body có giới hạn riêng 8192 byte. Giới hạn body tính trên payload sau khi
bỏ framing chunked, trước khi giải mã UTF-8 hay parse JSON. Transport từ
chối chunk extension, trailer và encoding nén. Header HTTP giữ obs-text
0x80–0xFF dưới dạng byte opaque và các header dùng trong hợp đồng vẫn theo
cú pháp ASCII riêng. Kiểm UTF-8 nghiêm ngặt áp dụng cho body JSON và form.
[RFC 9110 §5.5](https://www.rfc-editor.org/rfc/rfc9110#section-5.5)

Server nhận origin-form và HTTP absolute-form với authority đúng
`127.0.0.1` tại cổng đang lắng nghe, kể cả khi cấu hình `PORT=0`.
Absolute-form dùng authority của request-target. HTTP/1.1 vẫn yêu cầu một
Host hợp lệ. Route được chọn theo path nguyên văn, giữ nguyên percent-encoding
và dot segment. Với path `/token`, kiểm method trước, rồi báo
`invalid_request` nếu authority sai, có userinfo, fragment hoặc query.
Profile loopback này chỉ phục vụ các route cục bộ, không làm proxy.
[RFC 9112 §3.2.2](https://www.rfc-editor.org/rfc/rfc9112#section-3.2.2)

Mỗi kết nối inbound chỉ xử lý một request ở lớp ứng dụng. Framing xác định
điểm kết thúc body của request đầu tiên. Nếu Node phát sự kiện CONNECT hoặc
Upgrade cho request tiếp theo trên cùng kết nối, response đầu tiên vẫn giữ
socket và kết nối đóng khi response hoàn tất. Với RPC outbound, transport
từ chối byte dư đã nhận sau ranh giới response.

Client có tối đa tám callback outbound đang chạy, trả 503 `busy` khi đầy.
Hai RPC dùng chung deadline 500 ms từ callback nhận headers. Deadline
tính đến cuối HTTP message theo framing. Hai RPC chỉ dùng origin cấu hình
và path cố định. Redirect, peer lỗi hợp đồng hoặc từ chối nghiệp vụ trả
502 `upstream_failure`; quá hạn trả 504 `timeout`. Client hủy RPC khi
caller rời đi hoặc khi shutdown và giải phóng slot. Transport không
retry; khi timeout hoặc mất kết nối, AS có thể đã tiêu thụ code trước
khi client nhận được kết quả. Hãy bắt đầu flow mới trong demo.

Khởi động lại AS/client làm mất code/state tương ứng. Bài giới hạn mỗi
tiến trình một bộ state trong RAM, một principal, một client và một scope.
Không có login, cookie, refresh token, federation, xác thực người dùng thật,
quản lý khóa dài hạn hoặc phối hợp clock và trạng thái giữa replicas.

PKCE bảo vệ bước đổi code trực tiếp tại AS. Ai chỉ lấy được code vẫn cần
verifier để đổi token. Demo lưu verifier theo state chung của tiến trình,
không gắn giao dịch với phiên của user agent khởi tạo. Ai lấy được cả code
và state có thể gọi callback trước user agent để gateway dùng verifier đã
lưu và đổi code. Client thực cần gắn giao dịch ủy quyền với phiên khởi tạo
và kiểm tra ràng buộc đó trước khi đổi code.

## Bài tập

1. Thêm test clock ở sát hai phía của mốc hết hạn và chứng minh mục hết hạn
   nhường chỗ cho flow mới.
2. Đổi audience khi ký một token bằng khóa test và kiểm tra resource từ chối.
3. Mô phỏng AS đã tiêu thụ code nhưng gateway mất response. Kiểm tra replay
   callback và quan sát flow mới.

## Nguồn

- [RFC 6749 — OAuth 2.0](https://www.rfc-editor.org/rfc/rfc6749)
- [RFC 7636 — Proof Key for Code Exchange](https://www.rfc-editor.org/rfc/rfc7636)
- [RFC 9700 — OAuth 2.0 Security Best Current Practice](https://www.rfc-editor.org/rfc/rfc9700)
- [RFC 9112 — HTTP/1.1](https://www.rfc-editor.org/rfc/rfc9112)
