import { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Publishes a CSS custom property on the element the returned ref is attached to, for the
 * stylesheet to read with var(). The CSP forbids style attributes; CSSOM writes are allowed.
 */
export function useCssVar<T extends HTMLElement | SVGElement>(
  name: string,
  value: string,
): RefObject<T | null> {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    ref.current?.style.setProperty(name, value);
  }, [name, value]);
  return ref;
}
