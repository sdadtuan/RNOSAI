import { scopeMatrixFromLibraryItems } from './catalog-library-scope.util';

describe('catalog-library-scope.util', () => {
  it('builds pham vi rows from library tasks and min_level', () => {
    const matrix = scopeMatrixFromLibraryItems([
      { code: 'SEO-02-02', task: 'Kiem tra ky thuat', min_level: 'standard' },
    ]);
    expect(matrix[0]?.feature).toBe('SEO-02-02 — Kiem tra ky thuat');
    expect(matrix[0]?.basic).toBeNull();
    expect(matrix[0]?.standard).toBe('✓');
    expect(matrix[0]?.advanced).toBe('✓');
  });
});