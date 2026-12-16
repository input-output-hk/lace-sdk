import type { LayoutChangeEvent } from 'react-native';

import React from 'react';
import { Platform } from 'react-native';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSheetFooter } from '../src/design-system/organisms/sheet/useSheetFooter';

import type { ReactTestRenderer } from 'react-test-renderer';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
const safeArea = vi.hoisted(() => ({ top: 0, right: 0, bottom: 34, left: 0 }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => safeArea,
}));

describe('measured floating sheet footer', () => {
  let renderer: ReactTestRenderer;
  let footer: ReturnType<typeof useSheetFooter>;
  const button = { label: 'Confirm', onPress: vi.fn() };
  const props = { primaryButton: button };
  const Probe = ({ automatic = false }: { automatic?: boolean }) => {
    footer = useSheetFooter(
      props,
      automatic ? { insetAdjustment: 'automatic' } : undefined,
    );
    return null;
  };
  const measure = (height: number) => {
    act(() => {
      footer.footerProps.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 320, height } },
      } as LayoutChangeEvent);
    });
  };

  beforeEach(() => {
    Platform.OS = 'web';
    safeArea.bottom = 34;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    act(() => {
      renderer = create(<Probe />);
    });
  });
  afterEach(() => {
    act(() => {
      renderer.unmount();
    });
    vi.unstubAllGlobals();
  });

  it('reserves the rendered footer height and updates after font or safe-area changes', () => {
    measure(72);
    expect(footer.footerInset).toBe(72);
    expect(footer.sheetOptions.scrollableOptions.keyboardScrollOffset).toBe(72);
    measure(104);
    expect(footer.footerInset).toBe(104);
    expect(footer.sheetOptions.scrollableOptions.keyboardScrollOffset).toBe(
      104,
    );
    expect(footer.sheetOptions.insetAdjustment).toBe('never');
    expect(footer.footerProps.primaryButton).toBe(button);
  });

  it('does not replace sheet options when an unchanged footer is measured again', () => {
    measure(72);
    const options = footer.sheetOptions;
    measure(72);
    expect(footer.sheetOptions).toBe(options);
  });

  it.each(['ios', 'android', 'web'] as const)(
    'reserves the whole footer when automatic adjustment is disabled on %s',
    platform => {
      Platform.OS = platform;
      measure(104);
      expect(footer.footerInset).toBe(104);
    },
  );

  it('counts the iOS automatic safe-area inset once, including after a resize', () => {
    Platform.OS = 'ios';
    act(() => {
      renderer.update(<Probe automatic />);
    });
    expect(footer.footerInset).toBe(0);
    measure(104);
    expect(footer.footerInset + safeArea.bottom).toBe(104);
    expect(footer.sheetOptions.insetAdjustment).toBe('automatic');
    expect(footer.sheetOptions.scrollableOptions.keyboardScrollOffset).toBe(
      104,
    );
    measure(168);
    expect(footer.footerInset + safeArea.bottom).toBe(168);
    safeArea.bottom = 0;
    act(() => {
      renderer.update(<Probe automatic />);
    });
    expect(footer.footerInset).toBe(168);
  });

  it.each(['android', 'web'] as const)(
    'does not subtract the iOS-only automatic inset on %s',
    platform => {
      Platform.OS = platform;
      act(() => {
        renderer.update(<Probe automatic />);
      });
      measure(104);
      expect(footer.footerInset).toBe(104);
    },
  );
});
