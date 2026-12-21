import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppUpdateInfo } from "./bridge/types";

const checkAppUpdate = vi.fn<() => Promise<AppUpdateInfo | null>>();
const installAppUpdate = vi.fn<(version: string, progress: (percent: number) => void) => Promise<void>>();

vi.mock("./bridge", () => ({
  bridge: {
    checkAppUpdate: () => checkAppUpdate(),
    installAppUpdate: (version: string, progress: (percent: number) => void) =>
      installAppUpdate(version, progress),
  },
}));

import { useAppUpdate } from "./app-update";

describe("useAppUpdate", () => {
  beforeEach(() => {
    checkAppUpdate.mockReset();
    installAppUpdate.mockReset();
    useAppUpdate.setState({
      phase: "idle",
      version: "",
      percent: 0,
      dismissed: "",
      checking: false,
    });
  });

  it("discovers an update, streams install progress, and marks installed", async () => {
    checkAppUpdate.mockResolvedValueOnce({ version: "0.2.0", installed: false });
    await useAppUpdate.getState().check();
    expect(useAppUpdate.getState()).toMatchObject({
      phase: "available",
      version: "0.2.0",
      checking: false,
    });

    const seen: number[] = [];
    installAppUpdate.mockImplementationOnce(async (version, progress) => {
      expect(version).toBe("0.2.0");
      progress(25);
      seen.push(useAppUpdate.getState().percent);
      progress(80);
      seen.push(useAppUpdate.getState().percent);
    });

    await useAppUpdate.getState().install();
    expect(seen).toEqual([25, 80]);
    expect(useAppUpdate.getState()).toMatchObject({
      phase: "installed",
      version: "0.2.0",
    });
  });

  it("handles install failures and allows retrying the same version", async () => {
    useAppUpdate.setState({ phase: "available", version: "0.2.0" });
    installAppUpdate.mockRejectedValueOnce(new Error("network"));
    await useAppUpdate.getState().install();
    expect(useAppUpdate.getState()).toMatchObject({ phase: "failed", version: "0.2.0" });

    // Background recheck offline stays quiet and keeps retry available.
    checkAppUpdate.mockRejectedValueOnce(new Error("offline"));
    await useAppUpdate.getState().check();
    expect(useAppUpdate.getState()).toMatchObject({ phase: "failed", version: "0.2.0" });

    installAppUpdate.mockResolvedValueOnce(undefined);
    await useAppUpdate.getState().install();
    expect(useAppUpdate.getState()).toMatchObject({ phase: "installed", version: "0.2.0" });
  });

  it("keeps dismissed versions hidden until a newer release arrives", async () => {
    useAppUpdate.setState({ phase: "available", version: "0.2.0" });
    useAppUpdate.getState().dismiss();
    expect(useAppUpdate.getState()).toMatchObject({
      phase: "idle",
      version: "",
      dismissed: "0.2.0",
    });

    checkAppUpdate.mockResolvedValueOnce({ version: "0.2.0", installed: false });
    await useAppUpdate.getState().check();
    expect(useAppUpdate.getState().phase).toBe("idle");

    checkAppUpdate.mockResolvedValueOnce({ version: "0.2.1", installed: false });
    await useAppUpdate.getState().check();
    expect(useAppUpdate.getState()).toMatchObject({ phase: "available", version: "0.2.1" });
  });

  it("ignores dismiss while installing", () => {
    useAppUpdate.setState({ phase: "installing", version: "0.2.0", percent: 40 });
    useAppUpdate.getState().dismiss();
    expect(useAppUpdate.getState()).toMatchObject({ phase: "installing", version: "0.2.0" });
  });
});
