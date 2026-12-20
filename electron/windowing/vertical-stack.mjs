const ALIGNMENT_TOLERANCE = 10;
const GAP_TOLERANCE = 10;
const FOLLOW_TIME_MS = 38;

// 传递上一张的实时位移, 不传递它的绝对坐标, 这样追齐后仍保留原来的行距.
export function advanceVerticalTrail(followers, dx, dy, elapsedMs) {
  const decay = Math.exp(-elapsedMs / FOLLOW_TIME_MS);
  let moving = false;
  for (const follower of followers) {
    // 快速下拖时限制相邻行的压缩量, 避免收起的标题条互相盖住.
    const lagX = Math.max(-64, Math.min(64, (follower.dx - dx) * decay));
    const lagY = Math.max(-6, Math.min(24, (follower.dy - dy) * decay));
    if (Math.abs(lagX) > 0.25 || Math.abs(lagY) > 0.25) {
      dx += lagX;
      dy += lagY;
      moving = true;
    }
    follower.dx = dx;
    follower.dy = dy;
  }
  return moving;
}

export function findVerticalFollowers(leader, candidates) {
  const followers = [];
  let current = leader;

  while (true) {
    const next = candidates
      .filter((candidate) => !followers.includes(candidate))
      .filter((candidate) => Math.abs(candidate.bounds.x - leader.x) <= ALIGNMENT_TOLERANCE)
      .filter((candidate) => Math.abs(candidate.bounds.width - leader.width) <= ALIGNMENT_TOLERANCE)
      .filter((candidate) => candidate.bounds.y >= current.y + current.height - GAP_TOLERANCE)
      .sort((a, b) => {
        const aGap = Math.abs(a.bounds.y - (current.y + current.height));
        const bGap = Math.abs(b.bounds.y - (current.y + current.height));
        return aGap - bGap || a.bounds.y - b.bounds.y;
      })[0];

    if (!next || next.bounds.y > current.y + current.height + GAP_TOLERANCE) break;
    followers.push(next);
    current = next.bounds;
  }

  return followers;
}
