import { describe, expect, it } from 'vitest';
import { assetErrorText, placementWarning } from './content-assets';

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
});
