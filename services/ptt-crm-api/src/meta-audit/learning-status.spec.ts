import { learningStatusFromGraph } from './learning-status';

describe('learningStatusFromGraph', () => {
  it('stores UNKNOWN when the field is missing', () => {
    expect(learningStatusFromGraph(null, { running: true, dynamicCreative: false })).toBe('UNKNOWN');
    expect(
      learningStatusFromGraph({ status: 'SUCCESS' }, { running: false, dynamicCreative: false }),
    ).toBe('UNKNOWN');
    expect(
      learningStatusFromGraph({ status: 'SUCCESS' }, { running: true, dynamicCreative: true }),
    ).toBe('UNKNOWN');
  });

  it('keeps a real status', () => {
    expect(learningStatusFromGraph({ status: 'FAIL' }, { running: true, dynamicCreative: false })).toBe('FAIL');
  });
});
