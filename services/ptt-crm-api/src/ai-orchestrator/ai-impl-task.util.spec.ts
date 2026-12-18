import {
  buildDeliverableMarkdown,
  buildImplTaskSystemPrompt,
  classifyImplTaskKind,
  isMediaProviderConfigured,
  safeAttachmentFilename,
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
    expect(isMediaProviderConfigured('image', {})).toBe(false);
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
});
