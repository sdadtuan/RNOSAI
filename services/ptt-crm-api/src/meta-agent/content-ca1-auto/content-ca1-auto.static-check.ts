/** Same database-handle rule as content-planning. This folder must not open a pool: Python owns the content queries. */
export { dbHandleViolations } from '../content-planning/content-planning.static-check';
