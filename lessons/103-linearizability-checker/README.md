# 103 · Kiểm chứng linearizability từ lịch sử HTTP

Một register lưu đúng một số nguyên từ 0 đến 3. Observer đặt câu hỏi về lịch sử
đã thu được: có thể xếp các thao tác thành một thứ tự tuần tự tuân theo hành vi
của register và vẫn giữ thứ tự thời gian thực giữa các thao tác không chồng lấn
hay không?

## Chạy thử

Cần Node.js từ **24.12.0** đến hết nhánh 24. Runtime chỉ dùng built-in của Node.
Chạy lệnh từ thư mục gốc repo, dùng ba terminal. Bắt đầu với một process register
mới để giá trị ban đầu của từng thí nghiệm là 0.

```sh
PORT=8103 node lessons/103-linearizability-checker/register.mts
```

```sh
PORT=8203 STORE_ORIGIN=http://127.0.0.1:8103 node lessons/103-linearizability-checker/gateway.mts
```

```sh
GATEWAY_ORIGIN=http://127.0.0.1:8203 SCENARIO=serial node lessons/103-linearizability-checker/observer.mts
```

Hai server in một dòng JSON readiness có `port`. Có thể đặt `PORT=0` để hệ điều
hành cấp cổng rồi điền cổng thực vào biến origin tương ứng. Cổng mặc định của
register và gateway lần lượt là 8103 và 8203. Origin peer cố định trên
`127.0.0.1`, không có credentials, path khác `/`, query hay fragment. Gateway
từ chối cổng peer trùng cổng bind sau chuẩn hóa. Dùng Ctrl-C để dừng từng server.

Ở chế độ mặc định `strong`, chuỗi GET, PUT 1, GET thấy các giá trị 0, 1, 1.
Để tái hiện lỗi, dừng cả hai server, chạy lại register mới và thêm
`MODE=stale` vào lệnh gateway. Chạy lại observer. Lần GET đầu prime snapshot 0.
Gateway vẫn chuyển PUT 1 tới register và trả xác nhận từ register. Lần GET sau
đọc snapshot 0, tạo `violation`. Chế độ teaching này cố ý giữ dữ liệu cũ.

Observer hỗ trợ `SCENARIO=write-read` để bỏ bước prime và `SCENARIO=overlap`
để gửi một PUT và một GET đồng thời, sau đó thêm GET thứ hai. Kịch bản overlap
được dùng với fixture barrier trong integration test để kiểm soát thời điểm
trả lời. CLI chỉ in một JSON report và không mở listener.

Các lệnh kiểm chứng cần các development dependency được khóa ở root repo.
Cài chúng từ thư mục gốc trước khi chạy kiểm chứng:

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run test:unit
node --test --test-timeout=15000 lessons/103-linearizability-checker/test/lesson.test.mts
```

## API và luồng dữ liệu

```text
observer CLI ── HTTP ──> gateway ── HTTP ──> register trong bộ nhớ
     │
     └── history đã kiểm tra ──> checker thuần
```

| Route | Request | Thành công |
| --- | --- | --- |
| `GET /value` | Không có body | `200 {"value":0}` nếu register đang là 0 |
| `PUT /value` | Đúng một trường `value`, số nguyên 0–3 | `200` với đúng giá trị đã gửi |

PUT thay giá trị trước khi trả lời. Gateway strong chuyển từng request đúng
một lần và trả envelope do chính nó tạo sau khi kiểm chứng phản hồi. Ở chế độ
stale, GET đầu thành công giữ snapshot cho đến khi dừng gateway. Mỗi process
register lưu một giá trị trong RAM, mất khi dừng process.

Response JSON dùng `application/json;charset=utf-8`. PUT nhận
`application/json` với charset UTF-8 tùy chọn. Header dạng wire và body có giới
hạn riêng 8192 byte. Giới hạn body đếm byte payload sau khi HTTP giải mã
transfer framing và trước khi giải mã UTF-8 hoặc JSON. Metadata chunked nằm
ngoài phép đếm body. HTTP/1.0 có `Transfer-Encoding` bị từ chối ở cả
request lẫn response (RFC 9112 §6.1). Giới hạn header đo phần header được tuần tự hóa trên wire.
JSON UTF-8 lỗi, key trùng sau giải mã, mảng, primitive và
trường ngoài schema đều bị từ chối theo lớp kiểm tra tương ứng. Với `value`,
số trên wire phải biểu diễn chính xác một số nguyên từ 0 đến 3. Ví dụ, `1.0`
và `1e0` hợp lệ, còn `1.00000000000000001` và `1e-400` bị từ chối dù
JavaScript có thể làm tròn chúng thành 1 và 0.

| Status | Contract |
| --- | --- |
| 400 | Query, header/framing, JSON hoặc giá trị sai |
| 404 | Route không tồn tại |
| 405 | Method sai, có `Allow: GET, PUT` |
| 408 | Body đến quá chậm |
| 413 | Body quá lớn |
| 415 | Media hoặc encoding không hỗ trợ |
| 431 | Header wire quá lớn |
| 502 | Peer không kết nối được hoặc sai contract, kể cả redirect, 421 và echo sai |
| 503 | Gateway đã có 8 outbound operation; request bị loại trước khi forward |
| 504 | Hết deadline outbound |

Lỗi do ứng dụng trả có dạng `{"error":{"code":"busy","message":"busy"}}`,
với `message` bằng `code`. HTTP/1.1 yêu cầu một header `Host`. Bài này
chấp nhận `127.0.0.1` hoặc `localhost`, có thể kèm cổng từ 1 đến 65535.
Nếu HTTP/1.0 gửi `Host`, header đó cũng phải theo cú pháp này. Thiếu
`Host` bắt buộc, giá trị rỗng hoặc sai cú pháp trả 400 `invalid_host`.
Lỗi parser HTTP của Node giữ phản hồi gốc. Server
chỉ xử lý request đầu tiên trên mỗi kết nối và đóng kết nối sau phản hồi.
Framing của request đầu xác định nó có body hay không, kể cả khi request kế
tiếp đến trong cùng lần đọc socket. Server từ chối Upgrade, CONNECT và Expect
theo route contract nếu đó là request đầu. Nếu CONNECT hoặc Upgrade đến sau,
server bỏ qua và để phản hồi đầu đóng kết nối. Gateway hủy outbound khi
kết nối của caller đóng hẳn, bị reset hoặc khi dừng process, và luôn trả lại
slot. TCP FIN chỉ đóng chiều gửi của caller. Caller vẫn có thể đọc phản
hồi. Ứng dụng giữ deadline outbound ban đầu khi nhận FIN. Không có hàng đợi, retry, proxy, giải nén hay tự chuyển hướng.

Mỗi outbound có deadline đơn điệu 500 ms qua connect, TLS nếu dùng HTTPS,
header và hết **HTTP body**. Với response có Content-Length hoặc chunked, body
kết thúc tại ranh giới của framing. Client đóng kết nối sau đó dù peer chưa gửi
TCP FIN. Dữ liệu dư đã nhận cùng message hoặc trailer khiến response bị loại.
Toàn thí nghiệm có ngân sách 8 giây. Khi hết ngân sách, CLI dừng gửi request
mới và xuất báo cáo `inconclusive` với lịch sử đã ghi. PUT đang chờ xác nhận
vẫn xuất hiện trong lịch sử với `response: null`. CLI chạy nhiều nhất hai
request đồng thời trong các kịch bản hiện có, dưới giới hạn tám.

## Lịch sử và kết quả không chắc chắn

Một observer duy nhất tăng sequence khi invoke và khi đã nhận, kiểm tra hết
response. Mỗi operation trong `history` có `id`, `kind`, `invocation`,
`response`, `value`. Sequence là số nguyên dương an toàn, duy nhất giữa mọi
event. Một response hoàn tất có sequence lớn hơn invocation tương ứng. Không
cần đồng bộ đồng hồ giữa các máy. Thời điểm hiệu lực ở store có thể xảy ra một
lúc trước response mà observer xác nhận.

Nếu PUT bị timeout, mất kết nối, trả body lỗi hoặc echo sai, observer giữ
`response: null` và `value` bằng input gốc. `trace` ghi `timeout`,
`disconnect` hoặc `protocol_error` riêng. Nếu peer đóng kết nối trước khi gửi
byte phản hồi nào, trace ghi `disconnect`. Nếu kết nối đóng khi header mới đến
một phần, trace ghi `protocol_error`. Với PUT 1 đã ghi nhưng trả echo 2,
lịch sử giữ PUT 1 pending. GET 1 kế tiếp có thể giải thích được bằng cách chọn
PUT đó vào witness. Một GET không xác minh được có cả `response` và `value`
là null và không ràng buộc state. Chỉ response 503 có đúng envelope
`busy` theo contract gateway mới cho phép observer bỏ operation dưới dạng
rejection không có effect.

Fixture kiểm thử giữ response PUT sau khi update. GET đầu đợi effect nếu nó
đến sớm, trả giá trị mới, rồi GET thứ hai mở barrier cho response PUT. Điều này
tạo được trường hợp GET trả lời trước PUT mà vẫn thấy giá trị PUT đã ghi.
Fixture lost ack đóng socket sau effect. Fixture phản hồi sai giữ lại effect
để phép kiểm tra có thể phân biệt một response thất bại với một lần ghi thất bại.

## Checker và giới hạn

Checker bắt đầu từ state 0 và thử các thao tác theo đặc tả register tuần tự.
Read hoàn tất phải khớp state, write cập nhật state. Với mọi cặp thao tác mà
response của A đứng trước invocation của B, A phải xuất hiện trước B nếu B
được chọn, kể cả khi B là write pending. Ví dụ read 1 đã trả xong trước khi
PUT 1 đầu tiên được invoke thì pending write đó không thể giải thích read 1.

Checker được phép bỏ qua hoặc chọn hoàn tất từng pending write. Nó memoize các
nhánh thất bại theo cặp (bitmask thao tác đã xếp, giá trị register). Tối đa 10
operation, 50.000 bước mở rộng và deadline 500 ms. Khi gọi trực tiếp,
`checkHistory` ném `TypeError` nếu history sai schema trước khi tìm kiếm. Report chứa `history`,
`trace`, `verdict`, `witness` và `explored`:

- `linearizable` kèm danh sách ID theo một thứ tự hợp lệ.
- `violation` khi đã loại hết các thứ tự có thể.
- `inconclusive` khi giới hạn dừng tìm kiếm, với `witness: null`.

Witness chỉ chứng minh khả năng giải thích lịch sử đã quan sát, không chứng
minh mọi lần chạy của dịch vụ. Register và gateway là thí nghiệm loopback
không có durability, replication hay nhiều register. Khi nhiều write pending,
một số witness có thể giải thích được lịch sử dù không xác định được effect nào
đã thực sự xảy ra. Muốn giảm kết quả chưa biết cần bằng chứng bổ sung từ API và
mô hình lỗi rõ ràng.

## Bài tập

1. Thêm một lịch sử có hai PUT chồng lấn, một PUT mất ack, và một GET hoàn
   tất. Viết tay hai thứ tự thử rồi so với witness.
2. Giảm `maxSteps` xuống 0 và xác nhận cùng history trả `inconclusive`.
3. Đổi giá trị trong ví dụ GET sau write ack và chỉ ra cạnh thứ tự thời gian
   thực cấm checker đặt GET lên trước PUT.
4. Thiết kế thêm một status cho rejection trước effect. Viết schema và test
   giá trị lỗi không thuộc contract trước khi thay đổi observer.

## Nguồn

- Herlihy và Wing, *Linearizability: A Correctness Condition for Concurrent Objects*. [Bài báo gốc](https://cs.brown.edu/people/mph/HerlihyW90/p463-herlihy.pdf)
- IETF, *HTTP/1.1*, mục framing, chunked và vòng đời kết nối. [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112.html)
- Node.js 24, HTTP server, client và raw headers. [Node.js HTTP](https://nodejs.org/docs/latest-v24.x/api/http.html)

API `parseHistory` và `checkHistory` chỉ nhận lịch sử dữ liệu thông thường.
Proxy, kể cả Proxy đã revoke, và các trường accessor bị từ chối trước khi đọc
giá trị; chúng không đại diện cho lịch sử JSON đã được observer thu nhận.
`parseHistory` trả `undefined` cho đầu vào sai; `checkHistory` ném `TypeError`.
