-- GĐ3 D1 Part C fixture for a throwaway "test" database only: two tenants, one client each, and
-- campaign_write_requests rows in the 6 pre-GĐ3 statuses. Never run against production.
INSERT INTO tenants (id, name) VALUES
    ('d1000000-0000-4000-8000-00000000000a', 'd1-tenant-a'),
    ('d1000000-0000-4000-8000-00000000000b', 'd1-tenant-b')
ON CONFLICT (id) DO NOTHING;

INSERT INTO clients (id, code, name, tenant_id) VALUES
    ('d1000000-0000-4000-8000-0000000000ca', 'D1A', 'd1 client a', 'd1000000-0000-4000-8000-00000000000a'),
    ('d1000000-0000-4000-8000-0000000000cb', 'D1B', 'd1 client b', 'd1000000-0000-4000-8000-00000000000b')
ON CONFLICT (id) DO NOTHING;

INSERT INTO campaign_write_requests
    (id, client_id, tenant_id, channel, external_campaign_id, change_type, old_value, new_value, status, submitted_by)
VALUES
    ('d1000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-0000000000ca', 'd1000000-0000-4000-8000-00000000000a',
     'meta', 'cmp-1', 'daily_budget', '{"daily_budget": 100}', '{"daily_budget": 120}', 'pending_approval', 'seed'),
    ('d1000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-0000000000ca', 'd1000000-0000-4000-8000-00000000000a',
     'meta', 'cmp-1', 'status', '{"status": "ACTIVE"}', '{"status": "PAUSED"}', 'approved', 'seed'),
    ('d1000000-0000-4000-8000-000000000003', 'd1000000-0000-4000-8000-0000000000ca', 'd1000000-0000-4000-8000-00000000000a',
     'meta', 'cmp-2', 'name', '{"name": "a"}', '{"name": "b"}', 'rejected', 'seed'),
    ('d1000000-0000-4000-8000-000000000004', 'd1000000-0000-4000-8000-0000000000cb', 'd1000000-0000-4000-8000-00000000000b',
     'meta', 'cmp-3', 'daily_budget', '{"daily_budget": 50}', '{"daily_budget": 55}', 'executed', 'seed'),
    ('d1000000-0000-4000-8000-000000000005', 'd1000000-0000-4000-8000-0000000000cb', 'd1000000-0000-4000-8000-00000000000b',
     'google', 'cmp-4', 'status', '{"status": "ENABLED"}', '{"status": "PAUSED"}', 'execution_failed', 'seed'),
    ('d1000000-0000-4000-8000-000000000006', 'd1000000-0000-4000-8000-0000000000cb', 'd1000000-0000-4000-8000-00000000000b',
     'zalo', 'cmp-5', 'name', '{"name": "x"}', '{"name": "y"}', 'withdrawn', 'seed')
ON CONFLICT (id) DO NOTHING;
