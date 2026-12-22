import { afterEach, describe, expect, it, vi } from "vitest";

const { registerMediaFileMock } = vi.hoisted(() => ({
  registerMediaFileMock: vi.fn(),
}));

vi.mock("../bridge", () => ({
  bridge: {
    registerMediaFile: registerMediaFileMock,
  },
}));

import {
  resetResolvedVideoUrlCacheForTests,
  resolveVideoUrlForPath,
  videoFrameSrc,
} from "./MediaPreview";

afterEach(() => {
  resetResolvedVideoUrlCacheForTests();
  registerMediaFileMock.mockReset();
});

describe("videoFrameSrc", () => {
  it("appends a first-frame time fragment when missing", () => {
    expect(videoFrameSrc("helm-media://localhost/abc123")).toBe(
      "helm-media://localhost/abc123#t=0.001",
    );
    expect(videoFrameSrc("blob:http://localhost:1420/id-1")).toBe(
      "blob:http://localhost:1420/id-1#t=0.001",
    );
  });

  it("preserves existing URL fragments and handles empty URLs", () => {
    expect(videoFrameSrc("helm-media://localhost/abc123#t=1.5")).toBe(
      "helm-media://localhost/abc123#t=1.5",
    );
    expect(videoFrameSrc("")).toBe("");
  });
});

describe("resolveVideoUrlForPath", () => {
  it("registers video paths once and caches the resolved URL", async () => {
    registerMediaFileMock.mockResolvedValue({
      url: "helm-media://localhost/token-1",
      mediaType: "video/mp4",
      size: 4096,
      name: "clip.mp4",
    });

    const [first, second] = await Promise.all([
      resolveVideoUrlForPath("/path/to/workspace/clip.mp4"),
      resolveVideoUrlForPath("/path/to/workspace/clip.mp4"),
    ]);

    expect(first).toBe("helm-media://localhost/token-1");
    expect(second).toBe("helm-media://localhost/token-1");
    expect(registerMediaFileMock).toHaveBeenCalledTimes(1);
  });

  it("evicts failed lookups so subsequent retries can succeed", async () => {
    registerMediaFileMock
      .mockRejectedValueOnce(new Error("temporary error"))
      .mockResolvedValueOnce({
        url: "helm-media://localhost/token-2",
        mediaType: "video/quicktime",
        size: 8192,
        name: "clip.mov",
      });

    expect(await resolveVideoUrlForPath("/path/to/workspace/clip.mov")).toBeNull();
    expect(await resolveVideoUrlForPath("/path/to/workspace/clip.mov")).toBe(
      "helm-media://localhost/token-2",
    );
    expect(registerMediaFileMock).toHaveBeenCalledTimes(2);
  });
});
