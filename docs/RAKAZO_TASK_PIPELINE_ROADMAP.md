# RAKAZO TASK PIPELINE ROADMAP & SPEC
## Tích hợp Staged Task Orchestration & Cryptographic Approval Gate vào Rakazo

- **Trạng thái:** Kế hoạch kiến trúc & Lộ trình thực hiện chính thức.
- **Ngày lập:** 2026-10-11 (Asia/Saigon).
- **Mục tiêu:** Chuyển dịch toàn bộ logic giá trị cao từ nguyên mẫu `taskdeck` (state machine, Jev routing, review parser, cryptographic digest approval) vào monorepo production của **Rakazo** (`../rakazo`), loại bỏ hoàn toàn việc dựng lại hạ tầng cơ bản từ đầu.

---

## 1. Bối cảnh & Quyết định Kiến trúc

### 1.1. Vấn đề của phương án độc lập (Taskdeck standalone)
- Nguyên mẫu `taskdeck/` trong `intec-kit` đã chứng minh được tính đúng đắn của logic pipeline và kiểm duyệt mật mã (62 unit tests đạt 100%).
- Tuy nhiên, việc duy trì `taskdeck` như một hệ thống độc lập buộc phải gánh vác toàn bộ hạ tầng thừa:
  - Tự duy trì web server riêng (Fastify 5) và web client thô (HTML polling).
  - Tự quản lý cơ chế xác thực và session (jose JWT, bcrypt).
  - Tự spawn sub-process `pi` trực tiếp trên host máy chủ và tự quản lý Git worktree ngoài shell (tiềm ẩn rủi ro ô nhiễm host và rò rỉ credential).
  - Tự quản lý cơ sở dữ liệu và migration SQL thuần.

### 1.2. Quyết định: Cấy ghép vào Rakazo
Tận dụng nền tảng production có sẵn của Rakazo và chỉ cấy ghép phần domain thiếu hụt:
1. **Hạ tầng kế thừa 100% từ Rakazo**:
   - Xác thực & Phân quyền: Better-Auth, `User`, `Session`, `Space`, `SpaceMember`.
   - API Framework: Hono + `@orpc/server` (hợp đồng type-safe đầu-cuối).
   - Cơ sở dữ liệu: Prisma ORM (`packages/db/prisma/schema.prisma`).
   - Môi trường cô lập: `DockerSandboxProvider` (chạy agent trong container Docker, leases, screen proxy noVNC).
   - LLM & Agent Runtime: `PiAgentRuntime` (tích hợp `@earendil-works/pi-agent-core`, tool dispatch, streaming SSE).
   - Thiết kế giao diện: `@rakazo/ui-tokens` (semantic tokens), Base UI, shadcn components, React + Tailwind CSS.
2. **Hạ tầng Taskdeck bị loại bỏ**:
   - Bỏ `taskdeck/src/server.ts`, `taskdeck/src/auth.ts`, `taskdeck/src/runner.ts`, `taskdeck/src/db.ts`, `taskdeck/migrations/`.
3. **Logic thuật toán cấy ghép nguyên vẹn (Porting)**:
   - `state.ts`: 11 trạng thái và ma trận chuyển dịch hợp lệ.
   - `jev.ts`: Thuật toán định tuyến đa tiêu chí, bảo đảm guardrail nâng sàn, 8 mẫu secret redaction.
   - `review.ts`: Lọc ANSI escape, trích xuất và xác thực mảng JSON review findings.
   - `approval.ts`: JSON serializer chuẩn hóa (`stableJson`), tính toán và kiểm định SHA256 digest đa thành phần.

---

## 2. Kiến trúc Hệ thống

```mermaid
graph TD
    subgraph UI Surface (apps/web)
        UI[Task Stepper & Review Dashboard]
    end

    subgraph API & Business Logic (apps/api & packages/adapters)
        ROUTER[oRPC Router: task.*]
        STATE[State Machine: 11 States]
        JEV[Jev Router & Secret Redactor]
        REV[Review Parser: Findings & Blockers]
        GATE[Crypto Approval Gate: SHA256 Digest]
    end

    subgraph Data Layer (packages/db)
        PRISMA[(PostgreSQL via Prisma)]
    end

    subgraph Execution & Runtime (packages/adapters)
        RUNTIME[PiAgentRuntime]
        SANDBOX[DockerSandboxProvider]
    end

    UI -->|oRPC Call| ROUTER
    ROUTER --> STATE
    STATE --> JEV
    STATE --> REV
    STATE --> GATE
    GATE --> PRISMA
    ROUTER --> PRISMA
    ROUTER --> RUNTIME
    RUNTIME --> SANDBOX
```

---

## 3. Thiết kế Thực thể Dữ liệu (Prisma Schema Extension)

Mở rộng `packages/db/prisma/schema.prisma` trong Rakazo để liên kết chặt chẽ với `Space`, `Thread` và `Run`:

### 3.1. Mở rộng `model Task`
Cập nhật model `Task` hiện có để lưu trữ trạng thái pipeline và revision hiện tại:
```prisma
model Task {
  id              String         @id @default(cuid())
  spaceId         String
  space           Space          @relation(fields: [spaceId], references: [id], onDelete: Cascade)
  botId           String
  bot             Bot            @relation(fields: [botId], references: [id], onDelete: Cascade)
  threadId        String
  thread          Thread         @relation(fields: [threadId], references: [id], onDelete: Cascade)
  userId          String
  title           String
  description     String         @default("")
  targetFiles     Json           @default("[]") // Danh sách file dự kiến tác động
  status          String         @default("created") // 11 states: created -> succeeded/failed
  route           String?        // research-spike | bug-fix | direct-cook | advise-then-cook | plan-first
  currentRevision Int            @default(1)
  createdAt       DateTime       @default(now())
  updatedAt       DateTime       @updatedAt

  runs            Run[]
  revisions       TaskRevision[]
  advices         TaskAdvice[]
  findings        TaskFinding[]
  approvals       TaskApproval[]
  decisions       TaskDecision[]

  @@index([spaceId, botId])
  @@index([status, updatedAt])
  @@map("tasks")
}
```

### 3.2. Bổ sung các bảng quan hệ phụ thuộc Pipeline

1. **`TaskRevision` (Lịch sử sửa đổi bất biến)**:
```prisma
model TaskRevision {
  id            String   @id @default(cuid())
  taskId        String
  task          Task     @relation(fields: [taskId], references: [id], onDelete: Cascade)
  revision      Int
  title         String
  description   String   @default("")
  targetFiles   Json     @default("[]")
  contentDigest String
  createdAt     DateTime @default(now())

  @@unique([taskId, revision])
  @@map("task_revisions")
}
```

2. **`TaskAdvice` (Artifact tư vấn contract/gap)**:
```prisma
model TaskAdvice {
  id             String   @id @default(cuid())
  taskId         String
  task           Task     @relation(fields: [taskId], references: [id], onDelete: Cascade)
  taskRevisionId String
  body           String
  sha256         String
  engine         String
  createdAt      DateTime @default(now())

  @@map("task_advices")
}
```

3. **`TaskFinding` (Phát hiện từ bước review)**:
```prisma
model TaskFinding {
  id             String   @id @default(cuid())
  taskId         String
  task           Task     @relation(fields: [taskId], references: [id], onDelete: Cascade)
  taskRevisionId String
  kind           String   // gap | dependency | risk
  severity       String   // info | warn | blocker
  detail         String
  resolved       Boolean  @default(false)
  createdAt      DateTime @default(now())

  @@map("task_findings")
}
```

4. **`TaskApproval` (Lịch sử phê duyệt mật mã)**:
```prisma
model TaskApproval {
  id                String    @id @default(cuid())
  taskId            String
  task              Task      @relation(fields: [taskId], references: [id], onDelete: Cascade)
  taskRevisionId    String
  route             String
  digest            String    // SHA256(revision + task + route + advice + findings)
  approvedByUserId  String
  createdAt         DateTime  @default(now())
  revokedAt         DateTime?

  @@index([taskId, taskRevisionId])
  @@map("task_approvals")
}
```

5. **`TaskDecision` (Audit log định tuyến Jev)**:
```prisma
model TaskDecision {
  id                 String   @id @default(cuid())
  taskId             String
  task               Task     @relation(fields: [taskId], references: [id], onDelete: Cascade)
  taskRevisionId     String
  questionSetVersion Int
  answerJson         Json
  confidence         Float?
  decidedBy          String   // jev | human | fallback
  guardrailFired     String?
  createdAt          DateTime @default(now())

  @@map("task_decisions")
}
```

---

## 4. Đặc tả Hợp đồng oRPC (`packages/contracts/src/rpc.ts`)

| Thủ tục RPC | Input chính | Output chính | Vai trò & Ràng buộc bảo mật |
|---|---|---|---|
| `task.create` | `spaceId`, `botId`, `threadId`, `title`, `description`, `targetFiles` | `taskId`, `revision` | Tạo task mới ở trạng thái `created` |
| `task.route` | `taskId`, `manualRoute?` | `route`, `decidedBy`, `guardrailFired` | Chạy Jev router (lọc secret) hoặc nhận chỉ định thủ công |
| `task.prepare` | `taskId` | `adviceId`, `sha256` | Kích hoạt skill tư vấn, sinh contract/gap artifact |
| `task.review` | `taskId` | `findingsCount`, `blockerCount`, `status` | Quét JSON findings; nếu `blockers > 0` $\rightarrow$ `blocked`, ngược lại $\rightarrow$ `awaiting_approval` |
| `task.approve` | `taskId` | `digest`, `approvedBy` | **Bắt buộc quyền Space Admin/Owner**. Kiểm tra `blockerCount === 0`, tính và lưu digest |
| `task.dispatch` | `taskId` | `runId`, `status` | Kiểm định lại digest. Từ chối nếu digest cũ hoặc còn blocker; cấp phát `Run` qua lease |
| `task.getDetail` | `taskId` | Full task detail, revisions, findings, advice, approvals, evaluation | Lấy thông tin hiển thị trên UI |

---

## 5. Cấy ghép Logic Lõi (`packages/adapters/src/pipeline/`)

### 5.1. Máy trạng thái (`state.ts`)
- 11 trạng thái: `created`, `routing`, `preparing`, `reviewing`, `awaiting_approval`, `approved`, `running`, `succeeded`, `failed`, `blocked`, `cancelled`.
- Mọi thao tác đổi trạng thái phải đi qua `assertTransition(from, to)`.
- Khi task đạt `succeeded`, tự động giải phóng các dependencies phụ thuộc.

### 5.2. Jev Router & Secret Redaction (`jev.ts`)
- 5 tuyến đường: `research-spike`, `bug-fix`, `direct-cook`, `advise-then-cook`, `plan-first`.
- Bộ lọc Secret tự động quét và thay thế 8 mẫu nhạy cảm trước khi gửi tới API bên ngoài:
  1. OpenAI key (`sk-...`)
  2. GitHub token (`ghp_...`, `gho_...`)
  3. GitHub PAT (`github_pat_...`)
  4. AWS Access Key ID (`AKIA...`)
  5. Bearer tokens
  6. PEM private keys (`-----BEGIN PRIVATE KEY-----`)
  7. PostgreSQL DSN chứa credentials
  8. Chuỗi gán mật khẩu/token thông dụng (`api_key = ...`)
- Guardrail: Nâng sàn (`floor escalation`) lên `plan-first` nếu tác động schema/contract hoặc rủi ro cao (`risk === high`); trả về cho người quyết định nếu xung đột hoặc độ tin cậy thấp.

### 5.3. Trích xuất Review Findings (`review.ts`)
- Bóc tách mã ANSI escape (`\u001b[...]`) tránh làm vỡ vị trí mảng JSON.
- Quét tìm mảng JSON hợp lệ chứa các object `{ kind, severity, detail }`.
- Phân loại `kind` (`gap`, `dependency`, `risk`) và `severity` (`info`, `warn`, `blocker`).

### 5.4. Cổng phê duyệt Mật mã (`approval.ts`)
- Bất biến hóa đối tượng JSON bằng thuật toán sort key đệ quy (`stableJson`).
- Tính toán digest:
  $$\text{Digest} = \text{SHA256}(\text{stableJson}(\{\text{revision}, \text{task}, \text{route}, \text{advice}, \text{findings}\}))$$
- Đánh giá tại thời điểm dispatch (`evaluateApproval`):
  - Phải có ít nhất 1 bản ghi `TaskApproval` chưa bị revoke.
  - Phải còn 0 `blocker` chưa giải quyết.
  - Phải khớp chính xác `digest` hiện tại với `digest` đã ký duyệt. Bất kỳ thay đổi nào về prompt, file tác động, advice artifact hoặc finding mới đều làm digest thay đổi $\rightarrow$ tự động từ chối chạy.

---

## 6. Lộ trình Triển khai Chi tiết (Phased Execution)

### Phase 1: Mở rộng Schema Prisma & Khai báo Hợp đồng RPC
- **Nhiệm vụ**:
  1. Cập nhật `packages/db/prisma/schema.prisma` với 5 model mới và mở rộng `Task`.
  2. Chạy migration tạo bảng trong PostgreSQL của Rakazo: `pnpm --filter @rakazo/db prisma migrate dev`.
  3. Bổ sung domain types và rpc definitions vào `packages/contracts/src/domain.ts` và `rpc.ts`.
- **Tiêu chí nghiệm thu**: `pnpm --filter @rakazo/contracts build` và `@rakazo/db` sinh Prisma Client thành công.

### Phase 2: Cấy ghép & Chuyển giao Thuật toán Lõi
- **Nhiệm vụ**:
  1. Tạo thư mục `packages/adapters/src/pipeline/` trong repo Rakazo.
  2. Chuyển giao các module: `state.ts`, `jev.ts`, `review.ts`, `approval.ts`.
  3. Tái lập bộ test suite tương ứng (62 tests từ `taskdeck/test/`) sang Vitest của Rakazo.
- **Tiêu chí nghiệm thu**: Chạy `pnpm --filter @rakazo/adapters test` đạt 100% pass, không lỗi kiểu dữ liệu.

### Phase 3: Triển khai Service Router (`apps/api`)
- **Nhiệm vụ**:
  1. Cài đặt các handler cho router `task` trong `apps/api/src/router.ts`.
  2. Bắt buộc kiểm tra quyền Approver: User phải là thành viên có vai trò `admin` hoặc `owner` trong `Space`.
  3. Gắn cơ chế khóa bi quan hoặc kiểm tra lease của `Run` để đảm bảo duy nhất 1 run active cho mỗi task.
- **Tiêu chí nghiệm thu**: Toàn bộ unit/integration tests cho RPC router (`apps/api/src/task-router.test.ts`) hoạt động chính xác.

### Phase 4: Nối Engine với Docker Sandbox & Pi Runtime
- **Nhiệm vụ**:
  1. Kết nối bước `advise` và `review` vào `PiAgentRuntime` của Rakazo.
  2. Kết nối bước `cook` vào `DockerSandboxProvider`:
     - Khởi chạy container sandbox.
     - Đồng bộ workspace từ Git ref chỉ định.
     - Thực thi mã và trích xuất diff/log artifact an toàn.
     - Cập nhật kết quả vào bảng `runs` và chuyển trạng thái `tasks`.
- **Tiêu chí nghiệm thu**: Kích hoạt thành công một task mẫu, quan sát thấy container Docker khởi chạy và sinh ra kết quả diff.

### Phase 5: Tích hợp Giao diện Người dùng (`apps/web`)
- **Nhiệm vụ**:
  1. Xây dựng các component React tuân theo Base UI và `@rakazo/ui-tokens`:
     - `TaskPipelineStepper`: Trực quan hóa 6 bước trạng thái.
     - `TaskFindingsList`: Danh sách phân loại blocker/warning, nút giải quyết finding.
     - `ApprovalDigestModal`: Hiển thị mã băm SHA256 và nút xác nhận phê duyệt (vô hiệu hóa nếu còn blocker).
  2. Tích hợp SSE để cập nhật tiến trình chạy theo thời gian thực (real-time stream log).
- **Tiêu chí nghiệm thu**: E2E test bằng Playwright xác nhận người dùng có thể tạo task, xem review findings, phê duyệt và theo dõi tiến độ chạy trên UI.

### Phase 6: Nghiệm thu Tổng thể & Dọn dẹp
- **Nhiệm vụ**:
  1. Chạy full pipeline CI: `pnpm turbo run test typecheck lint`.
  2. Kiểm tra xác minh 3 tình huống an toàn cốt lõi:
     - Blocker finding ngăn chặn phê duyệt.
     - Sửa input sau khi duyệt làm vô hiệu hóa approval cũ tại thời điểm dispatch.
     - Redact thành công API key khi gửi payload sang model.
  3. Lưu trữ tài liệu nguyên mẫu `taskdeck/` trong `intec-kit` và chuyển sang sử dụng Rakazo chính thức.
