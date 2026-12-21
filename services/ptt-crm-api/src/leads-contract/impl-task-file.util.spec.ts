import { validateTaskAttachments, TaskAttachmentLimitError } from './impl-task-file.util';

describe('impl task attachment limits', () => {
  it('rejects more than 10 files', () => {
    const items = Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.txt`, data_base64: 'YQ==' }));
    expect(() => validateTaskAttachments(items)).toThrow(TaskAttachmentLimitError);
  });

  it('rejects file over 10MB decoded', () => {
    const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
    expect(() => validateTaskAttachments([{ name: 'big.bin', data_base64: big }])).toThrow(TaskAttachmentLimitError);
  });
});