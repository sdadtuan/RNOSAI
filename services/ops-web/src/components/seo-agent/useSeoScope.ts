'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useMemo } from 'react';
import { emptyScope, type ScopeValue } from './SeoScopeBar';

export function useSeoScope(): { scope: ScopeValue; setScope: (next: ScopeValue) => void; search: string } {
  const params = useSearchParams();
  const router = useRouter();
  const scope = useMemo<ScopeValue>(() => ({
    ...emptyScope(),
    customerId: params.get('customer_id') ?? '',
    projectId: params.get('project_id') ?? '',
    customerName: params.get('customer_name') ?? '',
    customerCode: params.get('customer_code'),
    projectName: params.get('project_name') ?? '',
  }), [params]);

  const setScope = (next: ScopeValue) => {
    const query = new URLSearchParams(params.toString());
    const write = (key: string, value: string | null) => {
      if (value) query.set(key, value);
      else query.delete(key);
    };
    write('customer_id', next.customerId);
    write('customer_name', next.customerName);
    write('customer_code', next.customerCode);
    write('project_id', next.projectId);
    write('project_name', next.projectName);
    query.delete('offset');
    const search = query.toString();
    router.replace(search ? `?${search}` : '?', { scroll: false });
  };

  return { scope, setScope, search: params.toString() };
}
