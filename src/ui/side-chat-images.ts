import { bridge } from "../bridge";
import type { FileMeta, ProjectFileImage } from "../bridge/types";
import { attachmentDisplayLabel, type AttachmentItem } from "../chat/composer-model";
import { msg } from "../locale";
import { isImageFile, readImageAttachment } from "./image-files";
import type { MediaPreviewItem } from "./MediaPreview";

type ToastFn = (text: string, level?: "info" | "warn" | "error") => void;

export interface SideChatImageReadResult {
  images: AttachmentItem[];
  skippedCount: number;
  errors: string[];
}

export interface SideChatBrowserImageReadResult {
  images: AttachmentItem[];
  rejectedCount: number;
  failedNames: string[];
}

function makeSideImageId(): string {
  return `img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function fileNameFromPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return String(error);
}

export function hasSideChatSendContent(
  draft: string,
  quotesLength: number,
  attachmentsLength: number,
): boolean {
  return Boolean(draft.trim() || quotesLength > 0 || attachmentsLength > 0);
}

export function buildSideChatDraftMediaItems(
  attachments: readonly AttachmentItem[],
): MediaPreviewItem[] {
  return attachments
    .filter((att) => att.kind === "image" && Boolean(att.data && att.mediaType))
    .map((att) => ({
      id: att.id,
      kind: "image" as const,
      label: attachmentDisplayLabel(att),
      name: att.name,
      path: att.path,
      size: att.size,
      index: att.index,
      mediaType: att.mediaType,
      data: att.data,
    }));
}

export async function readSideChatImagePaths(
  paths: readonly string[],
  deps: {
    inspectFile?: (path: string) => Promise<FileMeta>;
    readImageFile?: (path: string) => Promise<ProjectFileImage>;
  } = {},
): Promise<SideChatImageReadResult> {
  const inspectFile = deps.inspectFile ?? bridge.inspectFile;
  const readImageFile = deps.readImageFile ?? bridge.readImageFile;
  const images: AttachmentItem[] = [];
  let skippedCount = 0;
  const errors: string[] = [];

  for (const path of paths) {
    let meta: FileMeta | null = null;
    try {
      meta = await inspectFile(path);
    } catch {
      // Fall back to direct image reading when metadata inspection is unavailable.
    }

    if (meta && !meta.isImage) {
      skippedCount += 1;
      continue;
    }

    try {
      const img = await readImageFile(path);
      if (!img?.data) {
        skippedCount += 1;
        continue;
      }
      images.push({
        id: makeSideImageId(),
        kind: "image",
        index: 1,
        name: img.name || meta?.name || fileNameFromPath(path),
        path: meta?.path || path,
        ...(meta?.size !== undefined ? { size: meta.size } : {}),
        mediaType: img.mediaType || meta?.mediaType || "image/png",
        data: img.data,
      });
    } catch (error) {
      if (meta?.isImage) {
        errors.push(errorMessageOf(error));
      } else {
        skippedCount += 1;
      }
    }
  }

  return { images, skippedCount, errors };
}

export async function readSideChatBrowserImages(
  files: Iterable<File>,
  readAttachment: (file: File) => Promise<AttachmentItem> = readImageAttachment,
): Promise<SideChatBrowserImageReadResult> {
  const images: AttachmentItem[] = [];
  let rejectedCount = 0;
  const failedNames: string[] = [];

  for (const file of files) {
    if (!isImageFile(file)) {
      rejectedCount += 1;
      continue;
    }
    try {
      const att = await readAttachment(file);
      if (!att.data) {
        failedNames.push(file.name || msg("图片"));
        continue;
      }
      images.push(att);
    } catch {
      failedNames.push(file.name || msg("图片"));
    }
  }

  return { images, rejectedCount, failedNames };
}

function reportSideChatImageIssues(params: {
  addedCount: number;
  skippedCount: number;
  errors: readonly string[];
  failedNames: readonly string[];
  onToast: ToastFn;
}): void {
  const { addedCount, skippedCount, errors, failedNames, onToast } = params;
  if (errors.length > 0) {
    onToast(msg("无法添加附件：{message}", { message: errors[0] }), "error");
    return;
  }
  if (failedNames.length > 0) {
    onToast(msg("无法读取图片：{name}", { name: failedNames[0] }), "error");
    return;
  }
  if (skippedCount > 0) {
    onToast(
      addedCount > 0
        ? msg("已跳过非图片或无法读取的文件")
        : msg("侧边聊天仅支持添加图片文件"),
      "warn",
    );
  }
}

export async function attachSideChatImagePaths(params: {
  paths: readonly string[];
  supportsImages: boolean;
  onAdd: (images: AttachmentItem[]) => void;
  onToast: ToastFn;
  inspectFile?: (path: string) => Promise<FileMeta>;
  readImageFile?: (path: string) => Promise<ProjectFileImage>;
}): Promise<void> {
  const { paths, supportsImages, onAdd, onToast, inspectFile, readImageFile } = params;
  if (paths.length === 0) return;
  if (!supportsImages) {
    onToast(msg("此运行环境不支持图片"), "warn");
    return;
  }
  const result = await readSideChatImagePaths(paths, { inspectFile, readImageFile });
  if (result.images.length > 0) {
    onAdd(result.images);
  }
  reportSideChatImageIssues({
    addedCount: result.images.length,
    skippedCount: result.skippedCount,
    errors: result.errors,
    failedNames: [],
    onToast,
  });
}

export async function attachSideChatBrowserFiles(params: {
  files: FileList | File[];
  supportsImages: boolean;
  onAdd: (images: AttachmentItem[]) => void;
  onToast: ToastFn;
  inspectFile?: (path: string) => Promise<FileMeta>;
  readImageFile?: (path: string) => Promise<ProjectFileImage>;
  readAttachment?: (file: File) => Promise<AttachmentItem>;
}): Promise<void> {
  const files = Array.from(params.files);
  if (files.length === 0) return;
  if (!params.supportsImages) {
    params.onToast(msg("此运行环境不支持图片"), "warn");
    return;
  }

  const nativePaths: string[] = [];
  const browserFiles: File[] = [];
  for (const file of files) {
    const nativePath = (file as File & { path?: string }).path;
    if (nativePath) nativePaths.push(nativePath);
    else browserFiles.push(file);
  }

  const added: AttachmentItem[] = [];
  let skippedCount = 0;
  const errors: string[] = [];
  const failedNames: string[] = [];

  if (nativePaths.length > 0) {
    const nativeResult = await readSideChatImagePaths(nativePaths, {
      inspectFile: params.inspectFile,
      readImageFile: params.readImageFile,
    });
    added.push(...nativeResult.images);
    skippedCount += nativeResult.skippedCount;
    errors.push(...nativeResult.errors);
  }

  if (browserFiles.length > 0) {
    const browserResult = await readSideChatBrowserImages(browserFiles, params.readAttachment);
    added.push(...browserResult.images);
    skippedCount += browserResult.rejectedCount;
    failedNames.push(...browserResult.failedNames);
  }

  if (added.length > 0) {
    params.onAdd(added);
  }
  reportSideChatImageIssues({
    addedCount: added.length,
    skippedCount,
    errors,
    failedNames,
    onToast: params.onToast,
  });
}
