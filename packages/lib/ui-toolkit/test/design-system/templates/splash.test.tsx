/** @vitest-environment jsdom */
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Splash,
  SplashAnimationProvider,
} from '../../../src/design-system/templates/splash/splash';

const controls = vi.hoisted(() => ({
  values: [] as { value: number }[],
  cancelAnimation: vi.fn(),
  withTiming: vi.fn((value: number) => value),
}));

vi.mock('react-native', () => ({
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock('react-native-reanimated', async () => {
  const { useState } = await import('react');
  return {
    default: {
      View: ({
        children,
        style,
      }: {
        children?: React.ReactNode;
        style: (object | (() => object))[];
      }) => (
        <div
          data-testid="animated-layer"
          data-phase={JSON.stringify(
            style
              .filter(item => typeof item === 'function')
              .map(item => (item as () => object)()),
          )}>
          {children}
        </div>
      ),
    },
    useSharedValue: (value: number) =>
      useState(() => {
        const shared = { value };
        controls.values.push(shared);
        return shared;
      })[0],
    useAnimatedStyle: (callback: () => object) => callback,
    withTiming: controls.withTiming,
    withRepeat: (value: number) => value,
    withDelay: (_delay: number, value: number) => value,
    cancelAnimation: controls.cancelAnimation,
    Easing: { linear: undefined },
  };
});
vi.mock(
  '../../../src/design-system/atoms/linearGradient/linearGradient',
  () => ({
    LinearGradientComponent: () => null,
  }),
);
vi.mock('../../../src/design-system/templates/splash/splash-logo', () => ({
  SplashLogo: () => null,
}));

beforeEach(() => {
  controls.values.length = 0;
  vi.clearAllMocks();
});
afterEach(cleanup);

const phases = () =>
  screen
    .getAllByTestId('animated-layer')
    .map(
      node => JSON.parse(node.getAttribute('data-phase') ?? '[]') as object[],
    );

describe('shared splash animation', () => {
  it('gives a late native-window copy the running gradient and rotation without restarting either', () => {
    const Scene = ({ withLockWindow }: { withLockWindow: boolean }) => (
      <SplashAnimationProvider entryMode="static-then-animate" visible>
        <Splash />
        {withLockWindow && <Splash />}
      </SplashAnimationProvider>
    );
    const { rerender } = render(<Scene withLockWindow={false} />);
    controls.values[0].value = 123;
    controls.values[1].value = 0.7;
    const starts = controls.withTiming.mock.calls.length;

    rerender(<Scene withLockWindow />);

    expect(phases()).toEqual([
      [{ opacity: 0.7 }],
      [{ transform: [{ rotate: '123deg' }] }],
      [{ opacity: 0.7 }],
      [{ transform: [{ rotate: '123deg' }] }],
    ]);
    expect(controls.withTiming).toHaveBeenCalledTimes(starts);
  });

  it('stops hidden animations and starts the next cover cycle without remounting wallet content', () => {
    const Scene = ({ visible }: { visible: boolean }) => (
      <SplashAnimationProvider
        entryMode="static-then-animate"
        visible={visible}>
        <input aria-label="Account selection" defaultValue="Cardano #0" />
        {visible && <Splash />}
      </SplashAnimationProvider>
    );
    const { rerender } = render(<Scene visible />);
    const account = screen.getByRole('textbox');
    expect(controls.withTiming).toHaveBeenCalledTimes(2);
    controls.values[0].value = 123;
    controls.values[1].value = 1;
    rerender(<Scene visible={false} />);
    expect(controls.cancelAnimation).toHaveBeenCalledTimes(2);
    expect(controls.values.map(shared => shared.value)).toEqual([0, 0]);
    rerender(<Scene visible />);
    expect(phases()).toEqual([
      [{ opacity: 0 }],
      [{ transform: [{ rotate: '0deg' }] }],
    ]);
    expect(controls.withTiming).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('textbox')).toBe(account);
  });

  it('still animates standalone splashes without a provider', () => {
    render(<Splash entryMode="static-then-animate" />);
    expect(controls.withTiming).toHaveBeenCalledWith(360, expect.any(Object));
    expect(controls.withTiming).toHaveBeenCalledWith(1, expect.any(Object));
  });
});
