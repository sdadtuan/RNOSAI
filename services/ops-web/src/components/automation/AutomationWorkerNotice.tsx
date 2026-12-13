import styles from './automation-worker-notice.module.css';

export function AutomationWorkerNotice({ enabled }: { enabled: boolean }) {
  if (enabled) return null;
  return (
    <div className={styles.notice} role="status">
      <span className={styles.badge}>Cấu hình API</span>
      <div>
        <strong>Tiến trình API đang ghi worker tắt.</strong>
        <p>
          AUTOMATION_WORKER_ENABLED trên tiến trình API đang tắt. Worker là dịch vụ riêng; dòng này không đọc nhịp tim của worker. Bản nháp vẫn lưu và chỉ chạy khi tiến trình worker được bật.
        </p>
      </div>
    </div>
  );
}
