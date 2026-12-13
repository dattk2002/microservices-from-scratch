# Opaque token, durable revoke và bounded cache

Bài này xây dựng authorization server (AS) và resource server chạy ở hai process Node.js. AS cấp một token ngẫu nhiên 32 byte. Resource gửi token về AS để kiểm tra trạng thái, rồi tự kiểm tra danh tính, scope, audience và hạn dùng trước khi cấp quyền. SQLite giữ trạng thái thu hồi qua restart. Cache dương giảm số lần gọi AS, đổi lại quyền đã cấp có thể tồn tại trong cửa sổ 200 ms sau khi thu hồi.

## Chạy thử

Bộ test dùng Linux để quản lý process group của các tiến trình con. Dùng Node.js thuộc nhánh **24**, từ **24.12.0** trở lên. Chạy `npm ci` ở thư mục gốc để cài TypeScript và type definitions đã ghim phiên bản. Runtime chỉ dùng module built-in. Chạy `make test` cần Make, Python 3, `prlimit` và Docker có daemon hoạt động.

Từ thư mục gốc, mở terminal thứ nhất. Giữ lại đường dẫn `DEMO_DIR` được in ra để dùng ở terminal thứ hai.

```bash
cd lessons/108-token-introspection-revocation
DEMO_DIR="$(mktemp -d)"
printf '%s\n' "$DEMO_DIR"
node auth.mts --init "$DEMO_DIR/keys"
KEY_DIR="$DEMO_DIR/keys" DB_PATH="$DEMO_DIR/keys/tokens.db" DEMO_CONTROL=1 PORT=8101 node auth.mts
```

Mở terminal thứ hai, dùng đường dẫn đã in và đợi `READY resource 8102`.

```bash
cd lessons/108-token-introspection-revocation
DEMO_DIR=/path/to/demo-directory
KEY_DIR="$DEMO_DIR/keys" AUTH_ORIGIN=http://127.0.0.1:8101 CACHE_MS=200 PORT=8102 node resource.mts
```

Trong terminal thứ ba, chạy CLI. Kết quả chỉ chứa giá trị được bảo vệ.

```bash
cd lessons/108-token-introspection-revocation
AUTH_ORIGIN=http://127.0.0.1:8101 RESOURCE_ORIGIN=http://127.0.0.1:8102 node run.mts
# {"value":"authorized"}
```

Cả hai server bind `127.0.0.1`. `PORT=0` chọn cổng tự do và in `READY <role> <port>`. Origin khai báo qua env phải là origin loopback đầy đủ, có cổng khác cổng server còn lại. Đặt `CACHE_MS=0` khi muốn kiểm tra AS trong từng lượt truy cập. Dừng hai server bằng Ctrl+C trước khi xóa thư mục demo. Secrets được sinh cục bộ và lưu trong thư mục mode `0700`, tập tin mode `0600`. Chỉ chạy `--init` với thư mục chưa tồn tại.

### Kiểm tra introspection và thu hồi qua restart

Chạy khối sau trong thư mục bài học. Script dùng thư mục và cổng riêng, đọc credential theo từng vai trò, giữ token trong bộ nhớ và chỉ in trạng thái của các bước. Hai lần khởi động AS dùng cùng một DB. Thực hiện luồng trong TTL 30 giây để phân biệt thu hồi với hết hạn.

```bash
node --input-type=module <<'JS'
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { loadCredential } from './keys.mts';

const root = mkdtempSync(join(tmpdir(), 'lesson108-demo-'));
try {
  const keys = join(root, 'keys');
  const init = spawnSync(process.execPath, ['auth.mts', '--init', keys], {
    stdio: 'ignore', timeout: 5000,
  });
  if (init.status !== 0) throw new Error('init_failed');

  async function withAuth(use) {
    const auth = spawn(process.execPath, ['auth.mts'], {
      env: {...process.env, KEY_DIR: keys, DB_PATH: join(keys, 'tokens.db'),
        DEMO_CONTROL: '1', PORT: '0'},
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const closed = new Promise(resolve => auth.once('close', resolve));
    auth.on('error', () => {});
    const timer = setTimeout(() => auth.kill('SIGKILL'), 5000);
    try {
      const lines = createInterface({input: auth.stdout});
      let port;
      for await (const line of lines) {
        const match = /^READY auth ([0-9]+)$/.exec(line);
        if (match) { port = match[1]; break; }
      }
      clearTimeout(timer);
      if (!port) throw new Error('startup_failed');
      await use('http://127.0.0.1:' + port);
    } finally {
      clearTimeout(timer);
      auth.kill('SIGKILL');
      await closed;
    }
  }

  async function post(origin, path, body, contentType, role) {
    const headers = {'Content-Type': contentType};
    if (role) headers.Authorization = 'Basic ' + loadCredential(keys, role).toString('base64');
    const response = await fetch(origin + path, {
      method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(2000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error('unexpected_status');
    }
    return response;
  }

  const formType = 'application/x-www-form-urlencoded';
  let form;
  let expiration;
  await withAuth(async origin => {
    const issued = await (await post(origin, '/issue', '{}', 'application/json')).json();
    if (typeof issued.access_token !== 'string') throw new Error('invalid_issue');
    form = new URLSearchParams({token: issued.access_token, token_type_hint: 'access_token'});
    const active = await (await post(origin, '/introspect', form, formType, 'resource-demo')).json();
    if (active.active !== true) throw new Error('expected_active');
    expiration = active.exp;
    console.log('introspect: active=true');
    const revoked = await post(origin, '/revoke', form, formType, 'demo-client');
    if (await revoked.text() !== '') throw new Error('expected_empty_body');
    console.log('revoke: HTTP 200');
  });

  await withAuth(async origin => {
    const inactive = await (await post(origin, '/introspect', form, formType, 'resource-demo')).json();
    if (inactive.active !== false || !(Date.now() < expiration * 1000)) {
      throw new Error('expected_inactive_before_expiry');
    }
    console.log('introspect sau restart: active=false');
  });
} catch {
  console.error('Không hoàn tất được demo.');
  process.exitCode = 1;
} finally {
  rmSync(root, {recursive: true, force: true});
}
JS
```

## Luồng và hợp đồng

| Bên nhận | Request | Thành công |
| --- | --- | --- |
| AS | `POST /issue` với JSON `{}` và `DEMO_CONTROL=1` | 200, JSON gồm `access_token`, `token_type: "Bearer"`, `expires_in: 30`, `scope: "read:value"` |
| AS | `POST /introspect` với Basic `resource-demo` | 200, `{"active":false}` hoặc active claims theo schema bên dưới |
| AS | `POST /revoke` với Basic `demo-client` | 200 thân rỗng, kể cả khi token không tồn tại |
| Resource | `GET /value` với Authorization Bearer | 200, `{"value":"authorized"}` |

Hai endpoint OAuth nhận form `application/x-www-form-urlencoded` với `token` bắt buộc và `token_type_hint` tùy chọn. Token đầu vào là chuỗi ASCII từ 1 đến 256 byte. Hint được đọc và kiểm tra encoding nhưng không ảnh hưởng đến tra cứu hay quyền thu hồi. Active reply có đúng sáu trường `active: true`, `client_id: "demo-client"`, `sub: "demo-user"`, `scope: "read:value"`, `aud: "urn:lesson:108:resource"` và `exp` (epoch giây nguyên an toàn). Inactive chỉ có `active: false`. AS không ghi raw token vào SQLite. Resource chỉ dùng SHA-256 của token làm khóa cache.

| Tình huống | HTTP và mã lỗi |
| --- | --- |
| Form, header hoặc query sai ở endpoint OAuth | 400 `invalid_request` |
| Method sai, body timeout, quá cỡ hoặc media sai ở endpoint OAuth | 405, 408, 413 hoặc 415 `invalid_request`. 405 có `Allow` |
| Basic thiếu hoặc sai sau khi đã kiểm input | 401 `invalid_client`, kèm `WWW-Authenticate: Basic realm="lesson-108"` |
| SQLite không hoàn tất thao tác OAuth | 500 `server_error` |
| Issue đủ tám token sống hoặc resource đủ tám RPC đang chạy | 503 `busy` |
| SQLite lỗi khi issue | 500 `internal_error` |
| Bearer thiếu, sai, inactive hoặc đã hết hạn khi cấp quyền | 401 `invalid_token`, kèm `WWW-Authenticate: Bearer error="invalid_token"` |
| Peer hỏng, sai schema, chuyển hướng hay trả status ngoài hợp đồng | 502 `upstream_failure` |
| Quá deadline RPC | 504 `timeout` |

Lỗi OAuth dùng `{"error":"invalid_request"}` và các mã trong bảng. Lỗi thường dùng `{"error":{"code":"busy","message":"busy"}}` với `message` bằng `code`. JSON response dùng `application/json;charset=utf-8`. Issue, introspect và revoke có `Cache-Control: no-store` và `Pragma: no-cache`. Route không tồn tại trả 404. Parser native có thể phản hồi trước khi ứng dụng nhận được request.

## Trạng thái và thời gian

- Issue dùng `BEGIN IMMEDIATE`, xóa row hết hạn, đếm row và chèn digest trong cùng transaction. Nếu tám token đều sống, cả tám còn nguyên. SQLite khóa writer giữa các process, còn khóa chính bảo đảm một digest duy nhất. Revoke xóa theo cả digest và client rồi commit trước 200. Restart đọc DB hiện tại. Lỗi lock hoặc commit trả 500. Sau lỗi kết nối, caller có thể gọi revoke lại với cùng token vì xóa row đã vắng vẫn thành công. Nếu issue đã commit rồi mất response, caller không nhận được token, nhưng digest vẫn chiếm một trong tám chỗ đến khi token hết hạn và được dọn ở lần issue sau. Gọi issue lại có thể chiếm thêm một chỗ. HTTP 500 không xác nhận commit. Ca kiểm thử giữ reader lock xác nhận rollback cho lỗi đó. Với lỗi I/O quanh thời điểm commit hoặc mất response, caller có thể chưa biết kết quả bền vững.
- Resource dùng LRU tối đa tám mục dương. Hạn của một mục là thời điểm dispatch RPC cộng **200 ms** trên đồng hồ đơn điệu. Ví dụ response hoàn tất sau 150 ms thì chỉ còn dưới 50 ms. Resource đọc lại cả đồng hồ hệ thống và đồng hồ đơn điệu tại quyết định cấp quyền cuối, kể cả sau khi cập nhật cache. Quyết định phải diễn ra trước `exp` và trước hạn đơn điệu. Hạn này áp dụng tại điểm kiểm tra trong ứng dụng. Thời điểm ghi response ra mạng còn phụ thuộc vào lịch chạy của hệ điều hành. Khi cache hết hạn, resource thực hiện introspection mới và từ chối nếu AS mất kết nối. `CACHE_MS=0` bỏ cache và giữ deadline RPC. Các request đang chạy vẫn có thể gặp race giữa introspection, revoke và thời điểm trả response.
- HTTP/1.1 giới hạn riêng 8192 byte cho start line và header trên wire, và 8192 byte payload sau bỏ chunk framing. Body có 500 ms từ headers. Mỗi socket chỉ phục vụ request đầu. HTTP body EOF là điểm kết thúc theo Content-Length hoặc zero chunk. Peer đóng TCP muộn vẫn hợp lệ nếu body hoàn tất đúng hạn. Outbound client từ chối byte response thừa đã đọc. Inbound server chỉ nhận body của request đầu, bỏ qua byte sau ranh giới đó và đóng kết nối sau khi trả response đầu. Cả hai phía từ chối trailer, chunk extension và encoding nén. Node 24 hỗ trợ kiểm soát pipeline bằng adapter parser, được kiểm tra lại ở phiên bản Node tối thiểu. Với request chunked, Node 24 có thể từ chối HTAB cuối giá trị Transfer-Encoding. Bộ quan sát đếm byte gốc rồi đổi HTAB thành SP tương đương trong riêng giá trị header này trước khi parser xử lý. Header mở rộng và payload giữ nguyên byte. RPC không redirect, retry hay dùng proxy. Client reset hoặc shutdown hủy RPC đang chạy.
- Đây là demo cục bộ. HTTP loopback không cung cấp mã hóa đường truyền. Basic chỉ là mã hóa Base64, nên cần TLS và vận hành secrets riêng trong hệ thống thực. `/issue` là điều khiển demo, không phải OAuth grant. Hai secret được đặt cùng một thư mục để chạy dưới cùng Unix user. Triển khai thật cần tách quyền hệ thống tập tin, quản lý secret, hạn chế mạng và chính sách theo từng client. DB local không phù hợp triển khai HA hay đồng bộ giữa nhiều máy. SQLite có thể giữ digest trong trang trống hoặc journal cho tới khi tái sử dụng, và TTL được dọn khi issue.

## Kiểm thử và bài tập

Từ thư mục gốc:

```bash
npm run typecheck
npm run test:unit
node --test lessons/108-token-introspection-revocation/test/*.test.mts
npm run check
make test
```

Unit kiểm tại 199, 200 và 201 ms, hạn token, LRU, schema và transaction in-memory. Integration tạo secret tạm, khởi động các process độc lập với cổng ngẫu nhiên, kiểm tra hai writer và restart, cùng fixture HTTP để kiểm framing, deadline và hủy request.

1. So sánh `CACHE_MS=0` và `CACHE_MS=200` khi gọi AS chậm. Ghi lại số RPC và khoảng quyền cũ có thể còn hiệu lực sau revoke.
2. Thử gửi hint khác nhau với cùng token, thu hồi bằng từng vai trò Basic và giải thích tại sao client không suy ra token tồn tại từ phản hồi revoke.
3. Thiết kế một biện pháp giảm tải cho cache miss đồng thời trên cùng digest. Giải thích tác động của việc nhiều caller cùng hủy và khi một caller chạm deadline trước các caller còn lại.

Nguồn chính: [RFC 7662 – Token Introspection](https://www.rfc-editor.org/rfc/rfc7662), [RFC 7009 – Token Revocation](https://www.rfc-editor.org/rfc/rfc7009), [RFC 9112 – HTTP/1.1](https://www.rfc-editor.org/rfc/rfc9112), [Node.js SQLite](https://nodejs.org/docs/latest-v24.x/api/sqlite.html).

Adapter Node 24 giữ `agent:false`: lấy và kiểm tra agent tạm của ClientRequest
để thu hồi cả socket chưa phát event `socket`. Mỗi lần gọi hủy agent riêng và
chờ request/socket đóng; không pool hoặc tái sử dụng kết nối.

Kiểm thử descendant cần PID 1 có chức năng reap orphan: fixture chỉ nhận diện
`init` (SysV init), `systemd`, `docker-init`, `tini` hoặc `dumb-init` qua `/proc/1/comm` và kiểm tra
trước khi tạo descendant. Khi chạy trong container, dùng `--init`; `make test`
đã bật tùy chọn này. Container đặt Node hoặc shell làm PID 1 không thuộc môi
trường của ca kiểm thử đó. Xem [Docker về init và reap process](https://docs.docker.com/reference/cli/docker/container/run/#specify-an-init-process).

Khi hop cuối của CLI đã nhận đủ body đúng framing trước deadline, thời gian chờ đóng handle cục bộ không đổi kết quả thành timeout. CLI vẫn chờ join request và socket trước khi kết thúc; hop tiếp theo tiếp tục dùng deadline chung.

Deadline nhận body được phân loại bằng mốc EOF của framing trong wire observer, trước khi callback native hoặc continuation có thể chạy muộn. EOF phải đến trước cutoff; native parser vẫn phải hoàn tất và số byte decoded phải khớp trước khi route được gọi.

Wire observer ghi mốc headers, EOF và lỗi framing khi nhận batch byte. Budget nhận body bắt đầu ở wire header EOF. Inbound chờ native parser hoàn tất và payload khớp byte trước route. Outbound dùng status/header từ native response event và EOF từ raw framing đã kiểm tra, sau đó join request/socket; outbound không chờ native body end. EOF đúng hạn kết thúc timer body. Bodyless route nhận cả fixed-length và chunked dưới cùng budget rồi mới từ chối payload; declared length quá cap vẫn trả 413 ngay. Kiểm tra target đi trước route/method; HTTP version được kiểm tra sau route/method.
