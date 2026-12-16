import type { ComponentProps } from 'react';
import type { LayoutChangeEvent } from 'react-native';

import { useCallback, useMemo, useState } from 'react';
import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { Sheet } from './sheet';

interface SheetFooterOptions {
  insetAdjustment?: 'automatic' | 'never';
}

/**
 * Reserves the floating footer's measured space, including its safe area.
 * Apply `sheetOptions` to the sheet so TrueSheet owns keyboard avoidance.
 * For sheets retaining automatic inset adjustment, exclude the iOS safe area
 * already reserved by TrueSheet from the additional scroll padding.
 */
export const useSheetFooter = (
  props: ComponentProps<typeof Sheet.Footer>,
  { insetAdjustment = 'never' }: SheetFooterOptions = {},
) => {
  const insets = useSafeAreaInsets();
  const [footerHeight, setFooterHeight] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setFooterHeight(event.nativeEvent.layout.height);
  }, []);
  const footerInset = Math.max(
    0,
    footerHeight -
      (Platform.OS === 'ios' && insetAdjustment === 'automatic'
        ? insets.bottom
        : 0),
  );

  const footerProps = useMemo(
    () => ({ ...props, onLayout }),
    [props, onLayout],
  );
  const sheetOptions = useMemo(
    () => ({
      insetAdjustment,
      // Web's native scrollable wrapper needs a bounded content root.
      style: Platform.OS === 'web' ? { height: '100%' as const } : undefined,
      scrollableOptions: { keyboardScrollOffset: footerHeight },
    }),
    [footerHeight, insetAdjustment],
  );

  return { footerProps, footerInset, sheetOptions };
};
