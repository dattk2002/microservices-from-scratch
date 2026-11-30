# JSON Patch nguyên tử và JSON Pointer

Hai tiến trình chia sẻ một hợp đồng HTTP. Gateway kiểm tra đầu vào và chuyển
tiếp đến một địa chỉ store cố định. Store sở hữu một tệp SQLite, một tài liệu
JSON và phiên bản của tài liệu đó. Bài này dùng Node.js **24.12 trở lên trong
nhánh 24**, bao gồm `node:sqlite`. Runtime chỉ dùng built-in. Từ thư mục gốc
repo, chạy `npm ci` nếu cần công cụ kiểm tra TypeScript đã ghim.

## Chạy thử

Ở terminal thứ nhất, từ thư mục gốc repo:

```bash
DB_PATH=./lesson-101.sqlite PORT=3101 node lessons/101-atomic-json-patch/store.mts
```

Ở terminal thứ hai:

```bash
STORE_ORIGIN=http://127.0.0.1:3101 PORT=4101 node lessons/101-atomic-json-patch/gateway.mts
```

Store yêu cầu `DB_PATH`. Giá trị `:memory:` dùng cơ sở dữ liệu tạm của tiến
trình. Cổng mặc định lần lượt là 3101 và 4101. Cả hai bind `127.0.0.1`, nhận
`PORT=0` và in một dòng JSON readiness có tên dịch vụ và cổng thực. Khi store
dùng cổng tạm, đọc cổng đó trước khi cấu hình `STORE_ORIGIN` cho gateway. Origin
chấp nhận HTTP hoặc HTTPS trên `127.0.0.1`, được chuẩn hóa trước khi so sánh
cổng, và phải khác điểm lắng nghe của gateway. HTTPS dùng xác thực TLS mặc định
của Node. Store mẫu phục vụ HTTP.

Với tệp SQLite mới, GET trả `{"version":0,"document":{"items":[0,1,2]}}`
và `ETag: "v0"`. Lệnh PATCH dưới đây di chuyển phần tử đầu đến vị trí 2
trong mảng sau khi xóa, rồi kiểm tra phần tử còn lại ở vị trí 0.

```bash
curl -i http://127.0.0.1:4101/document
curl -i -X PATCH http://127.0.0.1:4101/document \
  -H 'Content-Type: application/json-patch+json; charset=utf-8' \
  -H 'If-Match: "v0"' \
  --data '[{"op":"move","from":"/items/0","path":"/items/2"},{"op":"test","path":"/items/0","value":1}]'
curl -i http://127.0.0.1:4101/document
```

PATCH thành công trả `{"version":1,"document":{"items":[1,2,0]}}` và
`ETag: "v1"`. Gửi lại yêu cầu với `"v0"` sẽ nhận 412. Dừng store rồi mở
lại với cùng `DB_PATH` sẽ giữ tài liệu và phiên bản.

```bash
node --test --test-name-pattern=unit: lessons/101-atomic-json-patch/test/lesson.test.mts
node --test --test-timeout=15000 lessons/101-atomic-json-patch/test/lesson.test.mts
npm run check
make test
git diff --check
```

## Hợp đồng HTTP

`GET /document` không nhận body hoặc query. `PATCH /document` nhận mảng
0–16 operation, media type `application/json-patch+json` và duy nhất một
`If-Match` mạnh dạng `"vN"`, với `N` từ 0 đến 1.000.000. Charset tùy
chọn duy nhất là UTF-8. Mảng rỗng vẫn tăng phiên bản một lần. Cả hai trả
200 với đúng hai key `version` (số nguyên) và `document` (giá trị JSON),
cùng ETag mạnh tương ứng.

| HTTP | Mã lỗi | Điều kiện |
| --- | --- | --- |
| 400 | `invalid_query`, `invalid_body`, `duplicate_header`, `invalid_json`, `invalid_payload` | Query, framing, header lặp, JSON hoặc profile operation không hợp lệ |
| 404 | `not_found` | Đường dẫn sai |
| 405 | `method_not_allowed` | Method sai, có `Allow: GET, PATCH`. CONNECT bị từ chối ở đường xử lý socket riêng |
| 408 | `body_timeout` | Chưa đọc xong body yêu cầu trong 5 giây từ khi nhận headers |
| 409 | `patch_conflict` | Operation không áp dụng được, `test` thất bại hoặc phiên bản đã chạm trần |
| 412 | `precondition_failed` | Validator sai cú pháp, sai phạm vi hoặc không còn khớp |
| 413 | `too_large` | Body, operation, giá trị hoặc kết quả trung gian vượt giới hạn kích thước |
| 415 | `unsupported_media_type` | Sai loại nội dung, charset hoặc content encoding |
| 428 | `precondition_required` | Thiếu `If-Match` |
| 431 | `headers_too_large` | Phần header thô vượt 8192 byte |
| 500 | `internal_error` | Lỗi nội bộ cục bộ |
| 502 | `upstream_failure` | Peer mất kết nối, trả redirect, 421 hay vi phạm hợp đồng |
| 503 | `busy` | Đã có 8 lần gọi peer đang chạy |
| 504 | `timeout` | Hết deadline 500 ms khi gọi peer |

JSON response dùng `application/json;charset=utf-8`. Gateway yêu cầu peer
khai báo `charset=utf-8` trên cả phản hồi thành công và lỗi nghiệp vụ.
Charset UTF-8 vẫn là tùy chọn trên request PATCH. Lỗi ứng dụng có dạng
`{"error":{"code":"patch_conflict","message":"patch_conflict"}}`, với
`message` trùng `code`. Lỗi parser HTTP giữ cách trả lời mặc định của Node.
Request có Expect hoặc Upgrade bị từ chối. Các socket được tách khỏi HTTP
parser có thời hạn đóng riêng. Mỗi kết nối chỉ xử lý một request và phản hồi
với `Connection: close`. Hai chiều đều đo phần header trước khi Node chuẩn hóa,
tính cả dòng bắt đầu, khoảng trắng và dòng trống cuối. Header và payload có
trần riêng 8192 byte. Header liên quan được kiểm tra từ `rawHeaders` trước khi lấy giá trị.
Khoảng trắng tùy chọn trong header chỉ gồm dấu cách ASCII và tab ngang (SP/HTAB).
Body phải giải mã UTF-8 nghiêm ngặt, không được có key lặp sau khi giải escape.
Framing chunked được hỗ trợ cho body PATCH và response peer, không nhận trailer
hay nén. Response peer cần Content-Length hoặc chunked. Gateway kiểm tra
ranh giới framing trên dữ liệu nhận từ socket để phát hiện phần dư sau response
đầu tiên, kể cả khi Node bỏ phần dư trong cùng lần đọc.

## JSON Pointer và sáu operation

Pointer rỗng trỏ root. Pointer khác rỗng bắt đầu bằng `/`. Ví dụ
`/a~1b/~0` đi qua key `a/b` rồi key `~`. Với mảng, chỉ số thập phân
không có số 0 dư ở đầu. Token `-` nối vào cuối mảng khi ghi theo ngữ nghĩa
add (gồm đích của move và copy). Token `-` trong object là tên key bình
thường. Các key như `__proto__` và `constructor` cũng là dữ liệu bình
thường. Traversal object chỉ xét own properties.

| Operation | Key ngoài `op` và `path` | Hành vi |
| --- | --- | --- |
| `add` | `value` | Chèn phần tử mảng, đặt member object hoặc thay root |
| `remove` | Không có | Xóa phần tử hoặc member đã tồn tại |
| `replace` | `value` | Thay giá trị đã tồn tại, gồm root |
| `move` | `from` | Đọc và xóa nguồn rồi add ở đích. Đích không được nằm dưới nguồn |
| `copy` | `from` | Sao chép độc lập rồi add ở đích |
| `test` | `value` | So sánh cấu trúc. Thứ tự key object không quan trọng, thứ tự phần tử mảng có ý nghĩa |

Profile của bài từ chối key operation thừa và xóa root để luôn giữ một
tài liệu. Đây là ràng buộc ứng dụng. JSON Pointer giới hạn 256 byte UTF-8
và 8 segment, tính trên chuỗi pointer và số segment sau khi tách. Tài liệu,
toàn bộ object operation và mỗi kết quả trung gian có tối đa 4096 byte khi serialize,
128 node (root cũng là một node), sâu tối đa 8 (root ở độ sâu 0), và tối đa
256 byte UTF-8 cho mỗi chuỗi hoặc tên key. Với operation, tính cả object bao
ngoài và các trường như `op`, `path` và `value`. Engine sao chép theo cây JSON.
Nếu hai member đầu vào cùng tham chiếu một object JavaScript, mỗi member
nhận một bản sao độc lập. Engine đo số byte trên cây dữ liệu đã chuẩn hóa.
Object chỉ lấy thuộc tính riêng có thể liệt kê, còn array lấy các phần tử
theo index. Getter tại các vị trí dữ liệu bị từ chối, và hook `toJSON` ẩn
không được gọi. Đầu vào có vòng lặp bị chặn bởi giới hạn độ sâu.
Số phải hữu hạn trong đoạn
`[-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]`, có thể chứa phần thập
phân. Giá trị theo `JSON.parse` và Number của Node với độ chính xác tương
ứng. Một chuỗi operation tạm thời vượt trần 413 ngay cả khi bước sau thu nhỏ.

## Commit, lỗi và kết quả không chắc chắn

Gateway gửi đúng một request đến đường dẫn cố định `/document` bằng
`node:http` hoặc `node:https` với `agent:false`. Deadline đơn điệu 500 ms
chạy qua kết nối, TLS nếu có, headers và điểm kết thúc body theo framing HTTP.
Với `Content-Length`, body kết thúc khi đủ số byte khai báo. Với chunked, body
kết thúc sau chunk cuối và phần trailer. Gateway đóng kết nối sau khi nhận và
kiểm tra phản hồi hoàn chỉnh, dù peer vẫn giữ kết nối mở. Byte dư đã nhận bị
từ chối với 502 theo profile của bài. Byte đến sau khi gateway đóng kết nối
bị loại bỏ và không thể thay đổi phản hồi đã hoàn tất. [RFC 9112 §6.3](https://www.rfc-editor.org/rfc/rfc9112.html#section-6.3),
[RFC 9112 §9.6](https://www.rfc-editor.org/rfc/rfc9112.html#section-9.6).

Gateway kiểm tra schema,
status và ETag trước khi tạo response. Thành công PATCH còn phải có version
bằng version trong If-Match cộng 1. Các lỗi PATCH 409, 412 và 413 chỉ được
giữ nguyên khi envelope, code và message khớp hợp đồng store. Khi caller
ngắt kết nối hoặc gateway shutdown, lần gọi peer bị hủy và giải phóng slot.

Store mở transaction `BEGIN IMMEDIATE`, đọc phiên bản hiện tại, chạy engine
trên bản sao rồi ghi tài liệu và phiên bản kế tiếp cùng lúc bằng UPDATE có
điều kiện phiên bản. Nếu bước cuối thất bại, những bước trước chỉ thay bản
sao và transaction rollback. Hai PATCH cùng gửi một ETag có tối đa một lần
commit. SQLite đồng bộ và một hàng duy nhất giữ ví dụ nhỏ, đổi lại mỗi tác
vụ đồng bộ chiếm event loop của store. Bài này không cung cấp xác thực hoặc
quyền sửa theo đường dẫn JSON Pointer.

Store có thể đã commit trước khi kết nối mất hoặc deadline gateway hết.
Gateway không đọc trước, tự theo redirect hay retry PATCH. Sau 502 hoặc
504, caller có thể GET lại để xem phiên bản và tài liệu. Nếu có nhiều bên
ghi, snapshot mới tự nó không chứng minh một request cụ thể đã commit.
Muốn nhận diện lần ghi sau lỗi mạng cần hợp đồng bổ sung, chẳng hạn khóa
idempotency được ghi cùng transaction.

## Bài tập

1. Dự đoán kết quả khi move `/items/0` đến `/items/2`, rồi đổi thành move
   `/items/2` đến `/items/0` trên tài liệu mới.
2. Viết PATCH đưa giá trị vào `/a~1b`, thử thay key `__proto__`, rồi
   kiểm tra cả hai qua GET để thấy chúng được lưu như dữ liệu.
3. Thử viết một operation thành công rồi thêm `test` sai ở cuối. So sánh
   tài liệu và ETag trước và sau PATCH.
4. Thiết kế thêm khóa idempotency để phân biệt lần ghi đã commit và lần ghi
   chưa được xử lý, kể cả sau khi store khởi động lại.

Nguồn: [RFC 6902 — JSON Patch](https://www.rfc-editor.org/rfc/rfc6902),
[RFC 6901 — JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901),
[RFC 9110 — HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110),
[SQLite Transaction](https://www.sqlite.org/lang_transaction.html),
[Node.js SQLite](https://nodejs.org/docs/latest-v24.x/api/sqlite.html).
