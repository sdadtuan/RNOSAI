import { legacyQuoteDeliverySeedOnPromoteEnabled } from './contract-promote-flags.util';

describe('legacyQuoteDeliverySeedOnPromoteEnabled', () => {
  const prev = process.env.PTT_CONTRACT_PROMOTE_SEED_QUOTE_DELIVERY;

  afterEach(() => {
    if (prev === undefined) delete process.env.PTT_CONTRACT_PROMOTE_SEED_QUOTE_DELIVERY;
    else process.env.PTT_CONTRACT_PROMOTE_SEED_QUOTE_DELIVERY = prev;
  });

  it('defaults to false', () => {
    delete process.env.PTT_CONTRACT_PROMOTE_SEED_QUOTE_DELIVERY;
    expect(legacyQuoteDeliverySeedOnPromoteEnabled()).toBe(false);
  });

  it('honors env true', () => {
    process.env.PTT_CONTRACT_PROMOTE_SEED_QUOTE_DELIVERY = 'true';
    expect(legacyQuoteDeliverySeedOnPromoteEnabled()).toBe(true);
  });
});