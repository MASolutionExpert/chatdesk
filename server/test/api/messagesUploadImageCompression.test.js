import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import realFs from "node:fs";
import realPath from "node:path";
import os from "node:os";
import { makeApp, makeUserStore } from "../helpers/makeApp.js";

// The server-side image compression is a SAFETY NET behind the browser's own
// re-encoding: a large chat-media image that still reaches the multipart
// route (old cached PWA bundle, exotic decoder failure) must be shrunk and
// recorded with its NEW mime/size, while documents must stay byte-identical.

let sharp = null;
try {
  sharp = (await import("sharp")).default;
} catch {
  sharp = null;
}

const d = sharp ? describe : describe.skip;

async function buildLargePng(width = 1600, height = 1200) {
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);
  let seed = 424242;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * channels;
      const noise = Math.floor(rand() * 40) - 20;
      raw[idx] = Math.max(0, Math.min(255, Math.round((x / width) * 255 + noise)));
      raw[idx + 1] = Math.max(0, Math.min(255, Math.round((y / height) * 255 + noise)));
      raw[idx + 2] = Math.max(0, Math.min(255, Math.round(128 + noise)));
    }
  }
  return sharp(raw, { raw: { width, height, channels } })
    .png({ compressionLevel: 0 })
    .toBuffer();
}

function makeUploadMiddleware(tmpDir, entries) {
  return {
    array: () => (req, _res, next) => {
      req.files = entries.map((entry) => {
        const filePath = realPath.join(tmpDir, entry.storedName);
        realFs.writeFileSync(filePath, entry.bytes);
        return {
          originalname: entry.originalName,
          mimetype: entry.mimetype,
          filename: entry.storedName,
          path: filePath,
          size: entry.bytes.length,
        };
      });
      // The real multer normally parses the multipart fields; with the stub
      // middleware the route would see an empty body.
      req.body = req.body || {};
      req.body.chatId = req.body.chatId || CHAT_ID;
      req.body.username = req.body.username || "alice";
      req.body.uploadType = req.body.uploadType || "media";
      next();
    },
  };
}

const CHAT_ID = "c0c0c0c0-d1d1-4e2e-af3f-060606060606";
const ALICE_ID = "a0a0a0a0-b1b1-4c2c-8d3d-e4e4e4e4e4e4";

function buildApp({ tmpDir, entries, getUploadKindReturn, createMessageFilesMock }) {
  const userStore = makeUserStore([
    {
      id: ALICE_ID,
      username: "alice",
      password_hash: "hash",
      nickname: "Alice",
      avatar_url: null,
      color: "#10b981",
      status: "online",
      role: "user",
      banned: false,
    },
  ]);

  const appObj = makeApp({
    userStore,
    settings: { FILE_UPLOAD: true, FILE_UPLOAD_TRANSCODE_VIDEOS: false },
    deps: {
      emitChatEvent: () => {},
      fs: realFs,
      path: realPath,
      uploadRootDir: tmpDir,
      storageProcessingMode: "sync",
      MESSAGE_FILE_LIMITS: {
        maxFiles: 10,
        maxFileSizeBytes: 100 * 1024 * 1024,
        maxTotalBytes: 100 * 1024 * 1024,
      },
      findChatById: () => ({ id: CHAT_ID, type: "group", name: "Test" }),
      findUserByUsername: (u) => userStore.findUserByUsername(u),
      isMember: () => true,
      createOrReuseMessage: () => ({
        id: "d0d0d0d0-e1e1-4f2f-b040-171717171717",
        deduped: false,
      }),
      createMessageFiles: createMessageFilesMock,
      listMessageFilesByMessageIds: () => [],
      hydrateMissingVideoMetadata: (rows) => Promise.resolve(rows || []),
      isVideoFileProcessing: () => false,
      probeVideoMetadata: async () => ({
        widthPx: null,
        heightPx: null,
        durationSeconds: null,
      }),
      enqueueVideoTranscodeJob: () => {},
      computeExpiryIso: () => null,
      inferMimeFromFilename: () => "image/png",
      decodeOriginalFilename: (f) => f,
      isDangerousUploadFile: () => false,
      hasEnoughFreeDiskSpace: () => true,
      sanitizePositiveInt: (v) => v || null,
      sanitizeDurationSeconds: (v) => v || null,
      parseUploadFileMetadata: () => ({}),
      getUploadKind: () => getUploadKindReturn,
      uploadFiles: makeUploadMiddleware(tmpDir, entries),
      listChatMembers: () => [],
      listMutedUserIdsForChat: () => [],
      removeUploadedFiles: () => {},
    },
  });

  appObj.sessionStore.createSession(ALICE_ID, "img-compress-token");
  return appObj;
}

d("POST /api/messages/upload — server-side image compression", () => {
  let tmpDir;
  let bigPng;
  let createMessageFilesMock;

  beforeEach(async () => {
    tmpDir = realFs.mkdtempSync(realPath.join(os.tmpdir(), "sb-img-compress-"));
    bigPng = await buildLargePng();
    createMessageFilesMock = vi.fn().mockReturnValue([]);
  });

  afterEach(() => {
    realFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("shrinks a large chat-media PNG and records the new mime/size", async () => {
    const storedName = "1730000000-aaaaaaaaaaaaaaaa.png";
    const appObj = buildApp({
      tmpDir,
      entries: [
        {
          storedName,
          bytes: bigPng,
          originalName: "photo.png",
          mimetype: "image/png",
        },
      ],
      getUploadKindReturn: "media",
      createMessageFilesMock,
    });

    const res = await request(appObj.app)
      .post("/api/messages/upload")
      .set("Cookie", ["sid=img-compress-token"])
      .field("chatId", CHAT_ID)
      .field("username", "alice")
      .field("uploadType", "media");

    expect(res.status).toBe(200);

    expect(createMessageFilesMock).toHaveBeenCalledTimes(1);
    const filesArg = createMessageFilesMock.mock.calls[0][1];
    expect(filesArg).toHaveLength(1);
    expect(filesArg[0].mimeType).toBe("image/jpeg");
    expect(filesArg[0].sizeBytes).toBeLessThan(bigPng.length);
    expect(filesArg[0].storedName.endsWith(".jpg")).toBe(true);
    expect(filesArg[0].widthPx).toBe(1600);
    expect(filesArg[0].heightPx).toBe(1200);

    // The old PNG must be gone; the JPEG must be on disk in its place.
    expect(realFs.existsSync(realPath.join(tmpDir, storedName))).toBe(false);
    const onDisk = realFs.readFileSync(
      realPath.join(tmpDir, filesArg[0].storedName),
    );
    expect(onDisk.length).toBe(filesArg[0].sizeBytes);
    expect(onDisk[0]).toBe(0xff); // JPEG magic
  });

  test("leaves documents byte-identical", async () => {
    const storedName = "1730000000-bbbbbbbbbbbbbbbb.png";
    const appObj = buildApp({
      tmpDir,
      entries: [
        {
          storedName,
          bytes: bigPng,
          originalName: "scan.png",
          mimetype: "image/png",
        },
      ],
      getUploadKindReturn: "document",
      createMessageFilesMock,
    });

    const res = await request(appObj.app)
      .post("/api/messages/upload")
      .set("Cookie", ["sid=img-compress-token"])
      .field("chatId", CHAT_ID)
      .field("username", "alice")
      .field("uploadType", "document");

    expect(res.status).toBe(200);
    expect(createMessageFilesMock).toHaveBeenCalledTimes(1);
    const filesArg = createMessageFilesMock.mock.calls[0][1];
    expect(filesArg[0].mimeType).toBe("image/png");
    expect(filesArg[0].sizeBytes).toBe(bigPng.length);
    expect(filesArg[0].storedName).toBe(storedName);

    const onDisk = realFs.readFileSync(realPath.join(tmpDir, storedName));
    expect(onDisk.equals(bigPng)).toBe(true);
  });

  test("keeps the original bytes when IMAGE_COMPRESS is disabled", async () => {
    const storedName = "1730000000-cccccccccccccccc.png";
    const previous = process.env.IMAGE_COMPRESS;
    process.env.IMAGE_COMPRESS = "0";
    try {
      const appObj = buildApp({
        tmpDir,
        entries: [
          {
            storedName,
            bytes: bigPng,
            originalName: "photo.png",
            mimetype: "image/png",
          },
        ],
        getUploadKindReturn: "media",
        createMessageFilesMock,
      });

      const res = await request(appObj.app)
        .post("/api/messages/upload")
        .set("Cookie", ["sid=img-compress-token"])
        .field("chatId", CHAT_ID)
        .field("username", "alice")
        .field("uploadType", "media");

      expect(res.status).toBe(200);
      const filesArg = createMessageFilesMock.mock.calls[0][1];
      expect(filesArg[0].mimeType).toBe("image/png");
      expect(filesArg[0].sizeBytes).toBe(bigPng.length);
      expect(realFs.readFileSync(realPath.join(tmpDir, storedName)).equals(bigPng)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.IMAGE_COMPRESS;
      else process.env.IMAGE_COMPRESS = previous;
    }
  });
});
