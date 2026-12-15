DROP TABLE IF EXISTS meta_recommendation_feedback;
DROP TABLE IF EXISTS meta_recommendations;
DELETE FROM schema_migrations WHERE version = 'c1-recommendations';
