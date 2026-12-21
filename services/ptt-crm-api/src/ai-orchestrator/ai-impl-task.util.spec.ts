import {
  buildDeliverableMarkdown,
  buildImplTaskSystemPrompt,
  classifyImplTaskKind,
  imageAttachmentFormat,
  isMediaProviderConfigured,
  safeAttachmentFilename,
  buildLogoImagePromptInstruction,
  ceoRequestedLogoText,
  isLogoDesignTask,
  LOGO_STYLE_ANCHORS,
  normalizeLogoImagePrompt,
} from './ai-impl-task.util';

describe('ai-impl-task.util', () => {
  it('classifies video, image, and text tasks accurately', () => {
    expect(classifyImplTaskKind({ role_id: 'VE', title: 'Dựng clip TikTok 30s' })).toBe('video');
    expect(classifyImplTaskKind({ role_id: 'GD', title: 'Thiết kế bộ banner khai trương' })).toBe('image');
    expect(classifyImplTaskKind({ role_id: 'CC', title: 'Viết bài PR chuẩn SEO' })).toBe('text');
    expect(classifyImplTaskKind({ role_id: 'SEO', title: 'Audit kỹ thuật website' })).toBe('text');
  });

  it('builds compact Vietnamese system prompts within Groq budget for both agency and custom personas', () => {
    const p1 = buildImplTaskSystemPrompt('marketing-social-media-strategist', 'CC');
    const p2 = buildImplTaskSystemPrompt('graphic-designer', 'GD');
    expect(p1.length).toBeLessThan(2000);
    expect(p2).toContain('Graphic Designer');
    expect(p2).toContain('CEO nghiệm thu');
  });

  it('detects configured image and video media providers', () => {
    expect(isMediaProviderConfigured('image', { PTT_FREE_IMAGE_FALLBACK: '0' })).toBe(false);
    expect(isMediaProviderConfigured('image', {})).toBe(true); // free image fallback
    expect(isMediaProviderConfigured('image', { REPLICATE_API_TOKEN: 'tok' })).toBe(true);
    expect(isMediaProviderConfigured('image', { PTT_VD_LEONARDO_API_KEY: 'key' })).toBe(true);
    expect(isMediaProviderConfigured('video', {})).toBe(false);
    expect(isMediaProviderConfigured('video', { PTT_VD_KLING_API_KEY: 'k' })).toBe(true);
    expect(isMediaProviderConfigured('video', { PTT_VD_RUNWAY_API_KEY: 'r' })).toBe(true);
  });

  it('formats markdown deliverables with rework note when present', () => {
    const md = buildDeliverableMarkdown({
      taskTitle: 'Bài viết fanpage #1',
      roleId: 'CC',
      staffName: 'AI Content Creator',
      summary: 'Đã cập nhật CTA rõ hơn',
      deliverable: 'Nội dung bài viết...',
      checklist: ['Đúng giọng thương hiệu'],
      returnReason: 'Bổ sung CTA cuối bài',
    });
    expect(md).toContain('Bổ sung CTA cuối bài');
    expect(md).toContain('CEO nghiệm thu');
    expect(safeAttachmentFilename(42, 'md')).toBe('ai-task-42-deliverable.md');
  });

  it('maps real image bytes to the matching attachment extension (free image fallback)', () => {
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
    expect(imageAttachmentFormat(jpg)).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
    expect(imageAttachmentFormat(png)).toEqual({ mime: 'image/png', ext: 'png' });
  });

  describe('logo design prompt (free Flux)', () => {
    it('detects logo / brand mark tasks', () => {
      expect(isLogoDesignTask('Phác thảo và thiết kế logo')).toBe(true);
      expect(isLogoDesignTask('Thiết kế biểu trưng')).toBe(true);
      expect(isLogoDesignTask('Brand mark concept')).toBe(true);
      expect(isLogoDesignTask('Thiết kế nhận diện thương hiệu')).toBe(true);
      expect(isLogoDesignTask('Thiết kế', 'Làm logo mới')).toBe(true);
      expect(isLogoDesignTask('Thiết kế bộ banner khai trương')).toBe(false);
      expect(isLogoDesignTask('Viết bài PR chuẩn SEO')).toBe(false);
      expect(classifyImplTaskKind({ role_id: 'CC', title: 'Thiết kế logo' })).toBe('image');
    });

    it('builds a dedicated flat vector logo instruction without text by default', () => {
      const reason = 'Thiết kế lại logo tối giản, chuyên nghiệp, phong cách vector phẳng trên nền trắng cho thương hiệu Trà Sữa Béo (F&B), tập trung biểu tượng sạch đẹp, không bị rối chữ.';
      const ins = buildLogoImagePromptInstruction({ title: 'Phác thảo và thiết kế logo', brand: 'Trà Sữa Béo', returnReason: reason });
      expect(ins).toContain('flat 2D vector logo');
      expect(ins).toContain('#FFFFFF');
      expect(ins).toContain('ABSOLUTELY NO text');
      expect(ins).toContain('2-3 harmonious');
      expect(ins).toContain(reason);
      expect(ceoRequestedLogoText(reason)).toBeNull();
    });

    it('normalizes logo prompts: anchors, no text, strips brand name, <= 550 chars', () => {
      const out = normalizeLogoImagePrompt('Cute logo for "Trà Sữa Béo" with the text Trà Sữa Béo, a smiling milk tea cup mascot, soft brown and cream colors', {
        brand: 'Trà Sữa Béo',
        returnReason: 'không bị rối chữ',
      });
      expect(out).toContain(LOGO_STYLE_ANCHORS);
      expect(out).toContain('no text, no letters');
      expect(out).not.toMatch(/Trà|Béo/);
      expect(out).not.toMatch(/with the text/i);
      expect(out).toContain('milk tea cup mascot');
      expect(out.length).toBeLessThanOrEqual(550);
      const long = normalizeLogoImagePrompt('milk tea cup emblem, '.repeat(60), { brand: 'Trà Sữa Béo' });
      expect(long.length).toBeLessThanOrEqual(550);
      expect(long).toContain('pure solid white background');
      const empty = normalizeLogoImagePrompt('', {});
      expect(empty).toContain('flat 2D vector logo');
    });

    it('allows only the exact short ASCII text the CEO explicitly requests', () => {
      const reason = 'Thêm chữ "BEO" vào giữa logo';
      expect(ceoRequestedLogoText(reason)).toBe('BEO');
      const ins = buildLogoImagePromptInstruction({ title: 'Logo', brand: 'Trà Sữa Béo', returnReason: reason });
      expect(ins).toContain('explicitly requested the text "BEO"');
      const out = normalizeLogoImagePrompt('round emblem with BEO letters', { returnReason: reason, brand: 'Trà Sữa Béo' });
      expect(out).toContain('the only text is "BEO"');
      expect(out.length).toBeLessThanOrEqual(550);
    });
  });
});
