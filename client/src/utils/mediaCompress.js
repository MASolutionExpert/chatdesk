// ─── Telegram-style image compression before upload ──────────────────────────
//
// Chat images (photos, screenshots) used to be uploaded as the RAW original
// bytes — a 12 MP phone photo at ~4 MB went to storage untouched, bloating
// both the message payloads and the server disk. This module re-encodes
// images in the browser BEFORE upload, the same way mainstream messengers
// handle photo uploads:
//
//   • Downscale to a 2560px box (never upscales) — 4K/48MP originals become
//     plenty for a chat while cutting pixels dramatically.
//   • Re-encode to WebP (quality 0.82) when the browser can truly encode
//     WebP (support is detected ONCE with a real 1×1 encode + byte sniff and
//     then cached — Safari never encodes WebP and silently produces PNG).
//   • Without WebP support the encoder picks a SAFE lossy target:
//       - opaque images (JPEG sources, opaque screenshots) → JPEG q0.82;
//       - images that really contain alpha → a DOWNSCALED PNG (transparency
//         preserved), only kept when it is actually smaller; if not, the
//         original bytes win.
//     The old behaviour — "PNG source + no WebP → send original bytes" — is
//     what made iOS/Safari PWA uploads skip compression entirely: every
//     screenshot is a PNG, and it was shipped to the server untouched.
//     Alpha is now measured on real pixels instead of assumed from the mime
//     type, so opaque PNGs (the overwhelming majority) compress to JPEG too.
//   • Never re-encode animated formats: GIF, APNG (acTL chunk) and animated
//     WebP (ANIM chunk) keep their original bytes — re-encoding would drop
//     every frame after the first. Vectors (SVG) are never touched either.
//   • EXIF orientation is applied via `imageOrientation: "from-image"` so a
//     re-encoded photo comes out upright, and the re-encode naturally strips
//     EXIF (location, camera serials…) from what gets uploaded.
//   • Only keep the compressed result when it actually saves bytes (≥5%
//     smaller). Re-encoding an already tiny, well-compressed image would
//     spend CPU and quality for nothing.
//   • Every decode/encode failure keeps the upload working with the original
//     bytes — but no longer silently: the reason is logged to the console so
//     device-specific breakage (e.g. iOS quirks) can actually be diagnosed.
//
// Videos are NOT touched here — they are transcoded server-side by the
// media worker (H.264 CRF 23 + 1920px box). Documents the user explicitly
// sends as files are also never touched.

export const IMAGE_COMPRESSION_DEFAULTS = Object.freeze({
  // Largest allowed edge (width or height) after compression.
  maxDimension: 2560,
  // WebP/JPEG quality — visually indistinguishable for photos at chat size.
  quality: 0.82,
  // Keep the compressed result only when it is at most this fraction of the
  // original size (0.95 = at least 5% smaller).
  minSavingRatio: 0.95,
});

// Formats that must never be re-encoded (animation / vector / alpha-critical).
const SKIP_MIME_PREFIXES = ["image/gif", "image/svg"];

export function shouldCompressImageFile(file) {
  const mime = String(file?.type || "").toLowerCase();
  if (!mime.startsWith("image/")) return false;
  return !SKIP_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

async function decodeImageSource(file) {
  if (typeof createImageBitmap === "function") {
    try {
      // Explicitly honor EXIF orientation so rotated phone photos come out
      // upright after the re-encode. Browsers that don't know the option
      // ignore it and still apply their (modern) default orientation.
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      // Fall through to the <img> path (exotic formats, Safari quirks).
    }
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("decode failed"));
      img.src = objectUrl;
    });
    return image;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const isWebpBlob = async (blob) => {
  if (!blob || blob.size < 12) return false;
  try {
    const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    // RIFF<4-byte size>WEBP — compare only the fixed magic positions.
    return (
      bytes[0] === 0x52 && // R
      bytes[1] === 0x49 && // I
      bytes[2] === 0x46 && // F
      bytes[3] === 0x46 && // F
      bytes[8] === 0x57 && // W
      bytes[9] === 0x45 && // E
      bytes[10] === 0x42 && // B
      bytes[11] === 0x50 //    P
    );
  } catch {
    return false;
  }
};

// True-WebP support probe, computed at most once per page load. The produced
// bytes are sniffed because some browsers (Safari) silently fall back to PNG
// when asked for image/webp.
let webpSupportPromise = null;

function detectWebpEncodeSupport() {
  if (!webpSupportPromise) {
    webpSupportPromise = (async () => {
      if (typeof document === "undefined") return false;
      try {
        const probe = document.createElement("canvas");
        probe.width = 2;
        probe.height = 2;
        const ctx = probe.getContext("2d");
        if (!ctx) return false;
        ctx.fillStyle = "#346789";
        ctx.fillRect(0, 0, 2, 2);
        const blob = await new Promise((resolve) =>
          probe.toBlob((result) => resolve(result), "image/webp", 0.5),
        );
        return await isWebpBlob(blob);
      } catch {
        return false;
      }
    })();
    webpSupportPromise.catch(() => {});
  }
  return webpSupportPromise;
}

// Test seam — forces the next compression call to re-probe WebP support.
export function resetWebpSupportCacheForTests() {
  webpSupportPromise = null;
}

export async function canEncodeWebp(canvas) {
  if (!canvas) return detectWebpEncodeSupport();
  try {
    const blob = await new Promise((resolve) =>
      canvas.toBlob((result) => resolve(result), "image/webp", 0.5),
    );
    return await isWebpBlob(blob);
  } catch {
    return false;
  }
}

// APNG stores an "acTL" chunk before the first IDAT; animated WebP carries an
// "ANIM" chunk right after the container header. Both live in the first few
// hundred bytes of the file, so a 64KB prefix sniff is enough and avoids
// loading the whole blob twice.
async function isAnimatedRaster(file, mime) {
  try {
    if (mime === "image/png" || mime === "image/apng") {
      const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
      for (let i = 0; i + 4 <= head.length; i++) {
        if (
          head[i] === 0x61 && head[i + 1] === 0x63 && // "ac"
          head[i + 2] === 0x54 && head[i + 3] === 0x4c //   "TL"
        ) {
          return true;
        }
      }
      return false;
    }
    if (mime === "image/webp") {
      const head = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
      for (let i = 0; i + 4 <= head.length; i++) {
        if (
          head[i] === 0x41 && head[i + 1] === 0x4e && // "AN"
          head[i + 2] === 0x49 && head[i + 3] === 0x4d //   "IM"
        ) {
          return true;
        }
      }
    }
  } catch {
    // Sniff failure is not proof of animation; treat as static.
  }
  return false;
}

function drawCompressedCanvas(source, maxDimension) {
  const width = Number(source.width || source.naturalWidth || 0);
  const height = Number(source.height || source.naturalHeight || 0);
  if (!width || !height) return null;
  const scale =
    Math.max(width, height) > maxDimension
      ? maxDimension / Math.max(width, height)
      : 1;
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  // willReadFrequently keeps the later alpha probe on a CPU-backed canvas
  // (avoids a GPU readback per getImageData call).
  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
  return canvas;
}

// Measures REAL transparency on the downscaled canvas instead of assuming it
// from the mime type. A sampled grid (~4k points) is plenty: a fully opaque
// screenshot returns false even though PNG *can* carry alpha, while icons and
// stickers with genuine cut-outs return true. If pixels cannot be read at all
// we fail safe (assume alpha present) so transparency is never destroyed.
function canvasHasMeaningfulAlpha(canvas) {
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return true;
    const { width, height } = canvas;
    const data = ctx.getImageData(0, 0, width, height).data;
    const step = Math.max(
      1,
      Math.floor(Math.sqrt((width * height) / 4096)),
    );
    let sampled = 0;
    let transparent = 0;
    for (let y = 0; y < height; y += step) {
      for (let x = 0; x < width; x += step) {
        sampled++;
        if (data[(y * width + x) * 4 + 3] < 250) transparent++;
      }
    }
    return sampled > 0 && transparent / sampled > 0.005;
  } catch {
    return true;
  }
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("encode failed"))),
      mime,
      quality,
    );
  });
}

// Compresses one image file for upload. Returns:
//   { blob, compressed, width, height, mimeType, originalSize, compressedSize }
// `blob` is the ORIGINAL file whenever compression is not applicable, not
// beneficial, or not safely possible (e.g. a transparent image that cannot be
// re-encoded smaller without flattening).
export async function compressImageForUpload(file, options = {}) {
  const originalSize = Number(file?.size || 0);
  const mime = String(file?.type || "").toLowerCase();
  const base = {
    blob: file,
    compressed: false,
    width: null,
    height: null,
    mimeType: String(file?.type || ""),
    originalSize,
    compressedSize: originalSize,
  };
  if (!shouldCompressImageFile(file) || typeof document === "undefined") {
    return base;
  }

  const {
    maxDimension = IMAGE_COMPRESSION_DEFAULTS.maxDimension,
    quality = IMAGE_COMPRESSION_DEFAULTS.quality,
    minSavingRatio = IMAGE_COMPRESSION_DEFAULTS.minSavingRatio,
  } = options;

  try {
    // Animated rasters would lose every frame after the first one.
    if (await isAnimatedRaster(file, mime)) return base;

    const source = await decodeImageSource(file);
    const canvas = drawCompressedCanvas(source, maxDimension);
    if (source.close) source.close();
    if (!canvas) return base;

    // Only JPEG is guaranteed opaque; every other raster format may carry an
    // alpha channel, so we look at the actual pixels.
    const mayHaveAlpha = mime !== "image/jpeg";
    const hasAlpha = mayHaveAlpha && canvasHasMeaningfulAlpha(canvas);

    let blob = null;
    let mimeType = null;

    if (await detectWebpEncodeSupport()) {
      try {
        const webp = await canvasToBlob(canvas, "image/webp", quality);
        if (await isWebpBlob(webp)) {
          blob = webp;
          mimeType = "image/webp";
        }
      } catch {
        // WebP encode failure — fall through to the safe targets below.
      }
    }

    if (!blob) {
      if (hasAlpha) {
        // Transparency must survive: re-encode as a downscaled PNG and keep
        // it only when it beats the original bytes.
        blob = await canvasToBlob(canvas, "image/png");
        mimeType = "image/png";
      } else {
        blob = await canvasToBlob(canvas, "image/jpeg", quality);
        mimeType = "image/jpeg";
      }
    }

    // Never spend quality on a re-encode that saves nothing meaningful.
    if (!blob || blob.size >= originalSize * minSavingRatio) return base;

    return {
      blob,
      compressed: true,
      width: canvas.width,
      height: canvas.height,
      mimeType,
      originalSize,
      compressedSize: blob.size,
    };
  } catch (error) {
    // Any decode/encode failure keeps the upload working with original bytes
    // — visible in the console instead of an unexplainable full-size upload.
    console.warn(
      "[mediaCompress] kept original bytes:",
      error?.message || error,
    );
    return base;
  }
}
