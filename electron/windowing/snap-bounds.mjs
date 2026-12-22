export const SNAP_THRESHOLD = 16;

// 同列时只吸到空着的相邻行, 不把标题条吸到已有标题条的正上方并完全盖住它.
export function snapWindowsNote(bounds, targets, workArea) {
  const snapped = snapBounds(bounds, targets, workArea);
  const column = targets.filter((target) => target.collapsed
    && Math.abs(target.x - bounds.x) <= SNAP_THRESHOLD);
  // 标题条完全重叠时允许挪开一行, 即使行高超过吸附距离.
  const coversRow = column.some((row) => row.x === snapped.x && row.y === snapped.y && row.height === bounds.height);
  const rowThreshold = coversRow ? Math.max(SNAP_THRESHOLD, bounds.height) : SNAP_THRESHOLD;
  let nearest = Infinity;
  for (const target of column) {
    for (const y of [target.y + target.height, target.y - bounds.height]) {
      const distance = Math.abs(y - bounds.y);
      if (distance > rowThreshold || distance >= nearest) continue;
      if (column.some((row) => y < row.y + row.height && y + bounds.height > row.y)) continue;
      nearest = distance;
      snapped.x = target.x;
      snapped.y = y;
    }
  }
  return snapped;
}

export function snapBounds(bounds, targets, workArea, threshold = SNAP_THRESHOLD) {
  const right = bounds.x + bounds.width;
  const bottom = bounds.y + bounds.height;
  const xCandidates = [workArea.x, workArea.x + workArea.width - bounds.width];
  const yCandidates = [workArea.y, workArea.y + workArea.height - bounds.height];

  for (const target of targets) {
    const targetRight = target.x + target.width;
    const targetBottom = target.y + target.height;
    if (rangesNear(bounds.y, bottom, target.y, targetBottom, threshold)) {
      xCandidates.push(
        target.x,
        targetRight - bounds.width,
        targetRight,
        target.x - bounds.width,
      );
    }
    if (rangesNear(bounds.x, right, target.x, targetRight, threshold)) {
      yCandidates.push(
        target.y,
        targetBottom - bounds.height,
        targetBottom,
        target.y - bounds.height,
      );
    }
  }

  const x = closestCandidate(bounds.x, xCandidates, threshold);
  const y = closestCandidate(bounds.y, yCandidates, threshold);
  return {
    x,
    y,
    width: bounds.width,
    height: bounds.height,
  };
}

function rangesNear(start, end, targetStart, targetEnd, threshold) {
  return start <= targetEnd + threshold && targetStart <= end + threshold;
}

function closestCandidate(current, candidates, threshold) {
  let result = current;
  let shortestDistance = threshold + 1;
  for (const candidate of candidates) {
    const distance = Math.abs(candidate - current);
    if (distance <= threshold && distance < shortestDistance) {
      result = candidate;
      shortestDistance = distance;
    }
  }
  return result;
}
