import styles from './automation-worker-notice.module.css';

export function AutomationWorkerNotice({ enabled }: { enabled: boolean }) {
  if (enabled) return null;
  return (
    <div className={styles.notice} role="status">
      <span className={styles.badge}>Worker tắt</span>
      <div>
        <strong>Bản nháp chưa được chạy.</strong>
        <p>
          AUTOMATION_WORKER_ENABLED đang tắt. Workflow và đề xuất vẫn lưu trong CRM, nhưng hàng đợi chưa có tiến trình xử lý.
        </p>
      </div>
    </div>
  );
}
