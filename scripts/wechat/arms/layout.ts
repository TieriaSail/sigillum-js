import { valid } from './guards';
import type { Box } from './surface';

export type SurfaceStyle = Pick<Box, 'radius' | 'tone'> & { unit: 'px' | 'rpx' };
export type Geometry = Pick<Box, 'left' | 'top' | 'width' | 'height'>;
export type Layout = { tokens: Pick<Box, 'tone' | 'radius'>[]; pageTop: number };

export function resolveStyles(
  styles: readonly SurfaceStyle[],
  viewportWidth: number,
  pageTop: number,
): Layout | undefined {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || viewportWidth > 8192 ||
    !Number.isFinite(pageTop) || pageTop < 0 || pageTop > 1000000 ||
    !Array.isArray(styles) || !styles.length || styles.length > 16) return;
  const tokens: Pick<Box, 'tone' | 'radius'>[] = [];
  for (const { radius, unit, tone } of styles) {
    if (!valid(radius) || radius > 128 || (unit !== 'px' && unit !== 'rpx') ||
        !['paper', 'teal', 'ink', 'mist'].includes(tone)) return;
    const px = Math.round(unit === 'px' ? radius : radius * viewportWidth / 750);
    if (px > 128) return;
    tokens.push({ radius: px, tone });
  }
  return { tokens, pageTop };
}
