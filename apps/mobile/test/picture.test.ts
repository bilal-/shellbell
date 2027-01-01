import { describe, expect, it } from "vitest";
import { pictureBox, svgPage, svgSize } from "../src/files/picture";

describe("a document's pictures", () => {
  it("takes a picture's own size, or the column's width with its shape kept", () => {
    expect(pictureBox({ width: 320, height: 120 }, 568)).toEqual({ width: 320, height: 120 });
    expect(pictureBox({ width: 1600, height: 900 }, 400)).toEqual({ width: 400, height: 225 });
  });

  it("reads an SVG's size from its width and height, or its viewBox", () => {
    expect(svgSize('<svg xmlns="x" width="320" height="120px">')).toEqual({
      width: 320,
      height: 120,
    });
    expect(svgSize('<?xml version="1.0"?>\n<svg viewBox="0 0 200 50">')).toEqual({
      width: 200,
      height: 50,
    });
    expect(svgSize('<svg width="100" viewBox="0 0 200 50">')).toEqual({ width: 100, height: 25 });
    expect(svgSize('<svg width="100%" height="100%">')).toEqual({ width: 300, height: 150 });
    expect(svgSize("just words")).toBeNull();
  });

  it("shows an SVG only as a picture, where it can run and load nothing", () => {
    const page = svgPage(
      '<svg onload="x()"><script>alert(1)</script><image href="https://a.example/x"/></svg>',
    );
    expect(page).toContain("default-src 'none'; img-src data:");
    expect(page).not.toContain("<script");
    expect(page).not.toContain("<svg");
    expect(page).toContain('<img alt="" src="data:image/svg+xml,%3Csvg');
  });
});
