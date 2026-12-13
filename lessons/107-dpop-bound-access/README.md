# 107 · DPoP và ràng buộc quyền với proof key

Một access token DPoP mang thumbprint của khóa mà client phải chứng minh
đang nắm giữ. Resource kiểm chữ ký của issuer trước khi dùng thông tin
ràng buộc. Nếu ai đó chỉ có bản sao access token, proof do một khóa khác
ký sẽ không cấp quyền đọc `/value`.

## Chạy thử

Dùng Node **24.12 trở lên trong nhánh 24** trên Linux. Runtime chỉ dùng
built-in. Ở thư mục gốc, chạy `npm ci` để cài TypeScript và kiểu Node đã
pin. Fixture tích hợp dùng process group riêng trên Linux để thu hồi cả
tiến trình con giữ pipe stdout/stderr. Bộ kiểm tra `make test` cần Linux,
Python 3, Make, `prlimit` và Docker hoạt động. Các lệnh demo sau chạy tại thư mục gốc, qua ba terminal trên
cùng máy. Giữ terminal đầu mở đến khi kết thúc demo.

Terminal 1 tạo bộ khóa mới rồi chạy auth.

```bash
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export KEY_DIR="$work/keys"
node lessons/107-dpop-bound-access/auth.mts --init "$KEY_DIR"
printf 'KEY_DIR=%s\n' "$KEY_DIR"
PORT=0 node lessons/107-dpop-bound-access/auth.mts
```

Terminal 2 dùng đường dẫn `KEY_DIR` in ở terminal đầu.

```bash
export KEY_DIR=/tmp/thay-bang-duong-dan-da-in/keys
PORT=0 node lessons/107-dpop-bound-access/resource.mts
```

Terminal 3 dùng cùng đường dẫn và thay cổng mẫu bằng hai cổng
`READY auth <port>` và `READY resource <port>` tương ứng.

```bash
export KEY_DIR=/tmp/thay-bang-duong-dan-da-in/keys
AUTH_ORIGIN=http://127.0.0.1:8001 RESOURCE_ORIGIN=http://127.0.0.1:8002 \
  node lessons/107-dpop-bound-access/run.mts
```

Kết quả là `{"value":"authorized"}`. Dừng resource rồi auth bằng Ctrl-C.
Auth và resource chỉ bind loopback, có thể đặt `PORT` cố định hoặc dùng
`0` để hệ điều hành chọn cổng. URL proof của server lấy từ loopback và
cổng listener thực tế. Host và request-target phải đúng authority local.
CLI lấy hai origin cố định từ env, chuẩn hóa và kiểm cổng khác nhau.

## Luồng cấp quyền

1. CLI ký proof cho `POST /token` bằng khóa client P-256 rồi gửi cùng
   Basic và form UTF-8 chỉ có `grant_type=client_credentials`. Credential
   của confidential client là `demo-client` và biểu diễn base64url của
   32 byte ngẫu nhiên. Auth kiểm Basic trước loại grant, rồi mới dùng proof.
2. Proof có JOSE header chính xác `typ=dpop+jwt`, `alg=ES256` và
   `jwk={kty,crv,x,y}`. Payload ở auth chỉ có `jti,htm,htu,iat`.
   `htu` phải là URL tuyệt đối chuẩn của endpoint, không query/fragment.
   `jti` mã hóa base64url đúng 16 byte, `iat` nguyên và có tuổi dưới
   5 giây, không chấp nhận thời gian tương lai.
3. Auth lấy thumbprint RFC 7638 từ JSON bốn member công khai theo thứ tự
   `crv,kty,x,y`, kiểm replay rồi ký access token. JOSE header có
   `alg=ES256,typ=at+jwt,kid=issuer`. Claims có đúng
   `iss,aud,sub,scope,iat,exp,jti,cnf`, với issuer
   `urn:lesson:107:issuer`, audience `urn:lesson:107:resource`,
   subject `demo-user`, scope `read:value` và `cnf={jkt}`.
   Response có đúng `access_token,token_type,expires_in,scope`, với
   `token_type=DPoP` và `expires_in=30`.
4. CLI kiểm response và chữ ký issuer trước khi gửi `GET /value` với
   `Authorization: DPoP <token>` và một proof mới. Proof thêm `ath`
   là SHA-256 base64url của access token ASCII. Resource lấy khóa công khai
   issuer từ manifest local, kiểm claims, `htm/htu/ath`, ràng buộc
   thumbprint, scope và thời gian lần cuối trước khi nhận JTI.

ES256 dùng JWS Compact với segment base64url canonical không padding,
signature IEEE-P1363 đúng 64 byte và xác minh trên byte header.payload
gốc. Token/proof giới hạn 4096 byte, header đã decode tối đa 512 byte,
payload tối đa 2048 byte. JSON trùng member sau decode bị từ chối.
Không lấy khóa tin cậy hoặc URL outbound từ request.

## Trạng thái và giới hạn HTTP

| Endpoint | Status | Kết quả |
| --- | --- | --- |
| `POST /token` | 200 | Token response với `Cache-Control: no-store` và `Pragma: no-cache` |
| `POST /token` | 400 | `invalid_request`, `unsupported_grant_type` hoặc `invalid_dpop_proof` |
| `POST /token` | 401 | `invalid_client`, challenge Basic realm `lesson-107` |
| `POST /token` | 503/500 | `temporarily_unavailable` / `server_error` |
| `GET /value` | 200 | `{"value":"authorized"}` |
| `GET /value` | 401 | `invalid_token` hoặc `invalid_dpop_proof`, challenge DPoP |
| `GET /value` | 403 | `insufficient_scope`, challenge DPoP |
| `GET /value` | 503 | `busy` |

Lỗi token có đúng `{error:string}` và cùng cache headers. Các lỗi ứng
dụng khác có `{error:{code,message}}`, message bằng code. Route lạ trả
404, method sai trả 405 với Allow, body quá lớn trả 413, media sai trả 415,
body đến muộn trả 408 nếu socket còn ghi được. Với `/token`, 405/408/413/415
đều dùng `invalid_request`. Lỗi parser native có thể xảy ra trước handler.

Profile chỉ dùng HTTP/1.1, một request trên mỗi kết nối. Cap 8192 byte
cho header trên wire gồm start line, OWS và CRLF. Cap body 8192 byte
được tính sau transfer decoding, trước UTF-8 và form/JSON. Loại query,
framing mâu thuẫn, header có ngữ nghĩa bị lặp, chunk extension, trailer,
compression, Expect, CONNECT và Upgrade. Header mở rộng xử lý như byte
opaque. Body có deadline 500 ms từ lúc nhận headers, kể cả khi có progress.

CLI dùng `node:http`/`node:https` với `agent:false` và budget đơn điệu
500 ms chung cho cả hai hop. Kết thúc body theo Content-Length hoặc chunked,
kể cả khi peer chưa gửi FIN. Byte dư đã nhận bị từ chối. Redirect, lỗi
framing/schema và deadline đều dừng luồng, CLI chỉ in
`authorization_failed` và thoát mã 1. Transport phân biệt lỗi peer
(502) và hết budget (504). CLI không retry proof. Reset, close và shutdown
hủy thao tác tương ứng. FIN một chiều vẫn cho phép trả lời. Với FIN mơ hồ,
deadline giới hạn thời gian chờ.

Auth ghi nhận proof trước khi ký token, còn resource ghi nhận proof trước
khi gửi kết quả. Nếu hết deadline hoặc mất phản hồi, CLI có thể báo lỗi
sau khi server đã ghi nhận proof. Lỗi phía CLI không cho biết thao tác đã
đến bước nào và không hoàn tác bản ghi replay. Khi chủ động gửi yêu cầu
mới, client phải ký proof mới với `jti` mới cho đúng endpoint. Proof mới
không xác nhận kết quả của yêu cầu trước.

## Vòng đời dữ liệu và bài tập

Bộ khóa mới nằm trong thư mục 0700, các file 0600. Manifest chỉ dùng
basename đã định trước. Kiểm owner, mode, loại file, link count và kích
thước trước khi đọc dữ liệu. Resource chỉ đọc manifest và public key
issuer. Demo chạy các vai trò dưới cùng Unix user. Khi tách quyền truy cập,
cấp cho resource đúng hai file nó cần trong thư mục riêng.

Mỗi process giữ bảng replay RAM tối đa 16 phần tử, với khóa
`(thumbprint,jti)` và cutoff `iat+5`. Đồng hồ kiểm tra giữ giây lớn nhất
đã thấy. Khi wall clock lùi, proof đã hết hạn vẫn hết hạn. Capacity đầy
trả lỗi và giữ nguyên các entry còn sống. Thử nghiệm mới dùng khóa mới.
Replay state không chia sẻ giữa replica, không tồn tại qua restart.

Loopback plaintext phù hợp cho thí nghiệm local. Triển khai thực tế cần
TLS, cách ly khóa theo vai trò, quản lý trust và phối hợp replay state theo
mô hình triển khai. Profile này không triển khai nonce, refresh token,
login, discovery hoặc JWKS. Thử đổi scope thành `read:values` trong token
do issuer test ký, hoặc giữ token và đổi khóa proof. Quan sát sự khác biệt
giữa lỗi policy, lỗi binding và lỗi replay.

```bash
npm run typecheck
npm run test:unit
node --test lessons/107-dpop-bound-access/test/*.test.mts
npm run check
make test
git diff --check
```

Nguồn chuẩn [RFC 9449](https://www.rfc-editor.org/rfc/rfc9449),
[RFC 7638](https://www.rfc-editor.org/rfc/rfc7638),
[RFC 9112](https://www.rfc-editor.org/rfc/rfc9112).

Node 24 có thể diễn giải sai HTAB cuối giá trị Transfer-Encoding. Bộ quan sát
đếm byte gốc rồi đổi HTAB thành SP tương đương chỉ trong giá trị header này
của request đầu, trước parser. Payload và extension headers giữ nguyên byte.
Phản hồi dùng framing đã kiểm chứng để kết thúc ở HTTP body EOF, không chờ TCP FIN.

Adapter Node 24 giữ `agent:false`: lấy và kiểm tra agent tạm của ClientRequest
để thu hồi cả socket chưa phát event `socket`. Mỗi lần gọi hủy agent riêng và
chờ request/socket đóng; không pool hoặc tái sử dụng kết nối.

Kiểm thử descendant cần PID 1 có chức năng reap orphan: fixture chỉ nhận diện
`init` (SysV init), `systemd`, `docker-init`, `tini` hoặc `dumb-init` qua
`/proc/1/comm` và kiểm tra trước khi tạo descendant. Nếu fixture báo PID 1 không
được hỗ trợ, chạy ca kiểm thử trong Docker với `--init`. Lệnh `make test` đã bật
tùy chọn này. Xem [Docker về init và reap process](https://docs.docker.com/reference/cli/docker/container/run/#specify-an-init-process).

Khi hop cuối của CLI đã nhận đủ body đúng framing trước deadline, thời gian chờ đóng handle cục bộ không đổi kết quả thành timeout. CLI vẫn chờ join request và socket trước khi kết thúc; hop tiếp theo tiếp tục dùng deadline chung.

Deadline nhận body được phân loại bằng mốc EOF của framing trong wire observer, trước khi callback native hoặc continuation có thể chạy muộn. EOF phải đến trước cutoff; native parser vẫn phải hoàn tất và số byte decoded phải khớp trước khi route được gọi.

Wire observer ghi mốc headers, EOF và lỗi framing khi nhận batch byte. Budget nhận body bắt đầu ở wire header EOF. Inbound chờ native parser hoàn tất và payload khớp byte trước route. Outbound dùng status/header từ native response event và EOF từ raw framing đã kiểm tra, sau đó join request/socket; outbound không chờ native body end. EOF đúng hạn kết thúc timer body. Bodyless route nhận cả fixed-length và chunked dưới cùng budget rồi mới từ chối payload; declared length quá cap vẫn trả 413 ngay. Kiểm tra target đi trước route/method; HTTP version được kiểm tra sau route/method.
