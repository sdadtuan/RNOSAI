'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '@rnosai/ui';
import { getAccessToken } from '@/lib/auth';
import { toFailure, type ConsoleFailure } from '@/lib/meta-agent/console';

export type Loaded<T> = {
  data: T | null;
  loading: boolean;
  failure: ConsoleFailure | null;
  reload: () => Promise<void>;
};

/**
 * Một nơi tải dữ liệu cho các trang C20. Không gọi API khi `enabled` là false (thiếu quyền hoặc tab chưa mở).
 * Phạm vi tenant và khách do máy chủ lọc theo phiên đăng nhập; trình duyệt không lọc hộ.
 */
export function useLoader<T>(loader: (token: string) => Promise<T>, enabled: boolean, key: string): Loaded<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<ConsoleFailure | null>(null);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const reload = useCallback(async () => {
    if (!enabled) return;
    const token = getAccessToken();
    if (!token) {
      setFailure({ kind: 'auth', code: 'no_token', text: 'Chưa đăng nhập. Đăng nhập lại.' });
      return;
    }
    setLoading(true);
    try {
      setData(await loaderRef.current(token));
      setFailure(null);
    } catch (error) {
      setData(null);
      setFailure(toFailure(error));
    } finally {
      setLoading(false);
    }
  }, [enabled, key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void reload();
  }, [reload]);

  return { data, loading, failure, reload };
}

/**
 * Khung cuộn ngang cho bảng. Khi bảng rộng hơn khung và còn cột bên phải, hiện bóng mép phải và dòng
 * "Vuốt ngang để xem thêm"; cuộn hết thì ẩn. Trang không bị tràn vì chỉ khung này cuộn.
 */
export function ScrollFrame({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const check = () => setMore(node.scrollWidth - node.clientWidth - node.scrollLeft > 4);
    check();
    node.addEventListener('scroll', check, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check);
    observer?.observe(node);
    return () => {
      node.removeEventListener('scroll', check);
      observer?.disconnect();
    };
  }, []);
  return (
    <div className={`maa-scroll${more ? ' maa-scroll--more' : ''}`} data-testid="maa-scroll" data-more={more ? '1' : '0'}>
      <div ref={ref} className="data-table-wrap data-table-wrap--scroll-only">
        {children}
      </div>
      {more ? (
        <p className="maa-scroll-hint maa-sm muted" aria-hidden="true">
          Vuốt ngang để xem thêm →
        </p>
      ) : null}
    </div>
  );
}

/** Lỗi tải: cờ tắt thì báo "Tính năng đang tắt", thiếu quyền thì nói rõ, còn lại có nút Thử lại. */
export function FailureNotice({ failure, onRetry, subject }: { failure: ConsoleFailure; onRetry: () => void; subject: string }) {
  if (failure.kind === 'flag_off') {
    return (
      <div className="maa-callout maa-callout--info" role="status" data-testid="maa-feature-off">
        <b>Tính năng đang tắt</b>
        <span>Máy chủ chưa bật {subject}.</span>
      </div>
    );
  }
  if (failure.kind === 'forbidden') {
    return (
      <p className="error" role="alert" data-testid="maa-forbidden">
        {failure.code === 'missing_cap' ? `Thiếu quyền xem ${subject}.` : failure.text}
      </p>
    );
  }
  return (
    <div className="maa-callout maa-callout--danger" role="alert" data-testid="maa-load-error">
      <b>Không tải được {subject}</b>
      <span>{failure.text}</span>
      <div className="maa-row">
        <Button variant="secondary" size="sm" onClick={onRetry}>
          Thử lại
        </Button>
      </div>
    </div>
  );
}

/** Ô nhập có nhãn phía trên và lỗi ngay dưới ô (theo kit RNOSAI). */
export function FormField({ id, label, error, hint, children }: { id: string; label: string; error?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="maa-field">
      <label className="form-label" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint && !error ? <p className="maa-sm muted">{hint}</p> : null}
      {error ? (
        <p className="error" role="alert" id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function OpenQuestion({ children }: { children: ReactNode }) {
  return (
    <div className="maa-callout maa-callout--info" role="note" data-testid="maa-open-question">
      {children}
    </div>
  );
}
