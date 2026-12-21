'use client';

export type ImplFlowStep = 'B' | 'C' | 'D';

const STEPS: Array<{ id: ImplFlowStep; label: string }> = [
  { id: 'B', label: 'Nhận dự án' },
  { id: 'C', label: 'Kế hoạch' },
  { id: 'D', label: 'Triển khai' },
];

export function ImplFlowStepper({ current }: { current: ImplFlowStep }) {
  return (
    <nav className="impl-flow-stepper" aria-label="Tiến trình Triển khai B/C/D">
      <ol>
        {STEPS.map((s, i) => (
          <li key={s.id} className={s.id === current ? 'is-current' : s.id < current ? 'is-done' : ''}>
            <span className="impl-flow-stepper__dot">{s.id}</span>
            <span className="impl-flow-stepper__label">{s.label}</span>
            {i < STEPS.length - 1 ? <span className="impl-flow-stepper__line" aria-hidden /> : null}
          </li>
        ))}
      </ol>
    </nav>
  );
}