import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDropHint } from "./FileDropHint";
import { bindFileDrag, fileDropHandler, hasFileDragPayload } from "./file-drag";

afterEach(() => vi.unstubAllGlobals());

describe("file drop feedback", () => {
  it.each([
    [true, true, "松开以上传文件或图片"],
    [true, false, "松开以上传文件"],
    [false, true, "松开以上传图片"],
    [false, false, "此运行环境不支持附件"],
  ] as const)("describes the available capabilities (files %s, images %s)", (supportsFiles, supportsImages, label) => {
    const props = { supportsFiles, supportsImages };
    expect(renderToStaticMarkup(createElement(FileDropHint, { ...props, active: true }))).toContain(label);
    expect(renderToStaticMarkup(createElement(FileDropHint, { ...props, active: false }))).toBe("");
  });

  it("supports array-like types and files that only become visible on drop", () => {
    expect(hasFileDragPayload({ types: { 0: "Files", length: 1 } })).toBe(true);
    expect(hasFileDragPayload({ files: { length: 1 } })).toBe(true);
    expect(hasFileDragPayload({ types: ["text/plain"] })).toBe(false);
  });

  it("keeps the hint across child elements and clears it on drop, leave or cancellation", () => {
    const host = new EventTarget();
    vi.stubGlobal("window", host);
    vi.stubGlobal("document", new EventTarget());
    const target = vi.fn(() => true);
    const cleanup = bindFileDrag(target);
    const dispatch = (type: string, types: string[] = ["Files"]) => {
      const event = Object.assign(new Event(type, { cancelable: true }), { dataTransfer: { types } });
      host.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(dispatch("dragenter", ["text/plain"])).toBe(false);
    expect(dispatch("drop", ["text/plain"])).toBe(false);
    expect(target).not.toHaveBeenCalled();
    expect(dispatch("dragenter")).toBe(true);
    dispatch("dragenter");
    dispatch("dragleave", []);
    expect(target).toHaveBeenLastCalledWith(host);
    expect(dispatch("drop")).toBe(true);
    expect(target).toHaveBeenLastCalledWith(null);
    for (const end of ["dragleave", "dragend", "blur"]) {
      dispatch("dragenter");
      dispatch(end, []);
      expect(target).toHaveBeenLastCalledWith(null);
    }
    cleanup();
    expect(dispatch("dragover")).toBe(false);
  });

  it("attaches a nested drop once and leaves internal text drags alone", () => {
    const attach = vi.fn();
    const receive = fileDropHandler(attach);
    const event = { preventDefault: vi.fn(), stopPropagation: vi.fn(), dataTransfer: { files: [] as string[] } };
    receive(event as unknown as Parameters<typeof receive>[0]);
    expect(event.preventDefault).not.toHaveBeenCalled();
    event.dataTransfer.files.push("example.txt");
    receive(event as unknown as Parameters<typeof receive>[0]);
    expect(event.stopPropagation).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledWith(event.dataTransfer.files);
  });
});
