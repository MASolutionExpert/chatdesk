import { describe, test, expect, beforeAll, afterAll } from "vitest";
import realFs from "node:fs";
import realPath from "node:path";
import os from "node:os";
import {
  compressImageBuffer,
  compressStoredImageFile,
  isServerImageCompressEnabled,
  serverImageCompressMinBytes,
  resetSharpCacheForTests,
} from "../../lib/imageCompress.js";

// The whole suite is meaningless without the optional sharp dependency —
// every function degrades to a no-op and uploads must stay byte-identical.
let sharp = null;
try {
  sharp = (await import("sharp")).default;
} catch {
  sharp = null;
}

const d = sharp ? describe : describe.skip;

// A large OPAQUE PNG: a smooth gradient is incompressible for PNG only when
// noise is present — a photo-like mix keeps the source big while the JPEG
// re-encode shrinks it dramatically.
async function buildLargeOpaquePng(width = 1600, height = 1200) {
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);
  let seed = 12345;
  const rand = () => {
    // Deterministic LCG — reproducible fixtures.
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      const base = (x / width) * 255;
      const noise = Math.floor(rand() * 40) - 20;
      raw[idx] = Math.max(0, Math.min(255, Math.round(base + noise)));
      raw[idx + 1] = Math.max(0, Math.min(255, Math.round((y / height) * 255 + noise)));
      raw[idx + 2] = Math.max(0, Math.min(255, Math.round(128 + noise)));
    }
  }
  // compressionLevel 0 keeps the PNG near its raw size (~5.6 MB).
  return sharp(raw, { raw: { width, height, channels } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

async function buildTransparentPng(width = 900, height = 700) {
  const channels = 4;
  const raw = Buffer.alloc(width * height * channels);
  let seed = 987654;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < width * height; i++) {
    raw[i * 4] = Math.floor(rand() * 255);
    raw[i * 4 + 1] = Math.floor(rand() * 255);
    raw[i * 4 + 2] = Math.floor(rand() * 255);
    raw[i * 4 + 3] = 128; // half-transparent everywhere
  }
  return sharp(raw, { raw: { width, height, channels } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

d("imageCompress (server-side safety net)", () => {
  beforeAll(() => {
    resetSharpCacheForTests();
  });

  test("is enabled by default and can be disabled via env", () => {
    expect(isServerImageCompressEnabled({})).toBe(true);
    expect(isServerImageCompressEnabled({ IMAGE_COMPRESS: "0" })).toBe(false);
    expect(isServerImageCompressEnabled({ IMAGE_COMPRESS: "off" })).toBe(false);
    expect(isServerImageCompressEnabled({ IMAGE_COMPRESS: "true" })).toBe(true);
  });

  test("min-bytes knob honours env and falls back to 256 KB", () => {
    expect(serverImageCompressMinBytes({})).toBe(256 * 1024);
    expect(
      serverImageCompressMinBytes({ IMAGE_COMPRESS_MIN_BYTES: "4096" }),
    ).toBe(4096);
    expect(
      serverImageCompressMinBytes({ IMAGE_COMPRESS_MIN_BYTES: "nonsense" }),
    ).toBe(256 * 1024);
  });

  test("re-encodes a large opaque PNG to a much smaller JPEG", async () => {
    const png = await buildLargeOpaquePng();
    expect(png.length).toBeGreaterThan(256 * 1024);

    const result = await compressImageBuffer(png, "image/png", { minBytes: 0 });
    expect(result).not.toBeNull();
    expect(result.mimeType).toBe("image/jpeg");
    expect(result.width).toBe(1600);
    expect(result.height).toBe(1200);
    expect(result.buffer.length).toBeLessThan(png.length * 0.5);
    // JPEG magic.
    expect(result.buffer[0]).toBe(0xff);
    expect(result.buffer[1]).toBe(0xd8);
  });

  test("downscales oversized images into the 2560px box", async () => {
    const png = await buildLargeOpaquePng(3200, 2400);
    const result = await compressImageBuffer(png, "image/png", { minBytes: 0 });
    expect(result).not.toBeNull();
    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(2560);
  });

  test("preserves transparency by re-encoding alpha images to WebP", async () => {
    const png = await buildTransparentPng();
    const result = await compressImageBuffer(png, "image/png", { minBytes: 0 });
    expect(result).not.toBeNull();
    expect(result.mimeType).toBe("image/webp");
    // RIFF....WEBP magic.
    expect(result.buffer.subarray(0, 4).toString("latin1")).toBe("RIFF");
    expect(result.buffer.subarray(8, 12).toString("latin1")).toBe("WEBP");
    // The output must still carry an alpha channel.
    const outMeta = await sharp(result.buffer).metadata();
    expect(outMeta.hasAlpha).toBe(true);
  });

  test("skips non-candidate and animated formats", async () => {
    const png = await buildLargeOpaquePng(200, 200);
    expect(await compressImageBuffer(png, "image/gif", { minBytes: 0 })).toBeNull();
    expect(await compressImageBuffer(png, "image/svg+xml", { minBytes: 0 })).toBeNull();
    expect(await compressImageBuffer(png, "image/heic", { minBytes: 0 })).toBeNull();
    expect(await compressImageBuffer(png, "application/pdf", { minBytes: 0 })).toBeNull();
  });

  test("skips buffers below the min-size gate", async () => {
    const png = await buildLargeOpaquePng(80, 80);
    expect(await compressImageBuffer(png, "image/png", { minBytes: 256 * 1024 })).toBeNull();
  });

  test("never returns a result that is not meaningfully smaller", async () => {
    // A tiny well-compressed JPEG re-encoded at q82 would not shrink by 5%.
    const tiny = await sharp({
      create: { width: 16, height: 16, channels: 3, background: "#204060" },
    })
      .jpeg({ quality: 40 })
      .toBuffer();
    expect(await compressImageBuffer(tiny, "image/jpeg", { minBytes: 0 })).toBeNull();
  });

  test("compressStoredImageFile rewrites the file on disk and renames the extension", async () => {
    const tmpDir = realFs.mkdtempSync(realPath.join(os.tmpdir(), "imgcmp-"));
    try {
      const png = await buildLargeOpaquePng(1200, 900);
      const storedName = "1730000000-abcdef1234567890.png";
      realFs.writeFileSync(realPath.join(tmpDir, storedName), png);

      const result = await compressStoredImageFile({
        fs: realFs,
        path: realPath,
        uploadRootDir: tmpDir,
        storedName,
        mimeType: "image/png",
        minBytes: 0,
      });

      expect(result).not.toBeNull();
      expect(result.mimeType).toBe("image/jpeg");
      expect(result.sizeBytes).toBeLessThan(png.length);
      expect(result.storedName.endsWith(".jpg")).toBe(true);

      // Old bytes gone, new bytes present and smaller.
      expect(realFs.existsSync(realPath.join(tmpDir, storedName))).toBe(false);
      const onDisk = realFs.readFileSync(realPath.join(tmpDir, result.storedName));
      expect(onDisk.length).toBe(result.sizeBytes);
      expect(onDisk[0]).toBe(0xff);
    } finally {
      realFs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("compressStoredImageFile refuses path traversal and missing files", async () => {
    expect(
      await compressStoredImageFile({
        fs: realFs,
        path: realPath,
        uploadRootDir: os.tmpdir(),
        storedName: "../escape.png",
        mimeType: "image/png",
      }),
    ).toBeNull();
    expect(
      await compressStoredImageFile({
        fs: realFs,
        path: realPath,
        uploadRootDir: os.tmpdir(),
        storedName: "does-not-exist-at-all.png",
        mimeType: "image/png",
      }),
    ).toBeNull();
  });
});
