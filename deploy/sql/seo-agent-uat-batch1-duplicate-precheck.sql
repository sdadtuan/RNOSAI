-- Read-only. Lists live SEO DRAFT workflows that share (client_id, site_id, template_code).
-- Keep the oldest row. If a newer duplicate differs in name, definition, or steps, mark cần xem tay.
-- Do not UPDATE, DELETE, or archive from this script.

WITH seo AS (
  SELECT
    w.id,
    w.name,
    w.status,
    w.created_at,
    w.client_id,
    w.definition_json->>'site_id' AS site_id,
    w.definition_json->>'template_code' AS template_code,
    w.definition_json,
    (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'node_key', n.node_key,
        'node_type', n.node_type,
        'config_json', n.config_json,
        'next_node_key', n.next_node_key,
        'sort_order', n.sort_order
      ) ORDER BY n.sort_order, n.node_key), '[]'::jsonb)
      FROM automation_workflow_nodes n
      WHERE n.workflow_id = w.id
    ) AS nodes
  FROM automation_workflows w
  WHERE COALESCE(w.definition_json->>'seo_agent', '') IN ('true', 't')
    AND w.status = 'draft'
    AND w.definition_json->>'site_id' IS NOT NULL
    AND w.definition_json->>'template_code' IS NOT NULL
),
ranked AS (
  SELECT
    seo.*,
    FIRST_VALUE(seo.id) OVER (
      PARTITION BY seo.client_id, seo.site_id, seo.template_code
      ORDER BY seo.created_at ASC, seo.id ASC
    ) AS kept_id,
    FIRST_VALUE(seo.name) OVER (
      PARTITION BY seo.client_id, seo.site_id, seo.template_code
      ORDER BY seo.created_at ASC, seo.id ASC
    ) AS kept_name,
    FIRST_VALUE(seo.definition_json) OVER (
      PARTITION BY seo.client_id, seo.site_id, seo.template_code
      ORDER BY seo.created_at ASC, seo.id ASC
    ) AS kept_definition,
    FIRST_VALUE(seo.nodes) OVER (
      PARTITION BY seo.client_id, seo.site_id, seo.template_code
      ORDER BY seo.created_at ASC, seo.id ASC
    ) AS kept_nodes,
    COUNT(*) OVER (PARTITION BY seo.client_id, seo.site_id, seo.template_code) AS group_size
  FROM seo
)
SELECT
  ranked.id::text AS "ID",
  ranked.name AS "Tên",
  ranked.created_at AS "Ngày tạo",
  ranked.kept_id::text AS "Bản được giữ (cũ nhất)",
  CASE
    WHEN ranked.id = ranked.kept_id THEN 'giữ'
    WHEN ranked.name IS DISTINCT FROM ranked.kept_name
      OR ranked.definition_json IS DISTINCT FROM ranked.kept_definition
      OR ranked.nodes IS DISTINCT FROM ranked.kept_nodes
      THEN 'cần xem tay'
    ELSE 'chuyển archived'
  END AS "Trạng thái đề xuất",
  CASE
    WHEN ranked.id = ranked.kept_id THEN 'Bản cũ nhất trong nhóm trùng'
    WHEN ranked.name IS DISTINCT FROM ranked.kept_name
      OR ranked.definition_json IS DISTINCT FROM ranked.kept_definition
      OR ranked.nodes IS DISTINCT FROM ranked.kept_nodes
      THEN 'Trùng (client_id, site_id, template_code) nhưng nội dung hoặc bước khác bản cũ nhất'
    ELSE 'Trùng (client_id, site_id, template_code) với bản cũ nhất'
  END AS "Lý do trùng"
FROM ranked
WHERE ranked.group_size > 1
ORDER BY ranked.client_id, ranked.site_id, ranked.template_code, ranked.created_at, ranked.id;
