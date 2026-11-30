# Xoay vòng chứng chỉ với khoảng chồng lấn hữu hạn

Gateway HTTP gọi provider HTTPS qua mTLS. Trong bài này, hai service đổi chứng chỉ
lá của mình dưới cùng một CA. Provider mở một khoảng chồng lấn hữu hạn để gateway
kịp đổi danh tính. Sau cutoff, provider chặn pin cũ ở từng lần xử lý yêu cầu, kể cả
khi socket đã bắt tay TLS trước cutoff.

## Chuẩn bị

- Linux hoặc môi trường POSIX có UID và quyền file Unix. Dùng Node **24.12+ thuộc nhánh 24**.
- Runtime chỉ dùng built-ins. Cài development dependencies đã ghim bằng `npm ci`
  ở root trước khi chạy `npm run check` hoặc `make test`.
- `make test` cần Linux, GNU Make, Python 3, `prlimit` (util-linux) và Docker
  CLI kết nối được với daemon đang chạy. Chạy bằng tài khoản không phải root
  có quyền truy cập daemon.
- Có thể đọc bài 96 để ôn mTLS. Bài này chạy độc lập.

## Chạy thử

Từ root repository, tạo một thư mục riêng và sinh CA cùng bốn leaf mới.

```sh
cd lessons/105-certificate-rotation
export PKI_DIR="$(mktemp -d)"
export PKI_MANIFEST="$PKI_DIR/manifest.json"
node pki.mts "$PKI_DIR"
```

Chạy hai lệnh dưới đây ở hai terminal trong thư mục bài. Thay
`/đường/dẫn/thực/manifest.json` bằng đường dẫn helper vừa in. Mỗi service
chỉ bind `127.0.0.1`. `PORT=0` cũng hợp lệ và readiness JSON sẽ ghi cổng thực.

```sh
PKI_MANIFEST=/đường/dẫn/thực/manifest.json PORT=8443 OVERLAP_MS=5000 ROTATION_CONTROL=1 node provider.mts
```

```sh
PKI_MANIFEST=/đường/dẫn/thực/manifest.json PORT=8080 PROVIDER_ORIGIN=https://127.0.0.1:8443 ROTATION_CONTROL=1 node gateway.mts
```

Ở terminal đầu tiên, kiểm tra gateway khi còn dùng leaf cũ. Chạy cả khối tiếp theo
liền nhau để hai lệnh rotate nằm trong cùng khoảng chồng lấn.

```sh
curl -sS http://127.0.0.1:8080/value
curl -sS --noproxy '*' --cacert "$PKI_DIR/ca.pem" \
  --resolve provider.local:8443:127.0.0.1 \
  --cert "$PKI_DIR/client-old.pem" --key "$PKI_DIR/client-old.key" \
  -H 'Content-Type: application/json' -d '{"generation":"new"}' \
  https://provider.local:8443/rotate
for generation in old new; do
  curl -sS --noproxy '*' --cacert "$PKI_DIR/ca.pem" \
    --resolve provider.local:8443:127.0.0.1 \
    --cert "$PKI_DIR/client-$generation.pem" --key "$PKI_DIR/client-$generation.key" \
    https://provider.local:8443/value
done
curl -sS -H 'Content-Type: application/json' -d '{"generation":"new"}' http://127.0.0.1:8080/rotate
curl -sS http://127.0.0.1:8080/value
```

Dùng leaf mới để đọc trạng thái provider. Khi `overlap` là `closed`, gọi lại
`/value` với leaf cũ để thấy HTTP 403. Gateway vẫn dùng được leaf mới.

```sh
curl -sS --noproxy '*' --cacert "$PKI_DIR/ca.pem" \
  --resolve provider.local:8443:127.0.0.1 \
  --cert "$PKI_DIR/client-new.pem" --key "$PKI_DIR/client-new.key" \
  https://provider.local:8443/status
curl -i --noproxy '*' --cacert "$PKI_DIR/ca.pem" \
  --resolve provider.local:8443:127.0.0.1 \
  --cert "$PKI_DIR/client-old.pem" --key "$PKI_DIR/client-old.key" \
  https://provider.local:8443/value
curl -sS http://127.0.0.1:8080/health
```

Dừng cả hai process bằng Ctrl+C, sau đó xóa đúng thư mục tạm vừa tạo.
Tạo PKI mới trong một thư mục trống cho mỗi experiment. Helper tạo khóa EC riêng
cho từng leaf, gắn SAN `provider.local` và `gateway.local` cùng EKU theo vai trò.
Khóa CA chỉ tồn tại trong bộ nhớ của helper. File được tạo độc quyền với quyền
`0600`. Giữ toàn bộ thư mục PKI ngoài Git.

## Luồng xử lý

```text
caller ── HTTP ──> gateway ── HTTPS mTLS ──> provider
                    client leaf             server leaf + pin policy
                    CA + SAN                CA + fingerprint từ peer cert
```

1. Trước listen, hai service đọc manifest từ `PKI_MANIFEST`. Manifest có đúng
   ba trường `ca`, `old`, `new`. Mỗi generation có `server` và `client`,
   mỗi vai trò có tên file `cert` và `key` trong cùng thư mục. Loader kiểm tra
   quyền và chủ sở hữu, đọc có giới hạn, chặn symlink và hard link, giữ danh tính
   active từ lúc startup. Budget từng file là 8192 byte.
2. Provider bắt đầu với server leaf cũ và pin client cũ. Gateway chọn client
   leaf cũ, xác minh CA và SAN `provider.local` ở mỗi kết nối, dùng kết nối
   mới cho từng operation.
3. Rotate provider đọc các file new đã khai báo và kiểm tra chain trực tiếp đến
   CA, cert/key, thời hạn, SAN, EKU và fingerprint. Loader dùng hồ sơ cố định
   của PKI bài học: ECDSA P-256/SHA-256, một CA ký trực tiếp leaf, extension
   basicConstraints, keyUsage, SAN và EKU đúng theo vai trò. Extension
   ngoài hồ sơ, extension trùng và giá trị sai đều làm candidate bị từ chối.
   CA và leaf phải dùng thời gian DER theo RFC 5280, có đủ giây, kết thúc bằng
   `Z` và biểu diễn ngày giờ hợp lệ.
   Phạm vi kiểm tra trước khi đổi context chỉ bao gồm hồ sơ hai cấp này.
   Nếu cả hai fingerprint thay đổi, provider cài context mới và cập nhật snapshot
   pin đồng bộ trong một lượt event loop. Provider kiểm lại thời hạn của CA và
   cả hai leaf sau khi cài context. Nếu thời hạn không còn hợp lệ, provider phục
   hồi context cũ từ cert/key đã giữ trong RAM. Gateway cũng kiểm lại thời hạn
   ngay trước khi đổi snapshot. Context mới dùng cho kết nối mới. Clock đơn điệu
   tính cutoff từ lúc cài context thành công. Mặc định
   overlap là 1000 ms, có thể đặt `OVERLAP_MS` trong khoảng 100–5000 ms.
4. Rotate gateway sau khi provider đã mở overlap. Gateway chọn client leaf từ
   snapshot tại đầu operation. Một operation đã bắt đầu bằng leaf cũ có thể
   thành công nếu provider nhận yêu cầu trước cutoff. Provider xét lại chứng chỉ
   peer trên từng yêu cầu và so cutoff theo thời điểm admission. Tại cutoff,
   pin cũ bị chặn. Response đã được nhận trước cutoff tiếp tục trong giới hạn
   lifetime của socket.

## HTTP và TLS

| Route | Kết quả |
| --- | --- |
| `GET /health` | 200 `{"ok":true}`. Gateway trả kết quả từ trạng thái cục bộ. |
| `GET /value` | 200 `{"value":"certificate-rotation"}` hoặc 403 `client_pin_denied` từ provider sau khi kiểm đủ envelope. |
| `GET /status` | 200 với `generation`, `clientFingerprint`. Provider thêm `serverFingerprint` và `overlap` (`pending`, `open`, `closed`). |
| `POST /rotate` | Body duy nhất `{"generation":"new"}`. 200 trả cùng schema trạng thái. 409 `invalid_generation` nếu generation ngoài contract hay candidate lỗi, kể cả fingerprint trùng leaf cũ. |

Hai route control chỉ bật với `ROTATION_CONTROL=1`. Provider yêu cầu
mTLS và pin hợp lệ cho các route ứng dụng, bao gồm control. Gateway control
chỉ dành cho demo tin cậy trên loopback. Response JSON dùng
`application/json;charset=utf-8`. Lỗi thông thường có dạng
`{"error":{"code":"...","message":"..."}}` với hai chuỗi bằng nhau. Lỗi parser
HTTP của Node dùng phản hồi gốc.

Route sai trả 404, method sai trả 405 kèm `Allow`. Query ngoài contract,
framing hoặc JSON không hợp lệ trả 400. Raw header và body có giới hạn riêng
8192 byte. Body vượt giới hạn trả 413, media sai trả 415. Control kiểm UTF-8
nghiêm ngặt cho body JSON, kiểm key trùng và kiểu của mọi trường. Hai chiều
HTTP chỉ chấp nhận HTTP/1.0 và HTTP/1.1. Transfer-Encoding chỉ được phép trên
HTTP/1.1 với giá trị chunked. Mỗi tùy chọn Connection là một token ASCII.
Khoảng trắng quanh tùy chọn chỉ gồm SP hoặc HTAB. Header mở rộng có thể mang byte obs-text. Phản hồi HEAD chỉ gửi header,
giữ media type, độ dài biểu diễn JSON và Allow khi có.

Gateway giới hạn tám operation đồng thời. Dư tải trả 503 `busy`.
Deadline đơn điệu 500 ms bao gồm TCP, TLS, headers và hết HTTP body. Đến hạn
trả 504 `timeout`. Lỗi TLS, status ngoài contract kể cả redirect và 421,
hay JSON/framing peer sai trả 502 `upstream_failure`. Gateway đóng kết nối
sau message có Content-Length hoặc kết thúc chunked hợp lệ, chặn byte thừa
đã nhận và bỏ dữ liệu chưa đọc sau khi đóng. Gateway hủy operation khi socket
đóng hẳn, bị reset hoặc process shutdown. Client gửi FIN vẫn có thể đọc phản
hồi đầu tiên. CONNECT hoặc Upgrade đến sau request đầu bị bỏ qua để request
đầu giữ quyền gửi phản hồi và đóng kết nối. Provider giới hạn socket 500 ms tính từ TCP,
kể cả ClientHello chưa hoàn tất. Hai service dùng một request trên mỗi kết nối.

## Vận hành và giới hạn

Reload lỗi giữ nguyên snapshot, context và cutoff. Sau khi rotate thành công,
gọi lại bằng pin hợp lệ trả trạng thái hiện tại, giữ nguyên cutoff. Nếu mất
response của lệnh rotate, client có thể đọc `/status` bằng pin còn hiệu lực để
biết thao tác đã áp dụng hay chưa. Nếu pin cũ đã hết hạn, dùng chứng chỉ mới.
Nếu gateway vẫn dùng leaf cũ khi cutoff đóng, gọi local control để chuyển sang
leaf mới. Gateway thực hiện đúng một lần gọi provider cho mỗi `/value`.

Cutoff và generation sống trong RAM của từng process. Restart bắt đầu lại ở
`old`; nếu dùng lại cùng PKI, provider có thể nhận lại pin cũ. Quy trình mỗi
experiment dùng CA mới nên chứng chỉ của experiment trước bị từ chối ở TLS.
Demo xoay pin theo fingerprint của leaf dưới cùng CA trong một lần chạy.
Helper mặc định tạo khóa mới cho mỗi leaf. Đổi fingerprint không thu hồi
private key. Nếu khóa bị lộ, cần cấp leaf với khóa mới và xử lý khóa bị lộ
theo chính sách của bên cấp chứng chỉ. Demo chưa bao gồm
đổi trust root, CRL, OCSP, phân phối secret hay thu hồi bền vững. Hai service
dùng chung thư mục fixture để kiểm tra đầy đủ hai cặp cert/key. Triển khai thật
cần cách phân phối và cô lập private key theo từng service.
Tính liên tục trong demo phụ thuộc provider mở overlap và gateway chuyển đúng
thứ tự. Process hoặc host failure vẫn có thể làm gián đoạn request.

## Kiểm tra và bài tập

Chạy trực tiếp trên máy từ root repository:

```sh
node --test --test-name-pattern=unit: lessons/105-certificate-rotation/test/lesson.test.mts
node --test --test-name-pattern=integration: lessons/105-certificate-rotation/test/lesson.test.mts
npm run check
git diff --check
```

Từ cùng thư mục, `make test` chạy các bài kiểm tra của bộ điều phối bằng
Python rồi chạy `npm run check` trong container Docker cô lập.

- Đổi overlap thành 100 ms và quan sát kết quả khi chạy control thủ công.
- Sao chép một leaf cũ vào đúng file candidate trong thư mục tạm và quan sát
  409, fingerprint active và kết quả request sau lần rotate thất bại.
- Vẽ dòng thời gian của request bắt tay trước cutoff nhưng gửi HTTP sau cutoff.
- Thử restart bằng PKI cũ, rồi chạy một experiment với PKI mới và so sánh
  từ chối ở tầng HTTP pin với từ chối ở tầng TLS.

## Nguồn

- [Node 24.12 TLS, setSecureContext và TLSSocket](https://nodejs.org/download/release/v24.12.0/docs/api/tls.html)
- [RFC 5280](https://www.rfc-editor.org/rfc/rfc5280)
- [RFC 9110, HTTP semantics](https://www.rfc-editor.org/rfc/rfc9110)
- [RFC 9112, HTTP/1.1 message framing](https://www.rfc-editor.org/rfc/rfc9112)
