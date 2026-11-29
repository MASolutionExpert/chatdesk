import { describe, test, expect, beforeEach, afterEach } from "vitest";
import {
  compressImageForUpload,
  resetWebpSupportCacheForTests,
} from "../../src/utils/mediaCompress.js";

// Real-browser coverage for the upload-time image compression. The historic
// bug: on iOS/Safari the canvas cannot encode WebP, and the old module then
// refused to touch any PNG/WebP source "to protect transparency" — so every
// iOS screenshot went to the server at ORIGINAL size. These tests encode real
// canvases in Chromium and SIMULATE Safari by making toBlob("image/webp")
// silently produce PNG bytes (exactly Safari's behaviour).

async function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve) =>
    canvas.toBlob((blob) => resolve(blob), mime, quality),
  );
}

async function makeOpaquePngBlob(width = 1600, height = 1200) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  // Photo-like content: horizontal gradient + vertical shading + noise.
  const image = ctx.createImageData(width, height);
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const noise = Math.floor(rand() * 60) - 30;
      image.data[i] = Math.max(0, Math.min(255, (x / width) * 255 + noise));
      image.data[i + 1] = Math.max(0, Math.min(255, (y / height) * 255 + noise));
      image.data[i + 2] = Math.max(0, Math.min(255, 128 + noise));
      image.data[i + 3] = 255; // fully opaque
    }
  }
  ctx.putImageData(image, 0, 0);
  return canvasToBlob(canvas, "image/png");
}

async function makeTransparentPngBlob(width = 800, height = 600) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "rgba(16, 185, 129, 0.5)";
  ctx.beginPath();
  ctx.arc(width / 2, height / 2, Math.min(width, height) / 2 - 10, 0, Math.PI * 2);
  ctx.fill();
  return canvasToBlob(canvas, "image/png");
}

// RIFF....WEBP container carrying an ANIM chunk — enough for the animated
// detector, which must bail out BEFORE any decode is attempted.
function makeFakeAnimatedWebpFile() {
  const bytes = new Uint8Array(64);
  const magic = "RIFF0000WEBPVP8X ANIM";
  for (let i = 0; i < magic.length; i++) bytes[i] = magic.charCodeAt(i);
  const blob = new Blob([bytes], { type: "image/webp" });
  return new File([blob], "sticker.webp", { type: "image/webp" });
}

const realToBlob = HTMLCanvasElement.prototype.toBlob;

beforeEach(() => {
  resetWebpSupportCacheForTests();
});

afterEach(() => {
  HTMLCanvasElement.prototype.toBlob = realToBlob;
  resetWebpSupportCacheForTests();
});

function enableSafariLikeToBlob() {
  HTMLCanvasElement.prototype.toBlob = function (callback, mime, quality) {
    if (String(mime).toLowerCase() === "image/webp") {
      // Safari never encodes WebP: it silently returns PNG bytes instead.
      return realToBlob.call(this, callback, "image/png");
    }
    return realToBlob.call(this, callback, mime, quality);
  };
}

describe("compressImageForUpload (browser)", () => {
  test("compresses a large opaque PNG to WebP in a WebP-capable browser", async () => {
    const blob = await makeOpaquePngBlob();
    const file = new File([blob], "photo.png", { type: "image/png" });

    const result = await compressImageForUpload(file);

    expect(result.compressed).toBe(true);
    expect(result.mimeType).toBe("image/webp");
    expect(result.compressedSize).toBeLessThan(blob.size * 0.9);
    expect(result.width).toBe(1600);
    expect(result.height).toBe(1200);
  });

  test("REGRESSION (iOS Safari): opaque PNG is compressed to JPEG when WebP encoding is unavailable", async () => {
    enableSafariLikeToBlob();
    const blob = await makeOpaquePngBlob();
    const file = new File([blob], "screenshot.png", { type: "image/png" });

    const result = await compressImageForUpload(file);

    // The old module returned the ORIGINAL bytes here — multi-megabyte
    // screenshots were uploaded untouched on iOS/Safari.
    expect(result.compressed).toBe(true);
    expect(result.mimeType).toBe("image/jpeg");
    expect(result.compressedSize).toBeLessThan(blob.size * 0.9);
    // JPEG magic.
    const head = new Uint8Array(await result.blob.slice(0, 2).arrayBuffer());
    expect(head[0]).toBe(0xff);
    expect(head[1]).toBe(0xd8);
  });

  test("REGRESSION (iOS Safari): JPEG photos still compress without WebP", async () => {
    enableSafariLikeToBlob();
    const blob = await makeOpaquePngBlob();
    const bitmap = await createImageBitmap(blob);
    const encodeCanvas = document.createElement("canvas");
    encodeCanvas.width = bitmap.width;
    encodeCanvas.height = bitmap.height;
    encodeCanvas.getContext("2d").drawImage(bitmap, 0, 0);
    const jpegBlob = await canvasToBlob(encodeCanvas, "image/jpeg", 0.95);
    const file = new File([jpegBlob], "camera.jpg", { type: "image/jpeg" });

    const result = await compressImageForUpload(file);

    expect(result.compressed).toBe(true);
    expect(result.mimeType).toBe("image/jpeg");
    expect(result.compressedSize).toBeLessThan(jpegBlob.size);
  });

  test("without WebP, a genuinely transparent PNG is never flattened to JPEG", async () => {
    enableSafariLikeToBlob();
    const blob = await makeTransparentPngBlob();
    const file = new File([blob], "sticker.png", { type: "image/png" });

    const result = await compressImageForUpload(file);

    // Either the original bytes win or a downscaled PNG keeps the alpha —
    // anything else destroys transparency.
    if (result.compressed) {
      expect(result.mimeType).toBe("image/png");
      const bmp = await createImageBitmap(result.blob);
      const probe = document.createElement("canvas");
      probe.width = bmp.width;
      probe.height = bmp.height;
      const ctx = probe.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0);
      const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
      let sawAlpha = false;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] < 250) {
          sawAlpha = true;
          break;
        }
      }
      expect(sawAlpha).toBe(true);
    } else {
      expect(result.mimeType).toBe("image/png");
      expect(result.blob).toBe(file);
    }
  });

  test("animated WebP keeps its original bytes (no frame loss)", async () => {
    const file = makeFakeAnimatedWebpFile();
    const result = await compressImageForUpload(file);
    expect(result.compressed).toBe(false);
    expect(result.blob).toBe(file);
    expect(result.mimeType).toBe("image/webp");
  });

  test("tiny well-compressed images are not re-encoded", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 24;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#10b981";
    ctx.fillRect(0, 0, 24, 24);
    const blob = await canvasToBlob(canvas, "image/png");
    const file = new File([blob], "dot.png", { type: "image/png" });

    const result = await compressImageForUpload(file);
    expect(result.compressed).toBe(false);
    expect(result.blob).toBe(file);
  });
});
