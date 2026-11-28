import { createHash } from "node:crypto";
import { inspectImageOriginal } from "./original-image.ts";

export function inspectImageBytes(bytes: Buffer, contentType: string) {
  return inspectImageOriginal(
    bytes,
    contentType,
    bytes.length,
    createHash("sha256").update(bytes).digest("hex"),
  );
}
