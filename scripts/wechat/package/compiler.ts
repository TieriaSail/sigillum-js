import type { Group, Plan } from '../engine';
export type { Plan as TemplateMap } from '../engine';
export type TemplatePolicy = {
  page: string;
  flags: string[];
  listLengths?: string[];
  groups?: Group[];
  surfaces?: ({ id: string } & ({ kind: 'view' | 'scroll-view' } | { kind: 'component'; tag: string } | { kind: 'placeholder'; tag: 'video' | 'canvas' | 'map' }))[];
};
/** Build time only. Pass a trusted local project and a reviewed, static policy. */
export declare function compile(project: string, policy: TemplatePolicy): Plan;

export type { SurfaceStyle } from '../arms/layout';
export declare function compileStyles(wxss: string, policy: TemplatePolicy): import('../arms/layout').SurfaceStyle[];
