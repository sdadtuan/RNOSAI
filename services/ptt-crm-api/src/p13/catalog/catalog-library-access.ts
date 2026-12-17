import { isSuperAdminPositionCode } from '../../staff-client-scope/staff-client-scope.util';

/** T436: catalog library money fields — CEO and SUPER-ADMIN only. */
export function canViewCatalogLibraryPricing(positionCode: string | null | undefined): boolean {
  const code = String(positionCode ?? '').trim().toLowerCase();
  return code === 'ceo' || isSuperAdminPositionCode(positionCode);
}