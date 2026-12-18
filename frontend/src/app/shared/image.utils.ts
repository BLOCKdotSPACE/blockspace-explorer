// Native-extension check: SVG is a vector format with an infinite canvas, so
// an SVG given the whole square viewport re-renders at that viewport and
// paints its own margins — nothing synthetic is ever added. Rasters
// (jpeg/png/webp/gif) end at their last pixel and simply letterbox over
// whatever surface they sit on. Detected via a HEAD request (same-origin,
// local services, cheap); any failure means "not svg".
export async function isSvgUrl(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: 'HEAD' });
    return (res.headers.get('content-type') || '').includes('svg');
  } catch (e) {
    return false;
  }
}

// Why an <img> failed, which its error event does not say. One HEAD request
// tells the cases apart: the content is there and is an image (the browser
// could not render it), it is there and is something else (text, HTML, JSON:
// not ours to draw), the server has no such content (404), or the server
// could not answer this time (an error status, a timeout, no connection).
export type ImageAvailability = 'image' | 'not-image' | 'missing' | 'unavailable';

export async function imageAvailability(url: string): Promise<ImageAvailability> {
  try {
    // (no deadline on browsers without AbortSignal.timeout: the request still ends by itself)
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout?.(20_000) });
    if (res.status === 404) {
      return 'missing';
    }
    if (!res.ok) {
      return 'unavailable';
    }
    return (res.headers.get('content-type') || '').trim().toLowerCase().startsWith('image/') ? 'image' : 'not-image';
  } catch (e) {
    return 'unavailable';
  }
}
