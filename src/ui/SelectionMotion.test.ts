import { expect, it } from "vitest";
import { isNearbyFrame, placeHighlight, rowFrame } from "./SelectionMotion";

it("keeps a highlight under a nested row when the host scrolls or the window moves", () => {
  const host = {
    clientLeft: 1, clientTop: 1, scrollLeft: 4, scrollTop: 58,
    getBoundingClientRect: () => ({ left: 22, top: 112, width: 270, height: 140 }),
  };
  const row = { getBoundingClientRect: () => ({ left: 38, top: 122.5, width: 219.5, height: 34 }) };
  const frame = () => rowFrame(host, row);
  expect(frame()).toEqual({ x: 19, y: 67.5, width: 219.5, height: 34 });
  host.scrollTop += 20;
  host.getBoundingClientRect = () => ({ left: 42, top: 102, width: 270, height: 140 });
  row.getBoundingClientRect = () => ({ left: 58, top: 92.5, width: 219.5, height: 34 });
  expect(frame()).toEqual({ x: 19, y: 67.5, width: 219.5, height: 34 });
});

it("glides between nearby rows in vertical lists and horizontal tab strips, but jumps across distant areas", () => {
  const tabA = { x: 4, y: 4, width: 88, height: 28 };
  const tabB = { x: 96, y: 4, width: 92, height: 28 };
  const farRow = { x: 4, y: 360, width: 220, height: 32 };
  expect(isNearbyFrame(tabA, tabB)).toBe(true);
  expect(isNearbyFrame(tabA, farRow)).toBe(false);
  expect(isNearbyFrame(null, tabA)).toBe(false);
});

it("places Git menu highlights without rounding away fractional row offsets", () => {
  const layer = { dataset: {}, style: {} } as HTMLElement;
  const frame = { x: 6, y: 29.75, width: 290.5, height: 30.75 };
  placeHighlight(layer, frame, true);
  expect(layer.dataset.slide).toBe("true");
  expect(layer.style.transform).toBe("translate3d(6px, 29.75px, 0)");
  expect(layer.style.height).toBe("30.75px");
  placeHighlight(layer, { ...frame, y: 0 }, false);
  expect(layer.dataset.slide).toBe("false");
  expect(layer.style.transform).toBe("translate3d(6px, 0px, 0)");
});
