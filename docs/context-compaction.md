# Nén context theo ngưỡng tuyệt đối (`intec-compact`)

Extension [`extensions/intec-compact/index.ts`](../extensions/intec-compact/index.ts) nén phiên `pi` ngay khi context vượt **một mức trần tuyệt đối** (mặc định 300.000 token), thay vì đợi tới sát context window của model.

## 1. Vì sao cần

`pi` chỉ tự nén khi `contextTokens > contextWindow - reserveTokens`, với `reserveTokens` mặc định 16.384. Trên model cửa sổ 1M token, ngưỡng đó rơi vào khoảng **983k token**: một phiên worker/PM dài vẫn phình gần cả triệu token trước lần nén đầu tiên, kéo theo chi phí và độ trễ của mọi request trong suốt thời gian đó.

`intec-compact` thêm một lần nén **sớm hơn** ở mức trần tuyệt đối. Nó không tắt, không đổi và không thay thế cơ chế nén của `pi`: ngưỡng của `pi` vẫn giữ nguyên và vẫn là lưới an toàn cuối cùng.

## 2. Ngưỡng tính thế nào

```text
threshold = min(CAP, contextWindow - FLOOR)
CAP   = 300000
FLOOR = 32000
```

`FLOOR` giữ chỗ cho một lượt trả lời kế tiếp (và cho chính request tóm tắt), nên model có cửa sổ nhỏ hơn `CAP + FLOOR` sẽ nén ở `contextWindow - FLOOR` chứ không phải 300k:

| Context window | Ngưỡng nén |
|---|---|
| 1.000.000 (model 1M) | 300.000 |
| 400.000 | 300.000 |
| 272.000 (GPT-5.1/5.2) | 240.000 |
| 200.000 | 168.000 |
| 150.000 | 118.000 |
| ≤ 32.000 | không nén sớm (trả về `pi` xử lý) |

Cửa sổ ≤ `FLOOR` không còn chỗ cho lượt trả lời, nên ngưỡng trả về `0` và extension im lặng: một ngưỡng dương ở đó sẽ bị vượt ở **mọi** lượt và biến mỗi turn thành một lần tóm tắt.

## 3. Khi nào extension nén

Chỉ ở ranh giới run đã settle (`agent_settled`), khi `pi` đã đặt `_isAgentRunActive = false` và `ctx.isIdle()` đúng. Lý do: `ctx.compact()` trong API extension gọi `abort()` trước khi nén. Trong một run đang chạy, `abort()` đặt cờ huỷ run và vòng lặp `_startRun` dừng ngay — nén giữa các turn sẽ **kết thúc run đó**, worker dừng giữa việc.

**Giới hạn cần biết:** một run tự động không bao giờ settle (ví dụ worker chạy liên tục hàng chục turn) thì extension **không** nén sớm được. Trong trường hợp đó `pi` tự nén ở `contextWindow - reserveTokens`; muốn nén sớm cho loại phiên này, hạ `reserveTokens` theo hướng dẫn ở §5.

Ngay trước và sau mỗi lần nén, extension in đúng một dòng (TUI notification, hoặc `stderr` khi chạy worker không có UI):

```text
intec-compact: context 305k ≥ cap 300k → compacting…
intec-compact: compacting done: 305k → 58k
```

Không có thông báo lặp cho cùng một ngưỡng đã vượt, và không có dòng nào khi extension quyết định không nén.

## 4. Cooldown giữa hai lần nén

Sau một lần nén, extension ghi một entry `custom` vào session với `customType: "intec-compact-state"`:

```json
{ "type": "custom", "customType": "intec-compact-state", "data": { "baselineTokens": 58000, "outcome": "compacted", "at": "..." } }
```

`baselineTokens` là **kích thước sau khi nén** (`CompactionResult.estimatedTokensAfter`). Nếu `pi` không trả về con số đó, extension ghi kích thước **trước khi nén** — bảo thủ hơn, nhưng không bao giờ để hai lần nén chạy sát nhau. Lần nén kế tiếp chỉ được phép khi context đã **tăng thêm ít nhất `FLOOR` (32k) token** so với baseline. Marker nằm trong session nên sống qua reload; module không giữ state quyết định trong biến toàn cục.

Nén thất bại cũng ghi marker (`outcome: "failed"`) với kích thước tại thời điểm lỗi, nên extension không thử lại ngay ở lần settle sau. Nếu chính `pi` đang nén (manual/threshold/overflow) hoặc vừa nén lỗi, extension bỏ qua lượt đó và để `pi` tự phục hồi.

## 5. Quan hệ với cấu hình `compaction` của `pi`

| Khoá `pi` | Ảnh hưởng | Ghi chú |
|---|---|---|
| `compaction.reserveTokens` | Ngưỡng nén của chính `pi` (`window - reserveTokens`), chạy được **giữa run** | Extension **không** đọc và không sửa khoá này; nó chỉ thêm một lần nén sớm hơn ở ranh giới run |
| `compaction.modelOverrides.<provider>/<modelId>.reserveTokens` | Ngưỡng nén của `pi` riêng cho từng model | **Bắt buộc** với worker chạy dài không settle trên model cửa sổ lớn (xem dưới); không thay đổi trần 300k của extension |
| `compaction.keepRecentTokens` | Số token gần nhất được giữ lại, không bị tóm tắt | API `ctx.compact({ customInstructions, onComplete, onError })` **không** có tham số này, nên extension không tự đặt được: operator đặt `compaction.keepRecentTokens: 40000` trong `~/.pi/agent/settings.json` (hoặc `.pi/settings.json` của project) nếu muốn giữ nhiều ngữ cảnh gần hơn mặc định 20k |

Ví dụ settings của operator (file do `pi` quản lý — `intec` không bao giờ ghi file này):

```json
{
  "compaction": {
    "keepRecentTokens": 40000,
    "modelOverrides": {
      "9router/deepseek": { "reserveTokens": 700000 }
    }
  }
}
```

Hai ngưỡng độc lập, cái nào tới trước thì nén trước: extension nén ở 300k khi phiên settle, `pi` nén ở `1000000 - 700000 = 300k` giữa run. `keepRecentTokens: 40000` là phần operator phải tự đặt vì API extension không có tham số này.

**Vì sao `reserveTokens` là bắt buộc cho worker chạy dài:** extension chỉ nén ở ranh giới run (§3), nên một worker chạy liên tục trên model cửa sổ lớn vẫn phình tới ngưỡng của `pi`. Hạ `reserveTokens` cho đúng model đó để chính `pi` nén **ngay trong run** (không abort run) ở mức tương đương trần 300k. Với model cửa sổ nhỏ hơn `CAP + FLOOR` (272k, 200k), `pi` đã nén ở `window - 16384`, sát ngưỡng của extension, nên không cần chỉnh.

## 6. Đổi `CAP` / `FLOOR`

Hai hằng số nằm ở đầu [file extension](../extensions/intec-compact/index.ts):

```ts
export const CAP_TOKENS = 300_000;
export const FLOOR_TOKENS = 32_000;
```

Sửa hai giá trị đó trong checkout của `intec-kit`, commit, rồi đồng bộ lại máy bằng `intec update` (hoặc `intec install` nếu đang chạy từ checkout). Giữ `CAP + FLOOR` nhỏ hơn context window của những model bạn thật sự dùng; nếu không, ngưỡng rơi về `window - FLOOR` và bạn mất phần "trần tuyệt đối".

Hàm thuần `compactThreshold(window, cap?, floor?)` và `decideCompaction(...)` được export để test và để tính lại ngưỡng mà không cần chạy `pi`.

## 7. Tắt extension

```bash
INTEC_COMPACT=off pi
```

Giá trị được đọc **lúc dùng**, không cache lúc import, nên đổi env giữa các phiên có hiệu lực ngay. Mặc định (không set, hoặc set giá trị khác `off`) là bật. Không phân biệt hoa thường và bỏ khoảng trắng hai đầu.

## 8. Kiểm chứng

- `tests/intec-compact.test.ts` — ngưỡng cho từng cửa sổ, cooldown, opt-out, và đường dây extension qua một `pi` giả (nén ở settle, không nén khi đang bận/đang nén, không thử lại ngay sau lỗi, tự mở khoá khi một lần nén lạ không báo kết quả).
- `tests/manifest.test.ts` — khẳng định `kit.manifest.json` khai báo resource `extensions/intec-compact` với `targets: ["pi"]`, tức `intec install` sẽ copy extension này vào `~/.pi/agent/extensions/intec-compact/index.ts`.
