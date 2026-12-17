import { Injectable } from '@nestjs/common';
import { StaffOrInternalKeyGuard } from './staff-or-internal-key.guard';

/** Alias kept for P13 pricing-library imports; behavior matches StaffOrInternalKeyGuard. */
@Injectable()
export class StaffJwtOrInternalKeyStrictGuard extends StaffOrInternalKeyGuard {}