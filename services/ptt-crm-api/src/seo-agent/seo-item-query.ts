import { BadRequestException } from '@nestjs/common';
import { isRecordUuid } from './seo-client-ref';

const SERIAL_ID = /^[1-9]\d*$/;

/**
 * project_id is the UUID spend scope. seo_project_id is the seo_aeo.seo_projects SERIAL.
 * Older UI clients send that SERIAL as project_id; map it instead of rejecting invalid_uuid.
 */
export function mapSeoItemQuery(query: { project_id?: string; seo_project_id?: string }): {
  project_id?: string;
  seo_project_id?: string;
} {
  const rawProject = query.project_id?.trim() || undefined;
  const rawSeo = query.seo_project_id?.trim() || undefined;
  let projectId = rawProject;
  let seoProjectId = rawSeo;

  if (rawProject && !isRecordUuid(rawProject)) {
    if (SERIAL_ID.test(rawProject)) {
      seoProjectId = seoProjectId || rawProject;
      projectId = undefined;
    } else {
      throw new BadRequestException({ error: 'invalid_uuid', field: 'project_id' });
    }
  }
  if (seoProjectId && !SERIAL_ID.test(seoProjectId)) {
    throw new BadRequestException({ error: 'invalid_seo_project_id' });
  }
  return { project_id: projectId, seo_project_id: seoProjectId };
}
