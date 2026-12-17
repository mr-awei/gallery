// @ts-check
/** SCRFD 五点关键点的归一化、持久化读取与旧人脸匹配。 */

export function normalizeLandmarks(kps, width, height) {
  if (!Array.isArray(kps) || kps.length < 2 || !(width > 0) || !(height > 0)) return null;
  const points = kps.slice(0, 5).map((p) => [Math.max(0, Math.min(1, p[0] / width)), Math.max(0, Math.min(1, p[1] / height))]);
  return points.every((p) => p.every(Number.isFinite)) ? points : null;
}

export function parseLandmarks(text) {
  try {
    const value = JSON.parse(String(text || ''));
    if (!Array.isArray(value) || value.length < 2) return null;
    const valid = value.every((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    return valid ? value.map((p) => [Number(p[0]), Number(p[1])]) : null;
  } catch {
    return null;
  }
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const area = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return area > 0 ? inter / area : 0;
}

/** 按最高 IoU 一对一匹配；不改人物归属，只给已有 face 行补双眼关键点。 */
export function matchFaceLandmarks(existing, detected, width, height) {
  const used = new Set();
  const matches = [];
  for (const oldFace of existing) {
    let best = -1;
    let bestIou = 0.25;
    for (let i = 0; i < detected.length; i++) {
      if (used.has(i)) continue;
      const value = iou(oldFace.box, detected[i].box);
      if (value > bestIou) {
        bestIou = value;
        best = i;
      }
    }
    if (best < 0) continue;
    const landmarks = normalizeLandmarks(detected[best].kps, width, height);
    if (!landmarks) continue;
    used.add(best);
    matches.push({ id: Number(oldFace.id), detectedIndex: best, landmarks });
  }
  return matches;
}
