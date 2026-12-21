const { Pool } = require('pg');
const pool = new Pool({ connectionString: 'postgresql://ptt:ptt_dev@127.0.0.1:5433/rnosaidb' });

async function main() {
  const res = await pool.query(`
    UPDATE portal_pos_variants v
       SET image_url = picked.img, updated_at = now()
      FROM (
        SELECT v2.id,
               COALESCE(
                 NULLIF(trim(v2.image_url), ''),
                 NULLIF(trim(color_img.image), ''),
                 NULLIF(trim(p.image_url), '')
               ) AS img
          FROM portal_pos_variants v2
          JOIN portal_page_products p ON p.id = v2.product_id AND p.client_id = v2.client_id
          LEFT JOIN LATERAL (
            SELECT elem->>'image' AS image
              FROM jsonb_array_elements(COALESCE(p.spec->'colors', '[]'::jsonb)) elem
             WHERE trim(coalesce(elem->>'name', '')) = trim(coalesce(v2.color, ''))
             LIMIT 1
          ) color_img ON TRUE
         WHERE trim(coalesce(v2.image_url, '')) = ''
      ) picked
     WHERE v.id = picked.id AND picked.img IS NOT NULL AND trim(picked.img) <> ''
    RETURNING v.product_id
  `);
  console.log('updated variants:', res.rowCount);
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});