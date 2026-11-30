# Nhân bản log theo đa số và sửa suffix phân kỳ

Bài thực hành phần **log replication của Raft trong một nhiệm kỳ leader cấu hình cố định**. Ba tiến trình độc lập chạy trên loopback, mỗi tiến trình giữ một tệp SQLite. Node `a` là leader nhiệm kỳ 2 và node `b`, `c` là follower. Đa số gồm leader và ít nhất một follower khác đã ghi bền prefix tương ứng.

Thí nghiệm giả định các node loopback đáng tin, không Byzantine, không mất hoặc sửa hỏng DB, không clone DB sang identity khác. Bài không triển khai bầu cử, failover, leader completeness qua nhiều nhiệm kỳ, snapshot hay toàn bộ Raft. `GET /state` đọc trạng thái cục bộ tại thời điểm xử lý và không bảo đảm linearizability.

## Chạy thử

Cần Node **24.12 trở lên trong nhánh 24**, shell POSIX và curl. Runtime chỉ dùng module built-in. Từ root repository, mở ba terminal với cùng thư mục làm việc. Mỗi terminal chạy một dòng riêng.

```sh
NODE_ID=b PORT=7101 DB_PATH=./replica-b.sqlite node lessons/102-majority-log-replication/node.mts
NODE_ID=c PORT=7102 DB_PATH=./replica-c.sqlite node lessons/102-majority-log-replication/node.mts
NODE_ID=a PORT=7100 DB_PATH=./replica-a.sqlite PEER_B_ORIGIN=http://127.0.0.1:7101 PEER_C_ORIGIN=http://127.0.0.1:7102 node lessons/102-majority-log-replication/node.mts
```

Readiness là một dòng JSON như `{"id":"b","port":7101}`. `PORT=0` lấy cổng tạm, khi đó dùng cổng readiness của hai follower trong origin cấu hình cho leader. Mọi listener bind `127.0.0.1`. Peer origin HTTP hoặc HTTPS phải là origin loopback cố định, không path tùy ý, userinfo, query hay fragment. Leader từ chối hai cổng peer trùng nhau sau chuẩn hóa và từ chối cổng của chính mình trùng peer. HTTPS dùng xác minh TLS mặc định của Node. Các tiến trình demo mở HTTP.

```sh
curl -i http://127.0.0.1:7100/entries -H 'Content-Type: application/json' -d '{"operationId":"order-41","value":37}'
curl -i http://127.0.0.1:7100/replicate -H 'Content-Type: application/json' -d '{}'
curl -i http://127.0.0.1:7102/state
```

Dừng `c`, gửi thao tác mới và quan sát leader vẫn commit với `b`. Sau đó dừng cả `b`, gửi một ID mới, xem entry pending trên `a`. Mở lại `b` với cùng tệp DB và cổng, gửi lại chính xác ID và value hoặc chạy `/replicate`. Giữ từng tệp DB để quan sát restart. Dùng đường dẫn DB mới để bắt đầu thí nghiệm khác.

`NODE_ID` và `DB_PATH` là bắt buộc. `DB_PATH` nhận đường dẫn tệp thông thường, tương đối hoặc tuyệt đối. Node từ chối `:memory:` và mọi URI SQLite bắt đầu bằng `file:` trước khi mở DB. `ROLE` tùy chọn phải khớp `leader` hoặc `follower` theo ID, `TERM` tùy chọn phải là `2`. Cổng mặc định lần lượt là 7100, 7101, 7102. Origin mặc định của `b` và `c` là hai cổng follower trong ví dụ. `BOOTSTRAP` mặc định là `{"entries":[],"commitIndex":0}`. Có thể truyền ví dụ sau khi chạy node với DB mới.

```sh
NODE_ID=b PORT=7101 DB_PATH=./seeded-b.sqlite BOOTSTRAP='{"entries":[{"index":1,"term":1,"operationId":"seed-1","value":1},{"index":2,"term":1,"operationId":"seed-2","value":2}],"commitIndex":0}' node lessons/102-majority-log-replication/node.mts
```

Bootstrap chỉ nhận prefix term 1 với index liên tiếp từ 1, `operationId=seed-i`, `value=i` và `commitIndex=0`. Giới hạn bootstrap của follower là 16, của leader là 15 để dành chỗ cho entry term 2. Leader đã append hợp lệ đủ 16 entry vẫn mở lại được. DB lưu identity, role, term và bootstrap đã chuẩn hóa. Phải dùng lại cấu hình bootstrap ban đầu khi mở DB. Origin là cấu hình định tuyến của tiến trình và có thể đổi cổng giữa các lần chạy nếu vẫn trỏ đúng node.

## Giao thức HTTP

| Node | Route | Body | Kết quả |
| --- | --- | --- | --- |
| Mọi node | `GET /state` | Không | 200 với `{id,term,commitIndex,entries}` |
| Leader | `POST /entries` | `{operationId,value}` | 200 với `{index,committed:true}` sau commit bền |
| Leader | `POST /replicate` | `{}` | 200 với `{state,peers}`, kể cả khi có tiến độ một phần |
| Follower | `POST /append-entries` | `{leaderId,term,prevLogIndex,prevLogTerm,entries,leaderCommit}` | 200 với `{id,term,matchIndex}` sau khi SQLite ghi bền |

Entry có đúng `{index,term,operationId,value}`. Index từ 1 đến 16, ID dài 1–32 ký tự ASCII (0–127, gồm khoảng trắng và ký tự điều khiển được escape trong JSON), value là số nguyên từ 0 đến 100. `GET /state` và `state` trong report thêm flag `committed` cho từng entry. Mục trong `peers` có `{id,matchIndex,outcome}` theo thứ tự b, c. `matchIndex` là prefix có bằng chứng đã kiểm tra. `caught_up` xác nhận prefix log, `failed` là lỗi hoặc phản hồi sai hợp đồng, `timeout` là hết thời gian trước khi xác nhận được prefix đích. `caught_up` không xác nhận remote đã tăng commit index.

Response dùng `application/json;charset=utf-8`. Lỗi ứng dụng dùng `{error:{code,message}}` với `message=code`.

| Status | Code | Khi xảy ra |
| --- | --- | --- |
| 400 | `invalid_body`, `invalid_query`, `duplicate_header` | Schema, UTF-8, key, query, header hoặc framing sai |
| 404 | `not_found` | Route không tồn tại trên role hiện tại |
| 405 | `method_not_allowed` | Method sai, có header `Allow` |
| 409 | `operation_conflict`, `log_full` | ID đã có value khác hoặc không còn chỗ |
| 409 | `current_term_required` | Entry term 1 còn pending và chưa có entry term 2 theo sau để commit prefix |
| 409 | `prefix_mismatch`, `protocol_violation` | Follower thiếu prefix hoặc request mâu thuẫn với log đã biết |
| 413 | `too_large` | Body vượt 8192 byte |
| 415 | `unsupported_media_type` | Media hoặc content encoding không hỗ trợ |
| 431 | `headers_too_large` | Header serialize vượt 8192 byte |
| 500 | `internal_error` | Lỗi SQLite hoặc lỗi xử lý cục bộ |
| 502 | `upstream_failure` | Write chưa đủ phiếu và phản hồi peer lỗi, sai hợp đồng hoặc không kết nối được |
| 503 | `busy` | Leader đang xử lý một lệnh ghi hoặc catch-up khác |
| 504 | `timeout` | Write chưa hoàn tất trong deadline hoặc body đến quá chậm |

Lỗi do HTTP parser của Node phát hiện giữ phản hồi gốc của Node. RPC kiểm header thô, framing, UTF-8, status và JSON schema, từ chối đồng thời nhiều response trong một lần đọc, không theo redirect, proxy hay giải nén. Content-Length hoặc chunked framing xác định điểm kết thúc HTTP body. Cả request và response HTTP/1.0 dùng Transfer-Encoding đều bị từ chối theo RFC 9112 §6.1. TCP FIN có thể đến sau điểm đó. Giới hạn body là 8192 byte payload sau khi bỏ framing chunked, tính trước khi giải mã UTF-8 và JSON. Header serialize có giới hạn riêng 8192 byte. Một thao tác có ngân sách đơn điệu 500 ms từ lúc bắt đầu đọc body tới RPC cuối, bao gồm connect, TLS, headers và body EOF. Hai peer chạy song song với nhiều nhất hai RPC đang hoạt động, thấp hơn giới hạn chung tám. Caller ngắt trước khi gửi xong phản hồi hoặc dịch vụ shutdown sẽ hủy công việc. Không có hàng đợi hay tiến trình đồng bộ nền.

## Vòng đời của một entry

1. Leader kiểm schema và admission rồi ghi entry pending bằng SQLite. Cùng ID và value dùng lại index đã ghi. ID có value khác không thay đổi log.
2. Leader chụp request theo `nextIndex` của từng follower. Follower so sánh `prevLogIndex` và `prevLogTerm`. Prefix rejection hợp lệ đưa `nextIndex` về 1 một lần để gửi lại log đầy đủ. Rejection thứ hai kết thúc lượt của peer. Mỗi peer dùng tối đa 16 lần gửi tổng cộng trong cùng deadline.
3. Follower giữ entry trùng index, term và command. Khi term khác, follower cắt suffix xung đột phía sau `commitIndex` rồi append phần mới. Entry cùng term nhưng khác command, hoặc cắt vào prefix committed, bị từ chối. Các entry term 1, kể cả qua RPC, phải đúng recipe canonical. SQLite cập nhật log và commit index trong một transaction trước ACK.
4. Một ACK thành công phải có đúng danh tính, term và `matchIndex=prevLogIndex+entries.length` của request đã gửi. Với heartbeat rỗng, follower chỉ chứng minh prefix đến `prevLogIndex`, dù trên đĩa còn suffix. Follower chỉ tăng commit đến giá trị nhỏ hơn giữa `leaderCommit` và prefix vừa xác nhận. Thông tin đã commit không lùi.
5. Leader xử lý ACK lúc đến. Khi đủ đa số, leader ghi commit đến entry term 2 đã xác nhận và commit gián tiếp các entry cũ trước nó. `/entries` hủy RPC nhân bản dư và trả 200 ngay sau khi ghi commit bền. Handler giữ quyền xử lý lệnh trong thời gian còn lại của cùng deadline để thử gửi thông báo commit cho follower vừa xác nhận đa số. Lệnh ghi hoặc catch-up khác nhận 503 trong khoảng này. Kết quả thông báo không ảnh hưởng đến phản hồi đã gửi. `/replicate` cho cả hai peer cơ hội replay và nhận thông báo commit trong cùng lượt, kể cả khi peer nhanh đã đủ phiếu. Nếu một thông báo commit lỡ deadline, lượt sau có thể gửi lại.

Log không được áp dụng lên một state machine trong bài này. SQLite lưu cả prefix và commit index ở một hàng, dùng transaction đồng bộ. Lựa chọn đó đơn giản với trần 16 entry, nhưng serialize toàn bộ log mỗi lần ghi và có thể chặn event loop trong lúc I/O cục bộ. Deadline được kiểm lại sau thao tác đồng bộ. Mỗi lần ghi so khớp cấu hình, log đã đọc và commit index với hàng hiện tại trong cùng transaction. Nếu hai tiến trình mở chung tệp, tiến trình giữ trạng thái cũ bị từ chối khi ghi và trả 500. Lỗi ghi khóa các lần ghi tiếp theo cho tới khi restart. Leader giữ log và commit index bền, còn `nextIndex` và `matchIndex` được suy ra lại từ RPC sau restart.

Client nhận 502, 504 hoặc mất kết nối có thể chưa biết kết quả cuối cùng. Entry pending không bị tự động xóa và một follower có thể đã persist dù ACK bị mất. Dùng lại ID và value để tra hoặc tiếp tục, không đổi ID cho cùng thao tác. Một entry term 1 không thể tự tạo mốc commit mới dù đã có nhiều bản sao. Nếu retry entry term 1 đang pending khi log chưa có entry term 2 theo sau, leader trả 409 `current_term_required`, giữ nguyên log và commit index, không gửi RPC. Append một thao tác mới với ID riêng, rồi retry ID cũ để nhận 200 với index ban đầu sau khi prefix đã commit. Nếu entry term 2 đã có nhưng còn pending, retry ID cũ có thể tiếp tục nhân bản để commit cả prefix. Đường `/replicate` báo tiến độ một phần, vì vậy client cần đọc từng outcome.

## Kiểm thử và bài tập

```sh
npm ci
npm run typecheck
npm run test:unit
node --test --test-timeout=15000 lessons/102-majority-log-replication/test/lesson.test.mts
```

Integration test chạy subprocess độc lập, cổng tạm và tệp SQLite riêng. Fixture điều khiển mất ACK, ACK sai, phản hồi quá hạn và replay lệch tốc độ. Trigger SQLite tái hiện lỗi cập nhật để quan sát rollback và trạng thái khóa ghi. Một ca khác mở hai tiến trình leader trên cùng tệp để kiểm tra entry đã commit còn nguyên sau lần ghi từ tiến trình giữ trạng thái cũ.

1. Seed leader với 15 entry term 1 rồi append một entry term 2. Dự đoán commit index trước và sau write, sau đó khởi động lại leader và thử catch-up hai follower rỗng.
2. Seed follower dài hơn leader. Dùng heartbeat rỗng để quan sát suffix vẫn tồn tại và `matchIndex` chỉ bằng prefix được chứng minh. Append term 2 vào điểm phân kỳ rồi so sánh log hai node.
3. Dừng cả hai follower, tạo nhiều entry pending, rồi mở lại một follower. So sánh kết quả khi retry một ID với khi gọi `/replicate`.

Nguồn chính thức

- Raft, mục 5.3 và 5.4. [In Search of an Understandable Consensus Algorithm](https://raft.github.io/raft.pdf)
- Node.js, API SQLite và HTTP. [SQLite](https://nodejs.org/docs/latest-v24.x/api/sqlite.html) · [HTTP](https://nodejs.org/docs/latest-v24.x/api/http.html)
- HTTP/1.1 framing, mục 6.1, 6.3, 7.1 và 9.6. [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112.html)
