import { spacing } from '../../../design-tokens';

/**
 * Tab bar dimension constants.
 * Extracted to a separate file to avoid pulling in expo-haptics and
 * react-native-reanimated dependencies when only the metrics are needed.
 */
export const TabBarMetrics = {
  horizontal: {
    height: 58,
    bottom: spacing.M,
  },
  vertical: {
    width: 122,
  },
  laceButton: {
    width: 74,
    height: 74,
  },
};

/** Space scroll content reserves for the floating bar, including its raised Lace button. */
export const bottomTabBarClearance =
  TabBarMetrics.horizontal.bottom +
  TabBarMetrics.horizontal.height +
  Math.max(
    0,
    (TabBarMetrics.laceButton.height - TabBarMetrics.horizontal.height) / 2,
  );
