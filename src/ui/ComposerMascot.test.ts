import { describe, expect, it } from "vitest";
import { baseMascotBounds, resolveMascotSurroundings } from "./ComposerMascot";

describe("resolveMascotSurroundings", () => {
  const width = 712;
  const half = 24;
  const base = baseMascotBounds(width);

  it("keeps the mascot on the composer rim when nothing sits above it", () => {
    expect(resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [],
    })).toEqual({ lift: 0, duck: false, ...base });
  });

  it("keeps the mascot on the rim when a narrow background task pill stays to the left", () => {
    const layout = resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [{ rect: { top: -36, bottom: -8, left: 0, right: 210 }, perchable: true }],
    });
    expect(layout).toEqual({ lift: 0, duck: false, ...base });
  });

  it("keeps the mascot to the right of a medium background task pill without overlapping it", () => {
    const layout = resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [{ rect: { top: -36, bottom: -8, left: 0, right: 480 }, perchable: true }],
    });
    expect(layout.lift).toBe(0);
    expect(layout.duck).toBe(false);
    expect(layout.min).toBe(512);
    expect(layout.max).toBe(base.max);
    expect(layout.home).toBe(base.home);
  });

  it("perches the mascot on top of a wide background task pill instead of ducking behind it", () => {
    const layout = resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [{ rect: { top: -36, bottom: -8, left: 0, right: width }, perchable: true }],
    });
    expect(layout).toEqual({ lift: 36, duck: false, ...base });
  });

  it("clamps horizontal footing inside an almost-full-width perchable pill", () => {
    const layout = resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [{ rect: { top: -36, bottom: -8, left: 0, right: 640 }, perchable: true }],
    });
    expect(layout.lift).toBe(36);
    expect(layout.duck).toBe(false);
    expect(layout.min).toBe(base.min);
    expect(layout.max).toBe(610);
    expect(layout.home).toBe(610);
  });

  it("keeps the mascot clear to the right of an open background task popover", () => {
    const layout = resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [{ rect: { top: -36, bottom: -8, left: 0, right: width }, perchable: true }],
      popovers: [{ top: -220, bottom: -42, left: 0, right: 440 }],
    });
    expect(layout.lift).toBe(36);
    expect(layout.duck).toBe(false);
    expect(layout.min).toBe(472);
    expect(layout.max).toBe(base.max);
  });

  it("ducks when a wide background task pill stacks above an inner composer strip beyond MAX_LIFT", () => {
    const layout = resolveMascotSurroundings({
      width,
      half,
      innerLift: 40,
      outerObstacles: [{ rect: { top: -76, bottom: -48, left: 0, right: width }, perchable: true }],
    });
    expect(layout).toEqual({ lift: 0, duck: true, ...base });
  });

  it("stays perched on an inner strip when a narrow background task pill sits to the left", () => {
    const layout = resolveMascotSurroundings({
      width,
      half,
      innerLift: 40,
      outerObstacles: [{ rect: { top: -76, bottom: -48, left: 0, right: 210 }, perchable: true }],
    });
    expect(layout).toEqual({ lift: 40, duck: false, ...base });
  });

  it("ducks for tall or non-perchable outer cards like PermissionDock and AuthCard", () => {
    const card = resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [{ rect: { top: -120, bottom: -10, left: 0, right: width }, perchable: false }],
    });
    expect(card).toEqual({ lift: 0, duck: true, ...base });

    const textNotice = resolveMascotSurroundings({
      width,
      half,
      innerLift: 0,
      outerObstacles: [{ rect: { top: -30, bottom: -8, left: 0, right: width }, perchable: false }],
    });
    expect(textNotice).toEqual({ lift: 0, duck: true, ...base });
  });
});
