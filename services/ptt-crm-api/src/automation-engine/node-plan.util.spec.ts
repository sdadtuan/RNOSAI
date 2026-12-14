import { planNode } from './node-plan.util';

const base = { node_key: 'n1', config_json: {}, next_node_key: 'n2' };

describe('planNode', () => {
  it('delay sets startAfter seconds and does not mark the node done', () => {
    const plan = planNode({ ...base, node_type: 'delay', config_json: { delay_days: 2 } }, {});
    expect(plan).toEqual({ kind: 'delay', delaySeconds: 172800, nextKey: 'n2' });
  });

  it('rejects fields outside the lead whitelist', () => {
    const plan = planNode(
      { ...base, node_type: 'update_field', config_json: { field: 'status', value: 'won' } },
      {},
    );
    expect(plan).toEqual({ kind: 'invalid', error: 'field_not_whitelisted' });
  });

  it('plans an SEO crawl node instead of treating it as a webhook', () => {
    const plan = planNode({ ...base, node_type: 'seo_site_crawl', config_json: {} }, {});
    expect(plan).toEqual({ kind: 'seo', nodeType: 'seo_site_crawl', nextKey: 'n2' });
  });

  it('returns not_implemented for nodes this wave does not run', () => {
    const plan = planNode({ ...base, node_type: 'ai_score' }, {});
    expect(plan).toEqual({ kind: 'not_implemented', nodeType: 'ai_score' });
  });
});
