export interface ContextMenuPosition {
  left: number;
  top: number;
  originX: 'left' | 'right';
  originY: 'top' | 'bottom';
}

/**
 * Clamps a context menu strictly within viewport bounds with `margin` padding,
 * flipping its grow origin when it would overflow the right or bottom edge.
 */
export function computeContextMenuPosition(
  clickX: number,
  clickY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 10,
): ContextMenuPosition {
  const safeW = Math.max(0, menuWidth);
  const safeH = Math.max(0, menuHeight);
  const maxLeft = Math.max(margin, viewportWidth - safeW - margin);
  const maxTop = Math.max(margin, viewportHeight - safeH - margin);

  let left = clickX;
  let originX: 'left' | 'right' = 'left';
  if (clickX + safeW + margin > viewportWidth) {
    left = clickX - safeW;
    originX = 'right';
  }
  left = Math.max(margin, Math.min(maxLeft, left));

  let top = clickY;
  let originY: 'top' | 'bottom' = 'top';
  if (clickY + safeH + margin > viewportHeight) {
    top = clickY - safeH;
    originY = 'bottom';
  }
  top = Math.max(margin, Math.min(maxTop, top));

  return {
    left: Math.round(left),
    top: Math.round(top),
    originX,
    originY,
  };
}

/**
 * Chooses whether a nested submenu opens to the right or flips to the left
 * so it never clips past the right viewport edge.
 */
export function computeSubmenuSide(
  menuLeft: number,
  menuWidth: number,
  submenuWidth: number,
  viewportWidth: number,
  margin = 10,
): 'right' | 'left' {
  if (menuLeft + menuWidth + submenuWidth + margin <= viewportWidth) {
    return 'right';
  }
  return 'left';
}
