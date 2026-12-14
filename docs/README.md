# Tài liệu `intec-kit`

Mục lục trung tâm cho cả đội ngũ phát triển (PO, kỹ sư) lẫn AI agent làm việc trên repository `intec-kit`.

> **Nguyên tắc phân quyền tài liệu:** Mã nguồn sở hữu **WHAT** và **HOW**; tài liệu trong `docs/` sở hữu **WHY** (quyết định thiết kế, phương án đã loại bỏ, ràng buộc nghiệp vụ, thuật ngữ) và **WHERE** (ranh giới module, điểm vào thực thi). Mọi kiểm kê chi tiết hay danh sách cờ CLI đều trỏ về file sở hữu thực thi thay vì sao chép lại.

Worker của intec chạy skill pi theo dạng `/skill:<tên>` (không phải `/ak-cook`), xem [Skill của worker](../README.md#skill-của-worker---skill).

---

## 1. Bộ tài liệu hiện trạng (Baseline — phản ánh code hiện tại)

Các tài liệu này mô tả đúng những gì đang chạy trên nhánh `dev` (tại phiên bản gói `0.10.3` và các commit tiếp nối đến `HEAD`):

| Tài liệu | Vai trò | Đối tượng đọc |
|---|---|---|
| [Tổng quan dự án](project-overview.md) | Sứ mệnh, 4 khối chức năng hiện hành, thuật ngữ cốt lõi (glossary), nguyên tắc và giới hạn thiết kế | PO, kỹ sư mới, AI agent |
| [Kiến trúc hệ thống](architecture.md) | Sơ đồ tương tác, bản đồ mã nguồn (`src/`, `src/dashboard/`, `web/`, `extensions/`), vòng đời Todo/Verify/Review/Capacity và sổ quyết định kiến trúc | Kỹ sư, reviewer, AI agent |
| [Phát triển & Vận hành](development-and-operations.md) | Quy trình build, kiểm thử (`vitest`, live eval), CI/CD, phát hành GitHub Packages và runbook vận hành dịch vụ nền | Maintainer, DevOps, AI agent |
| [Docker Preview (`IK-25a`)](previews.md) | Hướng dẫn cấu hình `preview:`, bảo mật container & Caddy basic auth, AI tester `verdict.md` và vận hành stack | PO, kỹ sư, AI agent |
| [Kanban, Queue & Capacity (`IK-25b`)](kanban.md) | Ánh xạ 13 trạng thái -> 7 cột Kanban, hàng đợi FIFO & ETA p50, cảnh báo tài nguyên 75%/90% và AX endpoints | PO, kỹ sư, AI agent |
| [HTTP API Control Room](api.md) | Hợp đồng JSON `schemaVersion: "1"`, mã lỗi có cấu trúc và các route `/api/*` | Kỹ sư, AI agent |
| [Nén context theo ngưỡng tuyệt đối](context-compaction.md) | Extension `intec-compact`: trần 300k token, cách đổi `CAP`/`FLOOR`, cooldown, quan hệ với `compaction.reserveTokens`/`modelOverrides` và biến tắt `INTEC_COMPACT=off` | Kỹ sư, maintainer, AI agent |

### Tài liệu gốc nằm ngoài `docs/` (Chủ sở hữu chuyên biệt)

- [README.md](../README.md) — Hướng dẫn cài đặt (user qua GitHub Packages / maintainer qua checkout), dựng máy mới, tham chiếu đầy đủ các lệnh `intec` và cờ CLI, hướng dẫn cấu hình `projects.yaml`, `todos.yaml`, `intec web`.
- [DESIGN.md](../DESIGN.md) — Hệ thống thiết kế UI/UX Control Room của `intec web` (tokens màu OKLCH, typography, spacing, motion, breakpoints, quy tắc copy tiếng Việt).
- [kit.manifest.json](../kit.manifest.json) — Danh mục thực thi (source of truth) của toàn bộ skills, extensions và `piPackages` do `intec` phân phối.

---

## 2. Đặc tả tính năng đang mở (`docs/specs/`)

Xem mục lục đầy đủ tại [docs/specs/README.md](specs/README.md). Tình trạng đối chiếu với mã nguồn hiện tại:

| Ticket | Tài liệu chính | Tình trạng so với code hiện tại |
|---|---|---|
| **IK-28** | [ik-28-agent-lifecycle-ram/brief.md](specs/ik-28-agent-lifecycle-ram/brief.md) & §19 của [analysis-docker-preview.md](specs/ik-25-preview/analysis-docker-preview.md) | **Đã triển khai trên `dev`** (dừng agent khi xong với cờ pilot `runner.stopAfterDone`, resume đúng phiên theo nonce khi `todo send`, bộ ước lượng RAM `memory.ts` + admission + `/api/capacity`). |
| **IK-25** | [ik-25-preview/srs-v5.md](specs/ik-25-preview/srs-v5.md) & [analysis-docker-preview.md](specs/ik-25-preview/analysis-docker-preview.md) | **Đặc tả đang chờ PO duyệt / tách việc** (`IK-25a` Docker Preview core & QC tier, `IK-25b` Kanban & Queue UI) — chưa triển khai vào code. |

---

## 3. Tài liệu tham khảo & lịch sử (Giữ nguyên tại chỗ)

Các tài liệu dưới đây được giữ lại để đối chiếu bối cảnh lịch sử hoặc kết quả nghiên cứu. **Không dùng làm tài liệu phản ánh kiến trúc hoặc hành vi hiện tại của `intec-kit`:**

| File | Phân loại | Ghi chú bối cảnh |
|---|---|---|
| [AGENT_WORKER_PROJECT_SPEC.md](AGENT_WORKER_PROJECT_SPEC.md) | Lịch sử (09/2026) | Đặc tả thiết kế ban đầu cho nền tảng AgentDeck (mô hình Worker + GitHub Issues + OMP + Docker slot). |
| [AGENTDECK_MVP_SPEC.md](AGENTDECK_MVP_SPEC.md) | Lịch sử (09/2026) | Đặc tả phạm vi MVP giai đoạn đầu của AgentDeck. |
| [AGENTDECK_CHECKLIST_AND_FUTURE_ROADMAP.md](AGENTDECK_CHECKLIST_AND_FUTURE_ROADMAP.md) | Lịch sử (09/2026) | Checklist thiết kế và định hướng mở rộng giai đoạn AgentDeck; một phần ý tưởng vòng đời/RAM sau này đã hiện thực theo thiết kế riêng của `intec-kit` (IK-28). |
| [parent-agent-architecture.md](parent-agent-architecture.md) | Nghiên cứu tham khảo | Ghi chú kiến trúc điều phối parent-agent. |
| [claude-code-subagents-research.md](claude-code-subagents-research.md) | Nghiên cứu tham khảo | Nghiên cứu cơ chế subagent của Claude Code. |
| [orca-cli-report.md](orca-cli-report.md) | Nghiên cứu tham khảo | Báo cáo khảo sát CLI của Orca. |
| [orca-plan-coordinator-workflow-audit.md](orca-plan-coordinator-workflow-audit.md) | Audit quy trình | Đánh giá workflow điều phối plan trên Orca. |
| [orca-plan-coordinator-evaluation.json](orca-plan-coordinator-evaluation.json) | Dữ liệu đánh giá | Dữ liệu JSON đi kèm báo cáo audit workflow điều phối Orca. |

---

## 4. Roadmap & Kế hoạch triển khai (Intent — Chốt ngày 2026-12-10)

| Tài liệu | Vai trò | Tình trạng |
|---|---|---|
| [Roadmap phát triển](roadmap.md) | Định hướng nội bộ 4 giai đoạn, 4 quyết định chiến lược đã được PO chốt ngày 2026-12-10 và nguyên tắc YAGNI | Đã chốt định hướng |
| [Kế hoạch triển khai](implementation-plan.md) | Chi tiết các Work Packages (`WP-0.1` → `WP-3.3`), đồ thị phụ thuộc, phạm vi module và tiêu chí nghiệm thu (DoD) | Sẵn sàng chia ticket thực thi |
| [Báo cáo nghiên cứu định hướng](../plans/reports/research-261210-intec-kit-product-direction.md) | Phân tích hiện trạng codebase và bối cảnh kỹ thuật làm cơ sở cho Roadmap | Tài liệu nền |
