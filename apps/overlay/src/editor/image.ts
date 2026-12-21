/**
 * 位图素材上传 → 内嵌资源串（主题编辑器的「立绘 / 背景图」通道）
 *
 * 素材以 `theme.ts` 的内嵌资源形制写进主题（`isValidThemeAsset` 同一套判据）：
 * - 原图本身已在单张上限内就原样收下（GIF 动图不被重编码成静帧）；
 * - 超限时用 canvas 等比缩到上限内（先 WebP，浏览器不支持编码时回落 PNG）；
 *   多档尺寸逐次试，找到第一份合法资源即停。
 * 上限用 `THEME_ASSET_MAX_CHARS`（与网关校验同一枚常量），不写第二处数字。
 */
import {
  THEME_ASSET_MAX_CHARS,
  THEME_ASSET_PREFIX,
  isValidThemeAsset,
} from "@soforge/live-layout-shared/theme";

export const THEME_UPLOAD_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

/** 压缩档位：从 720 起逐档降，最后一档 40px（应能压进上限） */
export const ASSET_MAX_DIMS = [720, 540, 400, 300, 220, 160, 120, 88, 64, 40] as const;

export interface AssetResult {
  ok: boolean;
  asset?: string;
  message?: string;
}

export function isThemeUploadType(type: string): boolean {
  return (THEME_UPLOAD_TYPES as readonly string[]).includes(type);
}

/** 等比缩到最长边 ≤ maxDim（只缩不放；纯函数，测试直接调） */
export function fitWithin(
  width: number,
  height: number,
  maxDim: number,
): { width: number; height: number } {
  if (!(width > 0) || !(height > 0) || !(maxDim > 0)) return { width: 0, height: 0 };
  const scale = Math.min(1, maxDim / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === "string" ? reader.result : "");
    };
    reader.onerror = () => {
      reject(new Error("读取图片失败"));
    };
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      resolve(img);
    };
    img.onerror = () => {
      reject(new Error("图片无法解码"));
    };
    img.src = src;
  });
}

function encode(img: HTMLImageElement, maxDim: number, quality: number): string {
  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  const size = fitWithin(srcW, srcH, maxDim);
  if (size.width === 0 || size.height === 0) return "";
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.drawImage(img, 0, 0, size.width, size.height);
  const webp = canvas.toDataURL("image/webp", quality);
  if (webp.startsWith(`${THEME_ASSET_PREFIX}webp;base64,`)) return webp;
  return canvas.toDataURL("image/png");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "处理图片失败";
}

export async function fileToThemeAsset(file: File): Promise<AssetResult> {
  if (!isThemeUploadType(file.type)) {
    return { ok: false, message: "只支持 PNG / JPEG / WebP / GIF 位图素材" };
  }
  let raw = "";
  try {
    raw = await readAsDataUrl(file);
  } catch (err) {
    return { ok: false, message: errorText(err) };
  }
  if (isValidThemeAsset(raw)) return { ok: true, asset: raw };
  let img: HTMLImageElement;
  try {
    img = await loadImage(raw);
  } catch (err) {
    return { ok: false, message: errorText(err) };
  }
  for (const maxDim of ASSET_MAX_DIMS) {
    for (const quality of [0.9, 0.75]) {
      const encoded = encode(img, maxDim, quality);
      if (isValidThemeAsset(encoded)) return { ok: true, asset: encoded };
    }
  }
  return {
    ok: false,
    message: `图片过大：压缩后仍超过单张上限（${THEME_ASSET_MAX_CHARS} 字符），请换一张更小的图`,
  };
}
