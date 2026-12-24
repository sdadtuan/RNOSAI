import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AssetCheckRadios, ContentAssetPanel } from '../../components/meta-agent/ContentAssetPanel';
import { assetErrorText, checklistReady, importPayload, panelVariantOptions, placementWarning } from './content-assets';

const panel = readFileSync(resolve(__dirname, '../../components/meta-agent/ContentAssetPanel.tsx'), 'utf8');

describe('Content Agent E5 asset panel', () => {
  it('nói rõ khi chưa đặt trần, chạm trần hoặc chưa có nhà cung cấp', () => {
    expect(assetErrorText('asset_cap_unset')).toContain('trần chi phí');
    expect(assetErrorText('asset_cap_reached')).toContain('chạm trần');
    expect(assetErrorText('provider_route_missing')).toContain('nhà cung cấp');
  });

  it('cảnh báo ảnh 9:16 trên IG feed', () => {
    expect(placementWarning('ig', '9:16')).toContain('IG feed');
    expect(placementWarning('ig', '1:1')).toBe('');
  });

  it('gửi đúng khai báo nhập và không nộp checklist khi chưa trả lời đủ', () => {
    expect(panel).not.toContain("origin: 'real'");
    expect(panel).not.toContain('has_real_person: false');
    expect(panel).toContain("setOrigin(event.target.value as 'real' | 'designer')");
    expect(panel).toContain('Có người thật');
    expect(panel).toContain('Dự án bất động sản');
    expect(panel).toContain('Phối cảnh 3D');
    expect(panel).toContain('talent');
    expect(panel).toContain('Người nhận diện được?');
    expect(panel).not.toContain('Nộp checklist đạt');
    expect(importPayload({
      origin: 'designer',
      hasRealPerson: true,
      realEstate: true,
      designer3d: true,
      talentRelease: 'đã xác nhận',
    })).toEqual({
      origin: 'designer',
      has_real_person: true,
      real_estate_project: true,
      designer_3d: true,
      talent_release: 'đã xác nhận',
    });
    expect(checklistReady({
      hands_face_ok: true,
      text_ok: true,
      logo_ok: true,
      figures_ok: true,
      identifiable_real_person: null,
    })).toBe(false);
    expect(assetErrorText('source_too_small')).toContain('Ảnh nguồn nhỏ hơn');
  });

  it('xem ứng viên, chọn biến thể và điểm cắt, bắt lỗi từng tỷ lệ, tự ẩn khi cờ tắt', () => {
    expect(panel).toContain('Xem trước');
    expect(panel).toContain('previewAsset');
    expect(panel).toContain('Bài gốc');
    expect(panel).toContain('variantId');
    expect(panel).toContain('value="top"');
    expect(panel).toContain('value="bottom"');
    expect(panel).toContain('value="left"');
    expect(panel).toContain('value="right"');
    expect(panel).toContain("note(caught, 'Không cắt được ảnh.')");
    expect(panel).toContain('useEffect');
    expect(panel).toContain('setHidden(true)');
    expect(assetErrorText('source_too_small')).toContain('Ảnh nguồn nhỏ hơn');
  });

  it('biến thể của bài hiện thành lựa chọn trên panel', () => {
    const options = panelVariantOptions({
      variants: [{ id: 'var-1', variant_key: 'hook-a' }],
    });
    expect(options).toEqual([{ id: 'var-1', label: 'hook-a' }]);
    const html = renderToStaticMarkup(createElement(ContentAssetPanel, {
      clientId: 'client',
      itemId: 'item',
      channel: 'fb_page',
      variants: options,
      onChanged: () => undefined,
    }));
    expect(html).toContain('hook-a');
    const checks = renderToStaticMarkup(createElement(AssetCheckRadios, {
      name: 'hands',
      value: null,
      onPick: () => undefined,
    }));
    expect(checks).toContain('Đạt');
    expect(checks).toContain('Không đạt');
    expect(checks).not.toContain('checked');
    const screen = readFileSync(resolve(__dirname, '../../components/meta-agent/ContentGenerationScreen.tsx'), 'utf8');
    expect(screen).toContain('panelVariantOptions');
  });
});
