import type { AssetType } from "./types.js";

/**
 * MIME signature validation (Tahap C).
 *
 * Policy (documented in docs/IMPLEMENTATION-NOTES.md):
 * - A recognized file signature wins over the declared Content-Type /
 *   extension. The asset is reclassified to the signature type and a
 *   MIME_MISMATCH warning is recorded.
 * - Bytes that look like HTML are never stored as an image/font/
 *   stylesheet/media asset (classic error-page / parked-domain case):
 *   the asset is rejected with a warning.
 * - SVG must contain an `<svg` element near the start; CSS must be
 *   text-like; fonts must carry a known font signature. Otherwise
 *   the asset is rejected.
 * - Unknown binary signatures for video/audio are accepted as
 *   declared (container variety is large); known signatures still win.
 */

export interface SignatureResult {
  mimeType: string;
  assetType: AssetType;
}

function startsWith(head: Buffer, bytes: number[], offset = 0): boolean {
  if (head.length < offset + bytes.length) return false;
  return bytes.every((b, i) => head[offset + i] === b);
}

function ascii(head: Buffer, start: number, length: number): string {
  return head.subarray(start, start + length).toString("ascii");
}

export function looksLikeHtml(head: Buffer): boolean {
  const text = head
    .subarray(0, 1024)
    .toString("utf8")
    .replace(/^﻿/, "")
    .trimStart()
    .toLowerCase();
  return (
    text.startsWith("<!doctype html") ||
    text.startsWith("<html") ||
    text.startsWith("<head") ||
    text.startsWith("<body")
  );
}

export function isTextLike(head: Buffer): boolean {
  if (head.length === 0) return true;
  let suspicious = 0;
  for (const byte of head.subarray(0, 4096)) {
    if (byte === 0) return false;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) suspicious++;
  }
  return suspicious / Math.min(head.length, 4096) < 0.05;
}

export function detectSignature(head: Buffer): SignatureResult | null {
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return { mimeType: "image/png", assetType: "image" };
  if (startsWith(head, [0xff, 0xd8, 0xff]))
    return { mimeType: "image/jpeg", assetType: "image" };
  if (ascii(head, 0, 6) === "GIF87a" || ascii(head, 0, 6) === "GIF89a")
    return { mimeType: "image/gif", assetType: "image" };
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP")
    return { mimeType: "image/webp", assetType: "image" };
  if (ascii(head, 4, 4) === "ftyp" && /^(avif|avis)/.test(ascii(head, 8, 4)))
    return { mimeType: "image/avif", assetType: "image" };
  if (startsWith(head, [0x00, 0x00, 0x01, 0x00]))
    return { mimeType: "image/x-icon", assetType: "image" };
  if (ascii(head, 0, 2) === "BM")
    return { mimeType: "image/bmp", assetType: "image" };

  if (ascii(head, 0, 4) === "wOF2")
    return { mimeType: "font/woff2", assetType: "font" };
  if (ascii(head, 0, 4) === "wOFF")
    return { mimeType: "font/woff", assetType: "font" };
  if (
    startsWith(head, [0x00, 0x01, 0x00, 0x00]) ||
    ascii(head, 0, 4) === "true"
  )
    return { mimeType: "font/ttf", assetType: "font" };
  if (ascii(head, 0, 4) === "OTTO")
    return { mimeType: "font/otf", assetType: "font" };

  if (ascii(head, 4, 4) === "ftyp")
    return { mimeType: "video/mp4", assetType: "video" };
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3]))
    return { mimeType: "video/webm", assetType: "video" };
  if (ascii(head, 0, 3) === "ID3" || startsWith(head, [0xff, 0xfb]))
    return { mimeType: "audio/mpeg", assetType: "audio" };
  if (ascii(head, 0, 4) === "OggS")
    return { mimeType: "audio/ogg", assetType: "audio" };
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WAVE")
    return { mimeType: "audio/wav", assetType: "audio" };

  // SVG: XML/text with an <svg element near the start.
  if (isTextLike(head)) {
    const text = head.subarray(0, 8192).toString("utf8").toLowerCase();
    if (text.includes("<svg")) {
      return { mimeType: "image/svg+xml", assetType: "svg" };
    }
  }
  return null;
}

export type MimeVerdict =
  | {
      ok: true;
      assetType: AssetType;
      mimeType: string | undefined;
      detectedMimeType?: string;
      mismatch: boolean;
    }
  | { ok: false; reason: string };

/**
 * Validate downloaded bytes against the declared type. `declaredType`
 * is classifyAsset(declaredMime, url); `declaredMime` the raw header.
 */
export function validateAssetBytes(
  head: Buffer,
  declaredType: AssetType,
  declaredMime: string | undefined,
): MimeVerdict {
  const declared =
    (declaredMime ?? "").split(";")[0]?.trim().toLowerCase() || undefined;
  const signature = detectSignature(head);

  if (looksLikeHtml(head) && declaredType !== "other") {
    return {
      ok: false,
      reason: `Invalid MIME: HTML document served as ${declared ?? declaredType}`,
    };
  }

  if (signature) {
    const mismatch =
      signature.assetType !== declaredType ||
      (declared !== undefined && declared !== signature.mimeType);
    return {
      ok: true,
      assetType: signature.assetType,
      mimeType: signature.mimeType,
      detectedMimeType: signature.mimeType,
      mismatch,
    };
  }

  // No recognized signature: apply per-type strictness.
  switch (declaredType) {
    case "svg":
      return {
        ok: false,
        reason: "Invalid MIME: no <svg> element in SVG asset",
      };
    case "font":
      return { ok: false, reason: "Invalid MIME: unrecognized font signature" };
    case "image":
      return {
        ok: false,
        reason: "Invalid MIME: unrecognized image signature",
      };
    case "stylesheet":
      if (!isTextLike(head)) {
        return { ok: false, reason: "Invalid MIME: stylesheet is not text" };
      }
      return {
        ok: true,
        assetType: "stylesheet",
        mimeType: declared ?? "text/css",
        mismatch: false,
      };
    case "video":
    case "audio":
      // Container variety is large; accept as declared.
      return {
        ok: true,
        assetType: declaredType,
        mimeType: declared,
        mismatch: false,
      };
    default:
      return { ok: false, reason: `Unsupported asset type: ${declaredType}` };
  }
}
