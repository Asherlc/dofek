import sharp from "sharp";
import type { StoredImageMetadata } from "../db/activity-images.ts";

export class ImageDownloadError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number;

  constructor(code: string, retryable = false, retryAfterSeconds = 0) {
    super(code);
    this.code = code;
    this.retryable = retryable;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const formats: Record<string, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  heif: "image/heif",
};

export async function inspectImageOriginal(
  input: Buffer | string,
  contentType: string,
  sizeBytes: number,
  sha256: string,
): Promise<Omit<StoredImageMetadata, "objectKey">> {
  const metadata = await sharp(input, { limitInputPixels: 100_000_000, animated: true }).metadata();
  let mimeType = metadata.format ? formats[metadata.format] : undefined;
  if (metadata.format === "heif" && metadata.compression === "av1") mimeType = "image/avif";
  if (!mimeType || !metadata.width || !metadata.height)
    throw new ImageDownloadError("unsupported_image");
  const declared = contentType.split(";")[0]?.trim().toLowerCase();
  if (declared !== mimeType && !(mimeType === "image/heif" && declared === "image/heic"))
    throw new ImageDownloadError("image_MIME_mismatch");
  if (metadata.width * metadata.height > 100_000_000)
    throw new ImageDownloadError("image_pixel_limit");
  return {
    sha256,
    mimeType,
    sizeBytes,
    width: metadata.width,
    height: metadata.height,
  };
}
