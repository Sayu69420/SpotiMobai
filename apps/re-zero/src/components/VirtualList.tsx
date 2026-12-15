import React, { useCallback, useEffect, useRef, useState } from 'react';

interface VirtualListProps<T> {
  items: T[];
  /** Fixed row height, including any gap between rows, in pixels. */
  itemHeight: number;
  /** Extra rows rendered above and below the viewport. */
  overscan?: number;
  /** Lists at or below this length render without windowing. */
  threshold?: number;
  className?: string;
  getKey?: (item: T, index: number) => React.Key;
  renderItem: (item: T, index: number) => React.ReactNode;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Lightweight windowed list for long track lists.
 *
 * Renders only the rows near the visible area of the nearest scrolling ancestor.
 * Rows must have a fixed height (`itemHeight`). Long lists with drag-and-drop
 * reordering stay as plain lists because drag targets must exist in the DOM.
 */
export function VirtualList<T>({
  items,
  itemHeight,
  overscan = 6,
  threshold = 40,
  className,
  getKey,
  renderItem,
}: VirtualListProps<T>) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [range, setRange] = useState(() => ({
    start: 0,
    end: Math.min(items.length, threshold + 20),
  }));

  const virtualized = items.length > threshold;

  const recalc = useCallback(() => {
    const el = outerRef.current;
    if (!el) return;
    const parent = findScrollParent(el);
    const rect = el.getBoundingClientRect();
    const viewportTop = parent ? parent.getBoundingClientRect().top : 0;
    const viewportHeight = parent ? parent.clientHeight : window.innerHeight;
    const offsetTop = rect.top - viewportTop;
    const start = Math.max(0, Math.floor(-offsetTop / itemHeight) - overscan);
    const end = Math.min(
      items.length,
      Math.ceil((viewportHeight - offsetTop) / itemHeight) + overscan,
    );
    setRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, [itemHeight, items.length, overscan]);

  useEffect(() => {
    if (!virtualized) return;
    const el = outerRef.current;
    if (!el) return;
    const parent = findScrollParent(el);

    recalc();
    const initialFrame = requestAnimationFrame(recalc);

    const onScroll = () => {
      if (rafRef.current !== null) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        recalc();
      });
    };

    const target: EventTarget = parent ?? window;
    target.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    const observer =
      typeof ResizeObserver !== 'undefined' && parent ? new ResizeObserver(onScroll) : null;
    if (observer && parent) observer.observe(parent);

    return () => {
      cancelAnimationFrame(initialFrame);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      target.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      observer?.disconnect();
    };
  }, [virtualized, recalc]);

  if (!virtualized) {
    return (
      <div className={className}>
        {items.map((item, index) => (
          <React.Fragment key={getKey ? getKey(item, index) : index}>
            {renderItem(item, index)}
          </React.Fragment>
        ))}
      </div>
    );
  }

  const totalHeight = items.length * itemHeight;
  const visible: React.ReactNode[] = [];
  const end = Math.min(range.end, items.length);
  for (let index = range.start; index < end; index += 1) {
    const item = items[index];
    visible.push(
      <div
        key={getKey ? getKey(item, index) : index}
        style={{
          position: 'absolute',
          top: index * itemHeight,
          left: 0,
          right: 0,
          height: itemHeight,
        }}
      >
        {renderItem(item, index)}
      </div>,
    );
  }

  return (
    <div ref={outerRef} className={className} style={{ position: 'relative', height: totalHeight }}>
      {visible}
    </div>
  );
}
