// The camera for screenshot scenes. A keyframe says where to look at a given
// frame: x and y are the point of the screenshot at the centre of the view, as
// fractions of its width and height (0 to 1), and zoom 1 fits the screenshot's
// width to the view. Between keyframes the camera eases in and out.

export type Keyframe = {
  at: number;
  x: number;
  y: number;
  zoom: number;
  caption?: string;
};

export type Camera = { x: number; y: number; zoom: number };

const easeInOutCubic = (t: number): number =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

const pick = (k: Keyframe): Camera => ({ x: k.x, y: k.y, zoom: k.zoom });

export function cameraAt(frame: number, keys: Keyframe[]): Camera {
  if (keys.length === 0) return { x: 0.5, y: 0.5, zoom: 1 };
  const first = keys[0];
  const last = keys[keys.length - 1];
  if (frame <= first.at) return pick(first);
  if (frame >= last.at) return pick(last);
  const i = activeKeyframe(frame, keys);
  const a = keys[i];
  const b = keys[i + 1];
  const t = easeInOutCubic((frame - a.at) / (b.at - a.at));
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    // Geometric, so zooming 1x to 4x passes 2x halfway and feels even.
    zoom: a.zoom * Math.pow(b.zoom / a.zoom, t),
  };
}

/** Each keyframe caption, shown from its keyframe until the next caption or `end`. */
export function captionSpans(keys: Keyframe[], end: number): { text: string; from: number; to: number }[] {
  const withText = keys.filter((k) => k.caption);
  return withText.map((k, i) => ({
    text: k.caption as string,
    from: k.at,
    to: i + 1 < withText.length ? withText[i + 1].at : end,
  }));
}

/** Index of the last keyframe that has started at this frame (0 before the first). */
export function activeKeyframe(frame: number, keys: Keyframe[]): number {
  let index = 0;
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].at <= frame) index = i;
  }
  return index;
}
