> Superseded for the task-orchestration scope by docs/TASKDECK_SPEC.md; retained as design reference.

# TÀI LIỆU ĐẶC TẢ GIAI ĐOẠN MVP: AGENTDECK

# TẬP TRUNG TỐI ĐA VÀO INFRASTRUCTURE & ORCHESTRATION PIPELINE

## (Từ GitHub Issue ➔ Phân tích Plan ➔ Git Worktree ➔ Web Dashboard & Kill Switch)

- **Dự án:** AgentDeck
- **Giai đoạn:** MVP (Minimum Viable Product)
- **Định hướng chiến lược:** Tách biệt Hạ tầng điều phối (Infrastructure & Control Plane) và Bộ máy viết code chuyên sâu (`ak cook` / Autonomous Coding).
  - **MVP Focus:** Hoàn thiện 100% đường ống: Kéo Issue ➔ Parse Plan ➔ Tạo Worktree cô lập ➔ Queue 5 Slots ➔ Web Dashboard giám sát & Ngắt Task (Kill Switch) tức thì.
  - **Next Phase:** Tích hợp `ak cook` triển khai code tự động, auto-test vòng lặp và tạo PR hoàn chỉnh.

---

## 1. MỤC TIÊU VÀ PHẠM VI GIAI ĐOẠN MVP

### 1.1. Trong phạm vi MVP (In Scope)

1. **GitHub Ingestion & State Machine**:
   - Quét định kỳ các Issue có label `status:ready-for-agent`.
   - Bóc tách cấu trúc Human Plan: `Target Files`, `Phases`, `Acceptance Criteria`.
   - Khóa task (Optimistic Locking) bằng label `status:in-progress` và comment nhận việc.
2. **Worktree & Cache Provisioning**:
   - Tự động tạo Git Worktree vật lý riêng biệt: `/worktrees/issue-<ID>`.
   - Symlink cache `node_modules` từ repo gốc để tối ưu thời gian.
   - Sinh file `./AGENT_PLAN.md` chuẩn hóa bên trong worktree.
3. **Worker Pool & Concurrency (Mặc định 5 Slots)**:
   - Điều phối hàng đợi bằng Semaphore (1–5 slots song song).
   - Kiểm tra File Ownership Lock (chống xung đột giữa các task cùng sửa 1 file).
4. **Web Dashboard & Realtime Monitor (DSH-like)**:
   - Đăng nhập bảo mật bằng **JWT**.
   - Hiển thị danh sách các Slot đang chạy kèm Live Timer (`hh:mm:ss`).
   - Cửa sổ popup tích hợp **xterm.js** xem luồng log terminal theo thời gian thực (WebSocket).
   - **Nút Ngắt Khẩn Cấp (Kill Switch)**: Gửi tín hiệu `process.kill(-pgid, 'SIGKILL')`, dọn dẹp worktree và cập nhật label `status:agent-aborted` lên GitHub.
5. **Execution Driver (MVP Runner)**:
   - Chạy tiến trình shell runner trong worktree (chạy test, kiểm tra file, xuất log terminal trực quan) để kiểm chứng toàn bộ hạ tầng trước khi giao cho AI sửa code thật.

### 1.2. Dành cho Phase sau (Out of Scope for MVP)

- Thuật toán tự động sinh và sửa code phức tạp của `ak cook` / `omp`.
- Vòng lặp TDD tự sửa lỗi compile lặp đi lặp lại.
- Tự động mở Pull Request và resolve merge conflict bằng AI.

---

## 2. LUỒNG DỮ LIỆU MVP (MVP PIPELINE FLOW)

```mermaid
sequenceDiagram
    autonumber
    actor Human as Human Architect
    participant GH as GitHub Issues
    participant Poller as Poller & Parser
    participant Pool as Worker Pool (5 Slots)
    participant WT as Git Worktree Manager
    participant Proc as Process Runner (PGID)
    participant Web as Web Dashboard (xterm.js)

    Human->>GH: Tạo Issue (kèm cấu trúc Human Plan) + Gán label 'status:ready-for-agent'
    Poller->>GH: Quét tìm Issue ready (mỗi 30s)
    Poller->>GH: Đổi label sang 'status:in-progress' & comment nhận việc
    Poller->>Pool: Đẩy task vào hàng đợi (kèm parsed Target Files)
    Pool->>Pool: Kiểm tra File Lock & cấp Slot trống (1..5)
    Pool->>WT: Tạo Git Worktree (/worktrees/issue-X) & symlink cache
    WT->>WT: Ghi file AGENT_PLAN.md
    Pool->>Proc: Spawn detached process (Runner) trong worktree
    Proc-->>Web: Stream stdout/stderr qua WebSocket (xterm.js live log)
    Web-->>Pool: [Tùy chọn] User bấm nút NGẮT TASK (Kill)
    Pool->>Proc: Gửi SIGKILL tới -PGID & dọn dẹp worktree
    Pool->>GH: Cập nhật label 'status:agent-aborted'
    Proc-->>Pool: Task hoàn thành bình thường
    Pool->>WT: Dọn dẹp worktree (remove & prune)
    Pool->>GH: Cập nhật label 'status:infra-verified' & comment báo cáo
```

---

## 3. THIẾT KẾ CÁC MODULE MVP

### Module 1: Issue Parser & Metadata Extractor

Trích xuất thông tin có cấu trúc từ Markdown của Issue:

```typescript
export interface ParsedTaskPlan {
  issueNumber: number;
  issueTitle: string;
  scope: string;
  targetFiles: string[];
  phases: string[];
  acceptanceCriteria: string[];
  rawMarkdown: string;
}

export function parseIssueMarkdown(body: string, issueNumber: number, title: string): ParsedTaskPlan {
  // Regex bóc tách Target Files
  const targetFilesMatch = body.match(/### Target Files([\s\S]*?)(?=###|$)/i);
  const targetFiles = targetFilesMatch 
    ? targetFilesMatch[1].match(/[-*]\s+`?([^`\r\n]+)`?/g)?.map(f => f.replace(/[-*]\s+`?|`?/g, '').trim()) || []
    : [];

  return {
    issueNumber,
    issueTitle: title,
    scope: extractSection(body, 'Objective & Scope'),
    targetFiles,
    phases: extractList(body, 'Implementation Plan'),
    acceptanceCriteria: extractList(body, 'Acceptance Criteria'),
    rawMarkdown: body
  };
}
```

### Module 2: Worktree Lifecycle Controller

Quản lý tạo mới và hủy worktree vật lý:

```typescript
import { execSync } from 'child_process';
import path from 'path';
import fs from 'fs';

export class WorktreeService {
  constructor(private repoPath: string, private worktreesRoot: string) {}

  public create(issueNumber: number, planMarkdown: string) {
    const branchName = `agent/issue-${issueNumber}`;
    const worktreePath = path.join(this.worktreesRoot, `issue-${issueNumber}`);

    // 1. Tạo worktree mới từ origin/main
    execSync(`git worktree add -B "${branchName}" "${worktreePath}" origin/main`, { cwd: this.repoPath });

    // 2. Kế thừa node_modules nếu có
    const rootNodeModules = path.join(this.repoPath, 'node_modules');
    const wtNodeModules = path.join(worktreePath, 'node_modules');
    if (fs.existsSync(rootNodeModules) && !fs.existsSync(wtNodeModules)) {
      fs.symlinkSync(rootNodeModules, wtNodeModules, 'dir');
    }

    // 3. Ghi file AGENT_PLAN.md
    fs.writeFileSync(path.join(worktreePath, 'AGENT_PLAN.md'), planMarkdown, 'utf-8');

    return { worktreePath, branchName };
  }

  public cleanup(worktreePath: string, branchName: string) {
    try {
      execSync(`git worktree remove --force "${worktreePath}"`, { cwd: this.repoPath });
      execSync(`git branch -D "${branchName}"`, { cwd: this.repoPath });
      execSync(`git worktree prune`, { cwd: this.repoPath });
    } catch (e) {
      console.error('Worktree cleanup error:', e);
    }
  }
}
```

### Module 3: Process Runner & Clean Abort Mechanism

Khởi tạo tiến trình độc lập với Process Group:

```typescript
import { spawn } from 'child_process';

export function spawnTaskRunner(worktreePath: string, onData: (chunk: string) => void) {
  // MVP Runner: Chạy kịch bản kiểm tra môi trường, in plan và test giả lập
  const child = spawn('bash', ['-c', `
    echo -e "\033[1;34m[AgentDeck MVP Runner]\033[0m Khởi động Slot trong worktree: $(pwd)"
    echo -e "\033[1;32m[+] Kế hoạch nhiệm vụ:\033[0m"
    cat AGENT_PLAN.md
    echo -e "\n\033[1;33m[*] Đang chạy kiểm tra hệ thống và verify dependencies...\033[0m"
    for i in {1..30}; do
      echo -e "[Step $i/30] Kiểm thử tiến trình nền... Đang chạy (bấm Ngắt để test Kill Switch)"
      sleep 2
    done
    echo -e "\033[1;32m[✓] Hoàn thành kiểm tra hạ tầng slot!\033[0m"
  `], {
    cwd: worktreePath,
    detached: true, // QUAN TRỌNG: Tạo Process Group riêng
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FORCE_COLOR: '1' }
  });

  child.stdout.on('data', d => onData(d.toString()));
  child.stderr.on('data', d => onData(d.toString()));

  return {
    pgid: child.pid!,
    promise: new Promise<number>((resolve, reject) => {
      child.on('exit', code => resolve(code ?? 0));
      child.on('error', reject);
    })
  };
}

export function killProcessGroup(pgid: number) {
  try {
    process.kill(-pgid, 'SIGKILL'); // Tiêu diệt toàn bộ cây tiến trình con
    return true;
  } catch (e) {
    return false;
  }
}
```

---

## 4. KẾ HOẠCH TRIỂN KHAI MVP (3 SPRINT NGẮN)

| Sprint             | Thời gian | Hạng mục thực hiện                                                                                                                                     | Tiêu chí hoàn thành (DoD)                                                                                       |
| ------------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Sprint 1** | 2 ngày    | **Backend Core & Worktree**: Quản lý SQLite, Git Worktree Manager, Process Group Killer.                                                           | Chạy script spawn runner trong worktree và gọi lệnh kill sạch sẽ.                                             |
| **Sprint 2** | 2 ngày    | **GitHub Poller & Concurrency Pool**: Quét Issue theo label `status:ready-for-agent`, phân tích Markdown, cấp phát 5 slots.                   | Issue trên GitHub tự động chuyển sang`status:in-progress` khi có slot trống.                               |
| **Sprint 3** | 3 ngày    | **Web Dashboard (React + Xterm.js + JWT)**: Màn hình giám sát 5 slots, xem live log terminal có màu sắc, bấm nút Ngắt Task ngay trên web. | Giao diện web mượt mà, kỹ sư bấm nút ngắt task lập tức worktree được dọn dẹp và GitHub cập nhật. |

---

## 5. KẾT QUẢ ĐẠT ĐƯỢC SAU MVP

Sau khi hoàn thành giai đoạn MVP:

1. Bạn có một **Hệ điều hành Điều phối Task (Task Orchestration OS)** hoạt động ổn định 24/7.
2. Không còn bất kỳ rủi ro nào về việc: xung đột file, rác ổ đĩa, orphan process, hoặc mất kiểm soát agent.
3. Khi hạ tầng đã vững chắc, việc cắm thêm `ak cook` hoặc `omp` ở **Phase tiếp theo** sẽ chỉ đơn giản là thay thế lệnh runner mô phỏng bằng lệnh gọi AI CLI thực sự mà không cần sửa đổi bất kỳ dòng code hạ tầng nào!
