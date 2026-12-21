import { relatedItemKeywords } from './ai-quote-lines.util';

describe('relatedItemKeywords', () => {
  it('detects image and short-video production needs from a facebook-ads brief', () => {
    const groups = relatedItemKeywords(
      ['Quản lý và xây dựng nội dung Fanpage Facebook, Instagram', 'Sản xuất hình ảnh và video ngắn'],
      ['Thiết kế hình ảnh và sản xuất video ngắn'],
    );
    expect(groups.some((g) => g.includes('video'))).toBe(true);
    expect(groups.some((g) => g.includes('hình ảnh'))).toBe(true);
    expect(groups.some((g) => g.includes('nội dung'))).toBe(true);
  });
  it('returns nothing when no related need is mentioned', () => {
    expect(relatedItemKeywords(['Tăng doanh thu'], 'seo')).toEqual([]);
  });
});
