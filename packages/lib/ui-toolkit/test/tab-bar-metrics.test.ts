import { describe, expect, it, vi } from 'vitest';

import { bottomTabBarClearance } from '../src/design-system/organisms/tabBar/tabBarMetrics';

vi.mock('../src/design-tokens', () => ({ spacing: { M: 16 } }));

describe('bottomTabBarClearance', () => {
  it('reserves the bottom offset, bar height, and raised Lace button overhang', () => {
    expect(bottomTabBarClearance).toBe(82);
  });
});
