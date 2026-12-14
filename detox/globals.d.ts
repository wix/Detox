// Ambient globals for projects that run with `behavior.init.exposeGlobals`
// (the default): `/// <reference types="detox/globals" />` or a `types`
// entry in tsconfig makes `device`, `element`, `by`, `expect` and `waitFor`
// known without an import, and the Detox 20 `Detox.*` type names available.
import DetoxCompat = require('./dist/index');
import type { AppElement, AppExpectation, AppMatcher, AppWaitFor, Point2D } from './dist/client';

declare global {
  const detox: typeof DetoxCompat;
  const device: typeof DetoxCompat.device;
  const element: typeof DetoxCompat.element;
  const waitFor: typeof DetoxCompat.waitFor;
  const expect: typeof DetoxCompat.expect;
  const by: typeof DetoxCompat.by;

  namespace Detox {
    type NativeMatcher = AppMatcher;
    type IndexableNativeElement = AppElement;
    type WaitFor = AppWaitFor;
    /** `Expect<Promise<void>>` is `expect(...)`; `Expect<WaitFor>` is `waitFor(...)`. */
    type Expect<R = Promise<void>> = R extends Promise<void> ? AppExpectation : AppWaitFor;

    /** The payload `getAttributes()` resolves with for a single element. */
    interface ElementAttributes {
      enabled: boolean;
      identifier: string;
      visible: boolean;
      text?: string;
      label?: string;
      placeholder?: string;
      value?: unknown;
    }

    interface IosElementAttributes extends ElementAttributes {
      activationPoint: Point2D;
      normalizedActivationPoint: Point2D;
      hittable: boolean;
      frame: IosElementAttributeFrame;
      elementFrame: IosElementAttributeFrame;
      elementBounds: IosElementAttributeFrame;
      safeAreaInsets: IosElementAttributeInsets;
      elementSafeBounds: IosElementAttributeFrame;
      date?: string;
      normalizedSliderPosition?: number;
      contentOffset?: Point2D;
      contentInset?: IosElementAttributeInsets;
      adjustedContentInset?: IosElementAttributeInsets;
      layer: string;
    }

    interface IosElementAttributeFrame {
      x: number;
      y: number;
      width: number;
      height: number;
    }

    interface IosElementAttributeInsets {
      top: number;
      left: number;
      bottom: number;
      right: number;
    }
  }
}
