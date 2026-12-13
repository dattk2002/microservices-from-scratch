# 109 · Token exchange và giảm quyền khi delegation

Người dùng demo có quyền đọc và ghi, nhưng front chỉ được thay mặt người dùng đọc ở resource. Subject token xác định người dùng và khai báo actor được phép qua `can_act`. Actor token xác định front. STS xác minh hai chữ ký theo hai mục đích riêng rồi phát hành token ghi rõ cả người dùng lẫn actor.

```text
CLI ── subject ──► front ── subject + actor ──► STS /token
                      ◄── access (chỉ đọc) ──┘
                      ── access ──► resource /value
CLI ◄── kết quả JSON ──┴── dữ liệu ◄─┘
```

Front xác minh actor JWT cục bộ bằng public key của STS trước khi báo readiness. Với Bearer từ caller, front chỉ kiểm ba đoạn base64url canonical không rỗng và tổng credential tối đa 4096 byte; front không kiểm kích thước header/payload đã decode hoặc độ dài chữ ký. STS xác minh chữ ký, claims và chính sách của subject khi exchange.

## Chạy thử trên Linux

Dùng Node **24.12+ thuộc nhánh 24**. Runtime chỉ dùng module tích hợp. Chạy `npm ci` ở thư mục gốc để cài compiler và Node types đã pin. `make test` cần Linux, Python 3, Make, `prlimit` từ util-linux và Docker hoạt động. Fixture test trên Linux dùng process group riêng để thu hồi tiến trình con cùng các tiến trình hậu duệ.

Từ thư mục gốc, tạo thư mục demo và khởi chạy ba tiến trình trong cùng shell. Các cổng trong ví dụ cần còn trống. Mỗi tiến trình server cũng nhận `PORT=0` để hệ điều hành chọn cổng. Khi đó lấy cổng thực từ dòng `READY <role> <port>`.

```bash
cd lessons/109-token-exchange-delegation
demo_dir=$(mktemp -d)
trap 'for pid in "${sts_pid:-}" "${resource_pid:-}" "${front_pid:-}"; do
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; fi
done
rm -rf -- "$demo_dir"' EXIT
node sts.mts --init "$demo_dir/keys"
KEY_DIR="$demo_dir/keys" PORT=19191 node sts.mts &
sts_pid=$!
KEY_DIR="$demo_dir/keys" PORT=19192 node resource.mts &
resource_pid=$!
KEY_DIR="$demo_dir/keys" PORT=19190 STS_ORIGIN=http://127.0.0.1:19191 \
  RESOURCE_ORIGIN=http://127.0.0.1:19192 node front.mts &
front_pid=$!
```

Đợi đủ ba dòng readiness rồi chạy lệnh sau trong cùng shell. Sau khi thử xong, thoát shell để dừng tiến trình và dọn thư mục demo.

```bash
FRONT_ORIGIN=http://127.0.0.1:19190 node front.mts --run "$demo_dir/keys/subject.jwt"
```

Kết quả là `{"value":"delegated","sub":"demo-user","actor":"front-service"}`. CLI chỉ đọc subject token; front đọc actor token và khóa công khai, resource chỉ nạp khóa công khai, STS nạp khóa ký. Initializer tạo thư mục mới mode 0700, file mode 0600 bằng exclusive create và manifest chứa tên file cố định. Bài chạy chung một user Unix để đơn giản hóa demo. Trong triển khai cách ly, cấp từng tiến trình đúng file và quyền cần thiết.

## Contract

`POST /token` yêu cầu `application/x-www-form-urlencoded`, tùy chọn UTF-8 charset. Form có đúng chín trường.

| Trường | Giá trị |
| --- | --- |
| `grant_type` | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token`, `actor_token` | Hai JWT bootstrap |
| `subject_token_type`, `actor_token_type`, `requested_token_type` | `urn:ietf:params:oauth:token-type:access_token` |
| `audience` | `urn:lesson:109:resource` |
| `scope` | `read:value` |
| `client_id` | `front-service` |

Ba loại JWT dùng ES256 P-256, cùng issuer `urn:lesson:109:sts`, header có đúng `alg`, `typ`, `kid=sts`. STS kiểm riêng purpose, chữ ký, audience, principal, scope, thời gian và liên kết `can_act.sub`. Subject `subject+jwt` có audience `urn:lesson:109:front`, subject `demo-user`, tập quyền đọc và ghi. Actor `actor+jwt` có audience là STS, subject `front-service` và scope `actor:exchange`. Access `at+jwt` giữ `sub=demo-user` và thêm `act={"sub":"front-service"}`. Bài chỉ triển khai một bước delegation, một audience, một scope được cấp và một actor.

STS trả 200 với đúng `access_token`, `issued_token_type`, `token_type=Bearer`, `expires_in` và `scope=read:value`. `exp=min(now+30, subject.exp, actor.exp)`. `expires_in` là hiệu của `exp` và `iat`. Token hết hạn ngay tại `exp`. Fixture bootstrap sống tối đa 300 giây. Tạo thư mục mới bằng `--init` và khởi động lại khi fixture hết hạn. Mỗi lần exchange hợp lệ có thể sinh JTI khác từ cùng đầu vào. Bài không có DB hay trạng thái consume.

| Trường hợp tại `/token` | HTTP | `error` |
| --- | --- | --- |
| Transport, query, form hoặc shape sai | 400 | `invalid_request` |
| Client ID sai | 400 | `invalid_client` |
| Grant khác | 400 | `unsupported_grant_type` |
| Token, type, liên kết hoặc hạn dùng sai | 400 | `invalid_grant` |
| Scope hoặc audience sai | 400 | `invalid_scope` hoặc `invalid_target` |
| Method, deadline nhận, cap, media | 405, 408, 413, 415 | `invalid_request` |
| Lỗi bất ngờ | 500 | `server_error` |

Endpoint OAuth trả lỗi phẳng `{"error":"..."}`. Cả success và lỗi OAuth có `Cache-Control: no-store` và `Pragma: no-cache`. Fixture có thể trả 503 `temporarily_unavailable` để thử mapping ở front. STS thật không có outbound nên không có admission limit outbound.

Front và resource nhận `GET /value` với `Authorization: Bearer …`. Front trả 401 `invalid_token` kèm Bearer challenge nếu thiếu, sai cú pháp Bearer hoặc credential vượt 4096 byte. Trước admission, front chỉ chấp nhận credential JWS Compact gồm ba đoạn base64url không rỗng, không padding. Ký tự của dạng này không nở khi mã hóa form, nên credential hợp lệ về cú pháp nằm trong giới hạn body khi gửi kèm actor fixture. STS kiểm tra giới hạn header/payload đã decode, chữ ký ES256 64 byte, claim và policy. Vì vậy `AA.AA.AA` có cú pháp hợp lệ ở front nhưng bị STS từ chối là `invalid_grant`, rồi được front ánh xạ thành 502. Resource trả 401 với Bearer challenge khi token thiếu, sai hoặc hết hạn. Access JWT hợp lệ mà scope khác tập `read:value` nhận 403 `insufficient_scope` với challenge. Front ánh xạ lỗi OAuth của STS, lỗi 401/403 của resource, redirect và peer sai contract thành 502 `upstream_failure`. Hết budget là 504 `timeout`, tám luồng đang hoạt động thì yêu cầu hợp lệ tiếp theo nhận 503 `busy`. Front kiểm cả Bearer challenge tương ứng trên phản hồi 401/403 của resource và `Allow: POST` trên phản hồi 405 của STS. Header có ngữ nghĩa bị từ chối nếu lặp. Đây là mapping của bài. Lỗi thông thường có dạng `{"error":{"code":"...","message":"..."}}`, với message bằng code.

## Biên và giới hạn

HTTP/1.1 loopback, xử lý một request mỗi kết nối. Origin outbound do cấu hình, khác cổng nhau và khác cổng đang listen. Header raw và payload sau transfer decoding có cap riêng 8192 byte. Form và JSON kiểm UTF-8, key đã decode trùng và schema exact. Framing dùng Content-Length hoặc chunked, không extension hoặc trailer. Header extension là byte opaque. Node có thể trả lỗi parser trước handler, ngoài OAuth envelope. Server dành 500 ms nhận body từ headers. Sau khi kiểm tra request và nhận vào xử lý, front bắt đầu một budget đơn điệu 500 ms dùng chung cho cả hai hop và kiểm tra phản hồi của peer. Lỗi framing được phát hiện trước cutoff vẫn trả 502 nếu quá trình đóng socket kết thúc sau cutoff. Không cần chờ TCP FIN sau khi body hoàn tất. Reset, đóng socket quan sát được và shutdown hủy công việc đang chạy. FIN đơn lẻ có thể là half-close, nên giữ cơ hội trả lời trong deadline.

Front xác minh response STS rồi chỉ gửi access token tới resource. Nó không retry khi chưa biết peer đã thực hiện thao tác hay chưa. Lần gọi khác có thể phát hành token mới. Scope cố định làm policy dễ kiểm tra nhưng giới hạn công dụng. Chữ ký bảo vệ tính toàn vẹn; bearer bị lộ vẫn có thể bị phát lại khi còn hạn. Bài dùng HTTP loopback, khóa tĩnh và bootstrap local. Triển khai thực tế cần TLS, phân phối và xoay khóa, xác thực client, chính sách thu hồi và quản lý secret phù hợp.

## Kiểm thử và bài tập

Từ thư mục gốc, `node --test lessons/109-token-exchange-delegation/test/*.test.mts` chạy unit và integration với tiến trình riêng và cổng ephemeral. `npm run check`, `make test` và `git diff --check` kiểm cả repository.

1. So sánh `sub`, `can_act` và `act` trong fixture sinh riêng. Giữ token ngoài log và URL.
2. Đổi scope hoặc audience trong một form test. Kiểm tra STS từ chối và resource không nhận request từ front khi STS thất bại.
3. Cho STS và resource giữ lại byte cuối của hai response để quan sát budget chung. Phân biệt body EOF với TCP FIN.

Nguồn sơ cấp: [RFC 8693](https://www.rfc-editor.org/rfc/rfc8693), [RFC 8725](https://www.rfc-editor.org/rfc/rfc8725), [RFC 6750](https://www.rfc-editor.org/rfc/rfc6750), [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112).

Node 24 có thể diễn giải sai HTAB cuối giá trị Transfer-Encoding. Bộ quan sát
đếm byte gốc rồi đổi HTAB thành SP tương đương chỉ trong giá trị header này
của request đầu, trước parser. Payload và extension headers giữ nguyên byte.
Phản hồi dùng framing đã kiểm chứng để kết thúc ở HTTP body EOF, không chờ TCP FIN.

Adapter Node 24 giữ `agent:false`: lấy và kiểm tra agent tạm của ClientRequest
để thu hồi cả socket chưa phát event `socket`. Mỗi lần gọi hủy agent riêng và
chờ request/socket đóng; không pool hoặc tái sử dụng kết nối.

Kiểm thử descendant cần PID 1 có chức năng reap orphan: fixture chỉ nhận diện
`init` (SysV init), `systemd`, `docker-init`, `tini` hoặc `dumb-init` qua `/proc/1/comm` và kiểm tra
trước khi tạo descendant. Khi chạy trong container, dùng `--init`; `make test`
đã bật tùy chọn này. Container đặt Node hoặc shell làm PID 1 không thuộc môi
trường của ca kiểm thử đó. Xem [Docker về init và reap process](https://docs.docker.com/reference/cli/docker/container/run/#specify-an-init-process).

Front kiểm tra schema và token tại HTTP body EOF trong budget chung. Kết quả hop
cuối đã phân loại đúng hạn được giữ nguyên khi chờ request và socket đóng, kể
cả lỗi schema 502. Trước hop thứ hai, front kiểm tra lại budget còn lại. Trước
khi trả 200, front kiểm tra lại hạn dùng của access token. CLI cũng chờ request
và socket đóng trước khi kết thúc.

Deadline nhận body được phân loại bằng mốc EOF của framing trong wire observer, trước khi callback native hoặc continuation có thể chạy muộn. EOF phải đến trước cutoff; native parser vẫn phải hoàn tất và số byte decoded phải khớp trước khi route được gọi.

Wire observer ghi mốc headers, EOF và lỗi framing khi nhận batch byte. Budget nhận body bắt đầu ở wire header EOF. Inbound chờ native parser hoàn tất và payload khớp byte trước route. Outbound dùng status/header từ native response event và EOF từ raw framing đã kiểm tra, sau đó join request/socket; outbound không chờ native body end. EOF đúng hạn kết thúc timer body. Bodyless route nhận cả fixed-length và chunked dưới cùng budget rồi mới từ chối payload; declared length quá cap vẫn trả 413 ngay. Kiểm tra target đi trước route/method; HTTP version được kiểm tra sau route/method.
