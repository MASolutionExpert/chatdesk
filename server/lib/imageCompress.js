// ─── Server-side image compression (safety net) ─────────────────────────────
//
// The browser re-encodes chat images before upload (client/src/utils/
// mediaCompress.js), but that path is best-effort: a client whose decoder
// fails (exotic formats), an out-of-date cached PWA bundle, or a
// non-browser integration can still deliver multi-megabyte originals. The
// server now re-checks every LOCAL chat-media image it stores and, when
// sharp is available, re-encodes the ones that are worth shrinking — the
// same parameters the client uses (≤2560px box, quality 82, only kept when
// ≥5% smaller).
//
// Design constraints:
//   • `sharp` is an OPTIONAL dependency: if the native binaries could not be
//     installed (restricted networks, unusual platforms), every function
//     here degrades to a no-op and uploads continue byte-identical —
//     exactly the pre-existing behaviour.
//   • Documents ("Send as file") are NEVER re-encoded — they must stay
//     byte-identical. Only files that arrive with kind "media" are touched.
//   • Transparency is preserved: images with an alpha channel are re-encoded
//     to WebP (sharp can always encode WebP — no Safari-style gap), opaque
//     images to JPEG.
//   • Animated sources (GIF/APNG/multi-page WebP/TIFF) are skipped: a
//     re-encode would drop every frame after the first.
//   • EXIF orientation is applied (auto-rotate) and the re-encode strips
//     EXIF metadata (GPS, serials) from what is stored.

const MIN_BYTES_DEFAULT = 256 * 1024;

// Raster formats sharp's prebuilt binaries can actually decode. Everything
// else (heic, svg, gif, unknown) is left untouched.
const CANDIDATE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/tiff",
  "image/avif",
]);

let sharpModulePromise = null;

function loadSharp() {
  if (!sharpModulePromise) {
    sharpModulePromise = import("sharp")
      .then((mod) => mod?.default || mod)
      .catch(() => null);
  }
  return sharpModulePromise;
}

// Test seam — forces the next call to re-resolve sharp (e.g. after the
// dependency was made (un)available for a scenario).
export function resetSharpCacheForTests() {
  sharpModulePromise = null;
}

export function isServerImageCompressEnabled(env = process.env) {
  const flag = String(env.IMAGE_COMPRESS ?? "").trim().toLowerCase();
  return !["0", "false", "no", "n", "off"].includes(flag);
}

export function serverImageCompressMinBytes(env = process.env) {
  const raw = Number(env.IMAGE_COMPRESS_MIN_BYTES);
  return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : MIN_BYTES_DEFAULT;
}

export async function isServerImageCompressionAvailable() {
  return Boolean(await loadSharp());
}

// Re-encodes one image buffer. Returns null whenever nothing changed
// (unsupported mime, sharp unavailable, animated source, no meaningful
// saving, any failure); otherwise:
//   { buffer, mimeType, width, height }
export async function compressImageBuffer(
  buffer,
  mimeType,
  {
    maxDimension = 2560,
    quality = 82,
    minBytes = MIN_BYTES_DEFAULT,
    minSavingRatio = 0.95,
  } = {},
) {
  const mime = String(mimeType || "").toLowerCase();
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
  if (!CANDIDATE_MIMES.has(mime)) return null;
  if (buffer.length < minBytes) return null;

  const sharp = await loadSharp();
  if (!sharp) return null;

  try {
    const meta = await sharp(buffer, { failOn: "none" }).metadata();
    // Multi-page/animated sources must keep every frame — skip them.
    if (Number(meta?.pages || 0) > 1) return null;
    const hasAlpha = Boolean(meta?.hasAlpha);

    const { data, info } = await sharp(buffer, { failOn: "none" })
      // Auto-orient from EXIF first (portrait phone photos), then resize.
      .rotate()
      .resize(maxDimension, maxDimension, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .toFormat(hasAlpha ? "webp" : "jpeg", { quality })
      .toBuffer({ resolveWithObject: true });

    if (!data?.length || !info?.width) return null;
    // Never spend quality on a re-encode that saves nothing meaningful.
    if (data.length >= buffer.length * minSavingRatio) return null;

    return {
      buffer: data,
      mimeType: hasAlpha ? "image/webp" : "image/jpeg",
      width: info.width,
      height: info.height,
    };
  } catch {
    // Corrupt/unsupported bytes — the original upload continues untouched.
    return null;
  }
}

// Compresses one already-saved local upload in place. `storedName` must be a
// bare basename inside uploadRootDir. Returns null when nothing changed;
// otherwise { storedName, mimeType, sizeBytes, width, height } with the
// (possibly extension-renamed) stored name.
export async function compressStoredImageFile({
  fs: fsMod,
  path: pathMod,
  uploadRootDir,
  storedName,
  mimeType,
  options = {},
} = {}) {
  if (!fsMod || !pathMod || !uploadRootDir) return null;
  const name = String(storedName || "").trim();
  if (!name || name !== pathMod.basename(name)) return null;
  const inputPath = pathMod.join(uploadRootDir, name);

  let stat = null;
  try {
    stat = await fsMod.promises.stat(inputPath);
  } catch {
    return null;
  }
  const minBytes = options.minBytes ?? MIN_BYTES_DEFAULT;
  if (!stat.isFile() || stat.size < minBytes) return null;

  let buffer;
  try {
    buffer = await fsMod.promises.readFile(inputPath);
  } catch {
    return null;
  }

  const result = await compressImageBuffer(buffer, mimeType, {
    ...options,
    minBytes: 0, // size gate already applied via stat
  });
  if (!result) return null;

  const newExt = result.mimeType === "image/webp" ? ".webp" : ".jpg";
  const baseName = name.replace(/\.[^./\\]+$/, "");
  const newStoredName = `${baseName}${newExt}`;
  const outputPath = pathMod.join(uploadRootDir, newStoredName);

  try {
    if (newStoredName !== name) {
      // Free the old bytes only after the new ones are safely on disk.
      await fsMod.promises.writeFile(outputPath, result.buffer);
      await fsMod.promises.unlink(inputPath);
    } else {
      await fsMod.promises.writeFile(inputPath, result.buffer);
    }
  } catch {
    return null;
  }

  return {
    storedName: newStoredName,
    mimeType: result.mimeType,
    sizeBytes: result.buffer.length,
    widthPx: result.width,
    heightPx: result.height,
  };
}
