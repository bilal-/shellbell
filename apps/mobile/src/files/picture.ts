/** How a document's pictures are sized, and how one drawn as SVG is shown. */

export interface PictureSize {
  readonly width: number;
  readonly height: number;
}

/** The box a picture takes in a column `room` wide: its own size, or scaled down to fit. */
export function pictureBox(natural: PictureSize, room: number): PictureSize {
  const width = Math.min(natural.width, room);
  return { width, height: Math.round((width * natural.height) / natural.width) };
}

/** The most SVG source one picture may be. */
export const SVG_LIMIT = 512 * 1024;

const number = (value: string | undefined): number | null => {
  const found = /^\s*(\d{1,6}(?:\.\d{1,6})?)(?:px)?\s*$/.exec(value ?? "");
  const size = found ? Number(found[1]) : 0;
  return size > 0 ? size : null;
};

/** An SVG's own size: its `width` and `height`, or its `viewBox`. Null when it isn't an SVG. */
export function svgSize(source: string): PictureSize | null {
  const tag = /<svg\b[^>]{0,4000}>/i.exec(source.slice(0, 20_000))?.[0];
  if (!tag) return null;
  const attribute = (name: string) =>
    new RegExp(`\\s${name}\\s*=\\s*["']([^"']{0,100})["']`, "i").exec(tag)?.[1];
  const box = attribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const boxed =
    box?.length === 4 && box[2]! > 0 && box[3]! > 0 ? { width: box[2]!, height: box[3]! } : null;
  const width = number(attribute("width"));
  const height = number(attribute("height"));
  if (width && height) return { width, height };
  // One side given: the other follows the drawing's shape.
  if (boxed && width) return { width, height: (width * boxed.height) / boxed.width };
  if (boxed && height) return { width: (height * boxed.width) / boxed.height, height };
  return boxed ?? { width: 300, height: 150 };
}

/**
 * A page that shows an SVG as a picture and nothing more: inside `<img>` a drawing runs no script
 * and loads nothing, and the page's own rules allow nothing else either.
 */
export function svgPage(source: string): string {
  return (
    "<!doctype html><meta charset=utf-8>" +
    "<meta http-equiv=Content-Security-Policy content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'\">" +
    '<meta name=viewport content="width=device-width,initial-scale=1">' +
    "<style>html,body{margin:0;height:100%;background:#fff}img{display:block;width:100%;height:100%}</style>" +
    `<img alt="" src="data:image/svg+xml,${encodeURIComponent(source)}">`
  );
}
