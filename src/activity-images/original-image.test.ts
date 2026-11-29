import { expect, it } from "vitest";
import { inspectImageBytes } from "./original-image-test-helpers.ts";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=",
  "base64",
);

it("recognizes originals without transforming bytes", async () => {
  const metadata = await inspectImageBytes(png, "image/png");
  expect(metadata).toMatchObject({
    width: 1,
    height: 1,
    mimeType: "image/png",
    sizeBytes: png.length,
  });
  expect(metadata.sha256).toMatch(/^[a-f0-9]{64}$/);
});
it("rejects fake images and mismatched content types", async () => {
  await expect(inspectImageBytes(Buffer.from("<html>error</html>"), "image/png")).rejects.toThrow();
  await expect(inspectImageBytes(png, "image/jpeg")).rejects.toThrow("MIME");
});

it.each(["jpeg", "png", "webp", "gif", "avif"])(
  "recognizes %s originals without recompressing them",
  async (format) => {
    const { default: sharp } = await import("sharp");
    let image = sharp({
      create: { width: 2, height: 2, channels: 3, background: { r: 1, g: 2, b: 3 } },
    });
    switch (format) {
      case "jpeg":
        image = image.jpeg();
        break;
      case "png":
        image = image.png();
        break;
      case "webp":
        image = image.webp();
        break;
      case "gif":
        image = image.gif();
        break;
      case "avif":
        image = image.avif();
        break;
    }
    const bytes = await image.toBuffer();
    const before = Buffer.from(bytes);
    const metadata = await inspectImageBytes(bytes, `image/${format}`);
    expect(bytes).toEqual(before);
    expect(metadata).toMatchObject({ width: 2, height: 2, mimeType: `image/${format}` });
  },
);

it("normalizes a declared image type including whitespace and MIME parameters", async () => {
  expect(await inspectImageBytes(png, "  IMAGE/PNG  ; charset=binary")).toMatchObject({
    mimeType: "image/png",
    width: 1,
    height: 1,
    sizeBytes: png.length,
  });
});
