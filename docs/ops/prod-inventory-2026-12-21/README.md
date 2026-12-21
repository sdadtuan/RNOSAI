# Kiểm kê code production `/var/www/rnosai` (21/12/2026)

Kết luận: không có file nguồn nào chỉ nằm trên server. Cả 713 file nguồn đang sửa hoặc chưa được git theo dõi trên server đều có bản giống hệt trên GitHub.

`manifest.tsv` liệt kê từng file: đường dẫn, trạng thái trên server, blob (`git hash-object`) và nhánh GitHub có đúng blob đó ở đỉnh nhánh.

## Cách kiểm

- Server chỉ đọc. Repo server ở `7edba798` (fetch lần cuối 18/11), nên `git status` trên server không phản ánh code thật đang chạy.
- 192 file tracked bị sửa (`git diff --name-only`) và 521 file untracked trong `services/`, `ptt_meta/`, `ptt_jobs/`, `tests/`, `docs/`, `scripts/`, `deploy/` và các file ở gốc repo.
- Đã loại: `node_modules`, `.next`, `dist`, 10 thư mục `services/ptt-crm-api/dist.pre-*` (khoảng 69 nghìn file build cũ để rollback), `__pycache__`, `releases/`, log, file `.env*`, `database.db`, và tài liệu/upload của khách (`services/ptt-crm-api/data/`, `services/ptt-crm-api/var/`, PDF, docx, xlsx, pptx, ảnh).
- Blob của từng file được so với đỉnh của cả 162 nhánh `origin/*` sau `git fetch --all --prune`.

## Kết quả

| Khớp với | Số file | Ghi chú |
|---|---|---|
| `main` (`a7a4353f`) | 645 | Giống hệt `main` |
| `feature/ai-agent-orchestrator` (`17880956`) | 27 | 7 file `ptt_meta/*.py` là bản cũ hơn `main`; 6 migration AI orchestrator chưa có trong `main` |
| `feature/ai-agent-orchestrator`, sau khi chuẩn hoá | 4 | 3 migration `20261218*_ai_*.sql` chỉ khác ký tự xuống dòng CRLF; `deploy/ops-web-client-flags.env` là tập con cũ hơn (chỉ so tên biến và việc giá trị có bằng nhau hay không) |
| Nhánh meta-agent C21–C24 đã gộp vào `main` | 10 | Bản cũ hơn `main`, gồm `services/ptt-crm-api/src/app.module.ts` |
| `vps-source-20261105` / `vps-source-20261117` | 27 | Không có trong `main`: migration `20261102100000_b2b_channel_tiktok.sql`, file deploy/script staging, script `.ps1` chạy dev trên Windows, tài liệu hướng dẫn, `tmp-*` audit, file rác `._*` của macOS |

Cây nguồn trên server là bản pha trộn, không trùng với commit nào. Bản đang chạy là bản build:

- `ptt-crm-api` chạy `dist/` được build nơi khác; tập module khớp `17880956`.
- `ptt-ops-web` chạy `releases/ops-web-17880956-20261221`.
- `ptt-portal-web` chạy `.next/standalone` build tại chỗ; mã nguồn `src` của portal khớp `main`.
- `ptt-worker` chạy Python từ chính cây nguồn này.

## Ngoài phạm vi lần kiểm này

- `/var/www/ptt` (repo `PTTADS`): đang chạy `ptt-fb-autosync` và cung cấp `.venv` cho `ptt-worker`. Có 51 file sửa và 68 file untracked chưa được đối chiếu.
- `/var/www/pttcrm` (repo `PTTCRM`): 1 file sửa, 16 file untracked; không có service systemd.
- `/var/www/pttshop`: sạch. `/var/www/pttshop-staging` và `/var/www/html` không phải git repo.
- Trạng thái migration trên DB production không được truy vấn lần này.
