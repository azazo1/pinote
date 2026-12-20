const ALIGNMENT_TOLERANCE = 10;
const GAP_TOLERANCE = 10;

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
