# Template Comment Jira BE → FE

Khung soạn comment khi BE hoàn thành API của một feature. Mỗi API chỉ cần:
**curl mẫu + bảng input + bảng output** — gọn, FE đọc là gọi được. Điền nội dung
thật từ code BE. Ngôn ngữ tiếng Việt cho mô tả, tên field/endpoint/curl giữ
nguyên tiếng Anh như code.

---

## [Tên feature] — API đã sẵn sàng cho FE

**@FE** — Dưới đây là các API mình vừa hoàn thành cho feature **[tên feature]**. Mình cung cấp **[N]** endpoint. Anh/chị xem nhé. Có gì chưa rõ cứ comment hỏi mình.

---

### 1. Danh sách API

#### `[METHOD] [path]`

**Mô tả:** [1 dòng chức năng, dữ liệu trả về dùng để làm gì]
**Auth:** [cần token không / permission]

**curl:**

```bash
curl -X [METHOD] "[BASE_URL][path]" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "field": "value" }'      # chỉ khi POST/PUT có body
```

**Input:**

| Param | Vị trí | Bắt buộc | Kiểu | Mô tả |
|-------|--------|:--------:|------|-------|
| `[name]` | body / query / path | Có/Không | [type] | [mô tả ngắn] |

**Output:**

| Field | Kiểu | Mô tả |
|-------|------|-------|
| `[field]` | [type] | [mô tả ngắn] |

> Lặp lại khối trên cho từng endpoint. Với GraphQL, thay curl bằng:
> `query`/`mutation` + biến (variables) + field trả về.
> Chỉ thêm JSON mẫu khi output có cấu trúc lồng nhau cần FE thấy hình dạng;
> còn lại bảng field + mô tả là đủ.

---

### 2. Xử lý lỗi (error handling)

[nếu có case đặc biệt — VD: lỗi business trả về 500 kèm error code trong
message; nếu chỉ là lỗi chuẩn 400/401/403/404/500 thì ghi 1 dòng, không cần bảng]

| Trường hợp | Status | Error code / message | Nguyên nhân |
|------------|:------:|----------------------|-------------|
| `[case]` | `[code]` | `[code hoặc message]` | [nguyên nhân ngắn] |

> BE chỉ mô tả lỗi và nguyên nhân. Cách FE xử lý từng case là quyết định của FE.

---

### 3. Note thêm

- **Base URL:** [VD: `http://<host>:8080/api/v1`]
- [chỉ thêm khi cần: cơ chế bất đồng bộ, bỏ trống field = behavior đặc biệt,
  breaking change, quy ước refresh dữ liệu...]
