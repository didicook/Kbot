# Plan: Bộ nhớ chung cho bot, không phụ thuộc CLI

Status: draft · 2026-12-01

## Tóm tắt

Hiện tại "trí nhớ" của bot nằm trong session file của từng CLI (Claude Code,
Codex), còn `kbot.db` chỉ dùng để hiển thị chat. Plan này đổi lại: **`kbot.db`
là nguồn sự thật cho trí nhớ của bot**, session của CLI chỉ còn là cache để chạy
nhanh hơn. Nhờ vậy:

- Đổi provider (Claude ↔ Codex), mất session file, hay đổi config thì bot vẫn
  nhớ cuộc hội thoại.
- Thêm một CLI mới chỉ cần viết một adapter, không phải lo chuyện trí nhớ.
- Tốc độ gần như không đổi so với bây giờ.

## Hiện trạng

| Phần | Đang làm gì | File |
| --- | --- | --- |
| Lưu chat | Bảng `messages` (`id`, `bot_id`, `created_at`, `body` JSON). Chỉ dùng để UI hiển thị, onboarding đọc lại card setup. | `migrations/0001`, `0006`, `src/store.rs` |
| Trí nhớ của bot đơn | Không đọc từ DB. Lưu `claude_session_id` / `codex_session_id` trên bảng `bots`, mỗi lượt chạy CLI với `--resume <id>` (Claude) hoặc `resume <id>` (Codex). | `src/agent.rs:203-236`, `src/claude.rs:288-292`, `src/codex.rs:341-346` |
| Session của Claude | `~/.claude/projects/<cwd>/<session-id>.jsonl`, cwd là `agents/<bot_id>`, nên mỗi bot một folder. | `src/agent.rs:56` |
| Session của Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-…-<thread-id>.jsonl`, tất cả bot lẫn chung theo ngày. | `src/codex.rs:104` |
| Team chat | **Đã** lấy context từ DB: `history()` lấy 12 message gần nhất, mỗi cái cắt 1500 ký tự, nhét vào prompt của lead. | `src/teams.rs:36`, `src/teams.rs:211-231` |
| Hoạt động tool | Mỗi tool call đã được lưu thành `System` message dạng "Reading X…", "Searching the web for …" (không có kết quả tool). | `src/agent.rs:380`, `src/agent.rs:514` |

### Vấn đề

1. **Đổi provider là mất trí nhớ.** Claude và Codex mỗi bên một session riêng,
   không biết bên kia đã nói gì.
2. **Session file mất thì bot quên hết**, dù chat trên màn hình vẫn còn
   (`agent.rs:232-236` chỉ tạo session mới trống).
3. **Đổi config là quên hết.** `update_bot_config` gọi `forget_sessions` vì
   `--resume` giữ system prompt cũ (`commands.rs:320-333`).
4. **Thêm CLI mới** phải tự xử lý resume/session theo kiểu riêng của CLI đó;
   CLI nào không có resume thì bot không có trí nhớ.
5. Hai bản lưu (DB và session file) có thể lệch nhau mà không ai biết.

## Mục tiêu

1. `kbot.db` là nguồn sự thật cho trí nhớ của bot.
2. Bot vẫn nhớ khi: đổi provider, mất session file, đổi config.
3. Thêm CLI mới = thêm một file adapter, không đụng logic trí nhớ.
4. Không chậm hơn hiện tại; giữ được prompt cache.

### Không làm (lần này)

- Vector search / embedding. Dùng SQLite FTS5 trước, khi nào cần mới tính.
- Đồng bộ trí nhớ lên cloud.
- Chia sẻ trí nhớ giữa các bot khác nhau (để câu hỏi mở, xem cuối file).
- Dọn các session file cũ của CLI.

## Quyết định chính

| Vấn đề | Quyết định |
| --- | --- |
| Nguồn sự thật | `kbot.db`. Session của CLI chỉ là cache. |
| Có build context mỗi lượt không | **Không.** Cách lai (hybrid): bình thường vẫn `--resume`; chỉ build context từ DB khi không resume được hoặc session bị lệch. |
| Lưu session | Bảng mới `provider_sessions (bot_id, provider, session_id, synced_until)` thay cho mỗi provider một cột trên `bots`. Thêm CLI mới không cần migration. |
| Session bị lệch (provider khác đã chat thêm) | Vẫn resume, nhưng kèm **phần chênh lệch** (các message session chưa thấy) vào đầu prompt. |
| Không có session / session mất / đổi config | Tạo session mới, **seed** bằng context từ DB. |
| Lịch sử dài | Rolling summary: gộp phần cũ thành tóm tắt theo **từng cụm** (không trượt từng message) để giữ prompt cache. Chạy nền sau khi trả lời xong. |
| Trí nhớ dài hạn (fact) | Bảng `memories` + FTS5, bot tự ghi qua MCP server do Kbot cung cấp (`remember` / `recall` / `forget`). Mọi CLI có MCP đều dùng được. |
| Đa CLI | Rust trait `Provider` (adapter) thay cho `match` gọi thẳng `claude::run` / `codex::run`. |

## Thiết kế

### 1. Context builder

Hàm mới `memory::context(store, bot_id, since: Option<i64>) -> String`, mở rộng
từ `teams::history()` để bot đơn cũng dùng.

Thứ tự (phần ổn định đặt trước để prompt cache trúng):

1. **Fact dài hạn** của bot (từ bảng `memories`, tối đa ~50 dòng).
2. **Tóm tắt** phần lịch sử cũ (`bot_memory.summary`).
3. **Message gần đây** nguyên văn, sau mốc đã tóm tắt.
4. Message mới của user (đã có sẵn, do `agent::prompt()` tạo).

Message nào được đưa vào:

| `MessageBody` | Đưa vào? | Dạng |
| --- | --- | --- |
| `User` | Có | `User: …` |
| `Agent` | Có | `<tên bot>: …` |
| `Member` (team) | Có | `<tên> (asked directly): …` |
| `System` hoạt động tool ("Reading X…") | Có, gộp gọn | `[đã làm] Reading X; Searching the web for "Y"` |
| `System` khác ("Stopped", "Daily job · 08:00") | Có, nếu ngắn | giữ nguyên |
| Card setup, `Computer`, permission card, `Plan` | Không | |

Giới hạn tính theo **số lượng**, không đặt một con số token cố định:

| Phần | Giới hạn |
| --- | --- |
| Message gần đây | tối đa **50 message** (chưa tóm tắt), mỗi cái cắt 1500 ký tự |
| Summary | ≤ 4000 ký tự |
| Fact | tối đa 50 fact |
| Chặn an toàn | nếu context ước tính > ~40k token thì gộp sớm phần cũ vào summary |

Lý do không chốt 8k token: con số đó chỉ là tổng các giới hạn trên tính theo
tiếng Anh (~4 ký tự/token). Tiếng Việt tốn token hơn (~2–3 ký tự/token). Với 50
message, trường hợp xấu nhất (message nào cũng dài 1500 ký tự tiếng Việt) là
~30k token; thực tế phần lớn message ngắn hơn nhiều, nên thường chỉ vài nghìn
token. Chặn an toàn ~40k token để trường hợp xấu nhất vẫn lọt, cộng thêm summary
và fact. Context seed chỉ gửi ở lượt đầu của một
session mới (sau đó là `--resume`), mà model có context 200k+, nên không cần ép
nhỏ. Giới hạn chủ yếu để model không bị loãng bởi chi tiết cũ và để CLI không
có resume không tốn quá nhiều token mỗi lượt. User không chỉnh giới hạn này.

Context được đặt trong **user prompt** (không phải system prompt), bọc trong thẻ
rõ ràng:

```
<memory>
<facts>…</facts>
<summary>…</summary>
<recent>…</recent>
</memory>

[Monday, December 1, 2026, 09:00 (UTC+07:00)]
<message mới>
```

Lý do: Claude Code giữ system prompt đầu tiên khi `--resume`, nên system prompt
phải giữ nguyên; context là thứ thay đổi theo thời gian.

### 2. Session lai (hybrid resume)

Bảng `provider_sessions`:

| Cột | Ý nghĩa |
| --- | --- |
| `bot_id` | bot (hoặc team) |
| `provider` | `claude`, `codex`, … (text, không phải enum, để thêm CLI dễ) |
| `session_id` | id của CLI |
| `synced_until` | `created_at` của message cuối cùng mà session này đã "thấy" |

Logic trong `agent::run_turn` (thay cho `agent.rs:203-207`):

```
last = created_at của message cuối trong DB (trước message mới)
s    = provider_sessions[bot, provider]

nếu s có và s.synced_until == last:
    Resume(s.session_id), prompt = message mới                // đường thường, như hiện tại
nếu s có và s.synced_until <  last:
    Resume(s.session_id), prompt = delta(s.synced_until) + message mới
nếu không có s (hoặc session mất / đã reset vì đổi config):
    New(uuid), prompt = context(bot) + message mới            // seed

sau khi chạy thành công: s.synced_until = created_at message cuối
```

- **Session mất** (`reply.session_missing`, `agent.rs:233`): xóa dòng
  `provider_sessions` rồi chạy lại theo nhánh seed, thay vì session trống như
  bây giờ.
- **Đổi config** (`forget_sessions`): vẫn xóa session (system prompt phải mới),
  nhưng lượt sau sẽ được seed, nên bot không quên.
- **Clear chat** (`clear_messages`): xóa message, session, summary. **Giữ fact
  dài hạn**; muốn xóa fact thì dùng tab Memory.
- **User sửa summary hoặc xóa fact** trong tab Memory: xóa session của mọi
  provider (`forget_sessions`), để lượt sau seed lại với nội dung mới. Nếu
  không, session đang resume vẫn còn nhớ thứ user vừa xóa.
- **Delta quá dài** (vd. đã chat rất nhiều bằng provider khác): nếu delta vượt
  giới hạn context thì bỏ session, seed lại từ đầu.
- **Lượt chạy thất bại / bị Stop:** vẫn cập nhật `synced_until` đến message cuối
  mà CLI đã nhận (message của user), vì session file đã ghi nó.

### 3. Rolling summary

Bảng `bot_memory (bot_id PK, summary TEXT, summarized_until INTEGER, updated_at INTEGER)`.

- Sau mỗi lượt trả lời xong, nếu số message sau `summarized_until` > **70**:
  chạy nền một call ephemeral (`Session::Ephemeral`) gộp
  `summary cũ + 20 message cũ nhất` thành summary mới, rồi đẩy
  `summarized_until` lên. Luôn để lại **50 message** gần nhất nguyên văn.
- Gộp theo cụm 20 message, nên phần đầu prompt chỉ đổi một lần mỗi ~20 message;
  các lượt ở giữa vẫn trúng prompt cache.
- Không chạy khi user đang chờ, không chặn lượt chạy tiếp theo. Nếu call tóm tắt
  lỗi thì bỏ qua, lần sau thử lại.
- Dùng đúng provider, model và effort mà bot đang cấu hình
  (`settings.provider_for` / `model_for` / `effort_for`), không thêm model
  riêng.

### 4. Trí nhớ dài hạn qua MCP

Bảng `memories (id, bot_id, text, created_at, updated_at)` + bảng ảo FTS5
`memories_fts(text)`.

Kbot cung cấp một **MCP server stdio** chạy bằng chính binary của Kbot:
`Kbot --mcp-memory --bot <bot_id> --db <path>`. Server mở `kbot.db` trực tiếp (DB
đang chạy WAL nên đọc/ghi đồng thời được).

Tool:

| Tool | Việc |
| --- | --- |
| `remember(text)` | Lưu một fact ngắn (sở thích, quyết định, thông tin lâu dài). |
| `recall(query)` | Tìm fact bằng FTS5, trả tối đa 10 kết quả. |
| `forget(id)` | Xóa một fact. |

- `bot_id` gắn cứng lúc spawn, **không** phải tham số của tool, nên bot không
  đọc được trí nhớ của bot khác.
- Claude: truyền qua `--mcp-config` (vẫn dùng được với `--strict-mcp-config`
  ở chế độ không extended). Codex: `-c mcp_servers.kbot_memory…`. Cần kiểm
  chứng ở Phase 0.
- System prompt thêm một đoạn ngắn hướng dẫn khi nào nên `remember`.
- Fact cũng được nhét sẵn vào context (mục 1), nên bot không cần gọi `recall`
  cho những thứ cơ bản.
- UI: tab "Memory" trong dialog Edit bot:
  - Danh sách fact: xem, sửa, xóa từng fact.
  - Summary: xem và sửa (textarea), lưu vào `bot_memory.summary`.
  - Sửa/xóa xong thì reset session như mục 2.
- Mỗi bot có trí nhớ riêng (fact, summary, session). Chưa có trí nhớ chung
  giữa các bot hay của team.

### 5. Provider adapter (trait)

Thay `match provider { Claude => claude::run, Codex => codex::run }` trong
`agent.rs` bằng một trait:

```rust
trait ProviderAdapter {
    fn id(&self) -> &'static str;                    // "claude", "codex", …
    fn supports_resume(&self) -> bool;
    fn supports_mcp(&self) -> bool;
    fn build_args(&self, spec: &RunSpec, mcp: Option<&McpServer>) -> Vec<String>;
    fn parse_line(&self, line: &str) -> Vec<Event>;  // về chung một enum Event
    fn session_missing(&self, stderr: &str) -> bool;
}
```

- CLI không hỗ trợ resume: lượt nào cũng seed bằng context từ DB. Lúc này thứ
  tự ổn định ở mục 1 là thứ giữ prompt cache.
- CLI không hỗ trợ MCP: vẫn có fact trong context (chỉ đọc), không tự ghi được.
- `Provider` enum trong `models.rs` vẫn giữ cho config của user, map sang
  adapter.

## Hiệu năng

- Query SQLite lấy 20–50 message: ~1 ms, có index `(bot_id, created_at)`.
- Spawn CLI ~1 s, model trả lời vài giây: phần build context không đáng kể.
- Đường thường vẫn là `--resume`, y như hiện tại. Seed chỉ xảy ra khi đổi
  provider, mất session, đổi config: vài lần trong đời một bot.
- Ngay cả khi `--resume`, CLI vẫn gửi lại toàn bộ transcript lên API mỗi lượt.
  Context seed (summary + gần đây) thường **nhỏ hơn** transcript đầy đủ có kết
  quả tool.
- Prompt cache: phần ổn định đặt trước, gộp summary theo cụm, tóm tắt chạy nền.

## Migration DB: `0007_memory.sql`

```sql
CREATE TABLE provider_sessions (
    bot_id        TEXT NOT NULL,
    provider      TEXT NOT NULL,
    session_id    TEXT NOT NULL,
    synced_until  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bot_id, provider)
);
-- Chuyển session cũ sang. synced_until = message cuối, vì session cũ đã thấy hết.
INSERT INTO provider_sessions (bot_id, provider, session_id, synced_until)
SELECT id, 'claude', claude_session_id,
       COALESCE((SELECT MAX(created_at) FROM messages WHERE bot_id = bots.id), 0)
FROM bots WHERE claude_session_id IS NOT NULL;
INSERT INTO provider_sessions (bot_id, provider, session_id, synced_until)
SELECT id, 'codex', codex_session_id,
       COALESCE((SELECT MAX(created_at) FROM messages WHERE bot_id = bots.id), 0)
FROM bots WHERE codex_session_id IS NOT NULL;

CREATE TABLE bot_memory (
    bot_id            TEXT PRIMARY KEY NOT NULL,
    summary           TEXT NOT NULL DEFAULT '',
    summarized_until  INTEGER NOT NULL DEFAULT 0,
    updated_at        INTEGER NOT NULL
);

CREATE TABLE memories (
    id          TEXT PRIMARY KEY NOT NULL,
    bot_id      TEXT NOT NULL,
    text        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX memories_bot ON memories (bot_id);
CREATE VIRTUAL TABLE memories_fts USING fts5 (text, content = 'memories', content_rowid = 'rowid');
-- + trigger đồng bộ memories_fts, và trigger xóa provider_sessions / bot_memory /
--   memories khi xóa bot hoặc team (giống bots_delete_messages).
```

Cột `claude_session_id` / `codex_session_id` trên `bots` để lại một bản rồi mới
xóa, cho an toàn khi rollback.

## Các phase

### Phase 0: Spike (nửa ngày)

1. Claude: prompt seed dài (~8k token) có vấn đề gì không; `--mcp-config` có
   chạy cùng `--strict-mcp-config` và `--setting-sources ""` không.
2. Codex: cấu hình MCP server qua `-c mcp_servers…` trong `codex exec`; có bị
   các flag `--disable …` trong `codex.rs:330-334` chặn không.
3. `rusqlite` bundled có bật FTS5 không (nếu không thì bật feature hoặc dùng
   `LIKE` tạm).
4. Đo: thời gian lượt đầu khi seed so với resume.

### Phase 1: DB là nguồn sự thật (quan trọng nhất)

- Migration `0007` (`provider_sessions`, `bot_memory`, `memories`).
- `src/memory.rs`: `context()`, `delta()`, gộp dòng hoạt động tool.
- `agent::run_turn`: logic hybrid ở mục 2; sửa nhánh `session_missing`.
- `store.rs`: thay `session_id` / `set_session_id` / `forget_sessions` bằng API
  trên `provider_sessions`; `clear_messages` xóa thêm summary.
- `teams::history()` chuyển sang dùng chung `memory::context()`.
- Test: thứ tự và cắt context; bỏ card setup; chọn đúng nhánh resume/delta/seed;
  migration chuyển session cũ đúng.

Xong Phase 1 là đã giải quyết vấn đề 1, 2, 3 và 5.

### Phase 2: Rolling summary

- `bot_memory` + job tóm tắt nền sau mỗi lượt.
- Context dùng summary + message sau `summarized_until`.
- Test: gộp theo cụm, không chạy song song hai lần cho cùng một bot, lỗi thì bỏ
  qua.

### Phase 3: Provider adapter

- Trait `ProviderAdapter`, chuyển `claude.rs`, `codex.rs` thành adapter.
- `agent.rs`, `teams.rs` gọi qua trait.
- Test hiện có của `claude.rs` / `codex.rs` (args, parse line) giữ nguyên, chỉ
  đổi chỗ gọi.

Xong Phase 3 là giải quyết vấn đề 4.

### Phase 4: Trí nhớ dài hạn qua MCP + UI

- Chế độ `--mcp-memory` trong binary Kbot (stdio JSON-RPC, 3 tool).
- Adapter thêm MCP server vào args.
- Đoạn hướng dẫn `remember` trong system prompt.
- Tab Memory trong dialog Edit: sửa/xóa fact, xem/sửa summary; lưu xong thì
  reset session.
- e2e: bot nhớ một fact, đổi provider, hỏi lại vẫn trả lời đúng.

## Kiểm thử end-to-end

1. Chat với bot bằng Claude, nói "tên con chó của tôi là Mực". Đổi provider sang
   Codex, hỏi "con chó của tôi tên gì?" → phải trả lời Mực.
2. Xóa session file của bot trong `~/.claude/projects/…`, hỏi lại → vẫn nhớ.
3. Sửa instruction của bot trong dialog Edit, hỏi lại → vẫn nhớ, và dùng
   instruction mới.
4. Clear chat → bot không còn nhớ lịch sử, nhưng vẫn nhớ fact đã `remember`.
5. Chat > 70 message → có summary, lượt sau vẫn nhớ chuyện đầu cuộc hội thoại.
6. Xóa fact "Mực" trong tab Memory, hỏi lại → bot không còn biết tên con chó.
7. Sửa summary trong tab Memory, hỏi lại → bot trả lời theo summary mới.

## Đã chốt (2026-12-01)

| Câu hỏi | Quyết định |
| --- | --- |
| Clear chat có xóa fact dài hạn không? | **Không.** Xóa fact trong tab Memory. |
| Trí nhớ của bot trong team | **Mỗi bot giữ trí nhớ riêng.** Team chat vẫn dùng context của team như hiện tại. |
| Model dùng để tóm tắt | **Model mà bot đang cấu hình**, không thêm model riêng. |
| Giới hạn context | Theo số lượng (**50 message** gần nhất, summary ≤ 4000 ký tự, 50 fact), chặn an toàn ~40k token. User không chỉnh. Xem mục 1. |
| User xem / sửa summary | **Có**, trong tab Memory. Sửa xong thì reset session. |
| README | **Sửa**: nói rõ dữ liệu lưu trên máy, nhưng nội dung chat được gửi tới Anthropic / OpenAI mỗi lượt để model xử lý. |
