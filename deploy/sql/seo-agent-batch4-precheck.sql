-- Read-only. Existing items by status and type. Nothing is deleted or rewritten.

SELECT status, proposal_type, COUNT(*) AS n
  FROM seo_agent_items
 GROUP BY status, proposal_type
 ORDER BY status, proposal_type;

SELECT COUNT(*) AS items FROM seo_agent_items;

SELECT COUNT(*) AS events FROM seo_agent_item_events;
