"""本地图像处理：消除 / 抠图 / 扩图 / 白模参考 / 全景拼接。

全部基于本机 OpenCV + NumPy，不联网、不需要模型文件。
用法示例：
  python image_ops.py --action erase --in a.png --out b.png --x 10 --y 10 --w 80 --h 60
  python image_ops.py --action cutout --in a.png --out b.png
  python image_ops.py --action outpaint --in a.png --out b.png --pad 128 --mode replicate
  python image_ops.py --action whitemodel --in a.png --out b.png
  python image_ops.py --action panorama --in a.png --in b.png --out c.png --mode stitch
成功时 stdout 输出 {"ok":true,"width":W,"height":H}；失败输出到 stderr 并以非零码退出。
"""

import argparse
import json
import sys

import cv2
import numpy as np


def read_image(path: str) -> np.ndarray:
    data = np.fromfile(path, dtype=np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError(f"无法读取图片：{path}")
    return img


def write_image(path: str, img: np.ndarray) -> None:
    ext = ".png"
    ok, buf = cv2.imencode(ext, img)
    if not ok:
        raise ValueError("图片编码失败")
    buf.tofile(path)


def erase(img: np.ndarray, args: argparse.Namespace) -> np.ndarray:
    height, width = img.shape[:2]
    x = max(0, min(width - 2, args.x))
    y = max(0, min(height - 2, args.y))
    w = max(2, min(width - x, args.w))
    h = max(2, min(height - y, args.h))
    mask = np.zeros((height, width), dtype=np.uint8)
    mask[y : y + h, x : x + w] = 255
    # 结构纹理保留更好：TELEA 对小区域消除稳定
    return cv2.inpaint(img, mask, 5, cv2.INPAINT_TELEA)


def cutout(img: np.ndarray) -> np.ndarray:
    height, width = img.shape[:2]
    if min(height, width) < 16:
        raise ValueError("图片过小，无法抠图")
    inset_x = max(2, int(width * 0.04))
    inset_y = max(2, int(height * 0.04))
    rect = (inset_x, inset_y, width - inset_x * 2, height - inset_y * 2)
    mask = np.zeros((height, width), dtype=np.uint8)
    bgd = np.zeros((1, 65), dtype=np.float64)
    fgd = np.zeros((1, 65), dtype=np.float64)
    cv2.grabCut(img, mask, rect, bgd, fgd, 5, cv2.GC_INIT_WITH_RECT)
    fg = np.where((mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
    kernel = np.ones((3, 3), dtype=np.uint8)
    fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, kernel)
    fg = cv2.morphologyEx(fg, cv2.MORPH_CLOSE, kernel)
    fg = cv2.GaussianBlur(fg, (3, 3), 0)
    b, g, r = cv2.split(img)
    return cv2.merge([b, g, r, fg])


def outpaint(img: np.ndarray, pad: int, mode: str) -> np.ndarray:
    border = cv2.BORDER_REPLICATE if mode == "replicate" else cv2.BORDER_REFLECT_101
    out = cv2.copyMakeBorder(img, pad, pad, pad, pad, border)
    # 边缘轻微羽化，降低接缝突兀感
    blur = cv2.GaussianBlur(out, (0, 0), 6)
    mask = np.zeros(out.shape[:2], dtype=np.float32)
    mask[: pad // 2, :] = 1
    mask[-pad // 2 :, :] = 1
    mask[:, : pad // 2] = 1
    mask[:, -pad // 2 :] = 1
    mask = cv2.GaussianBlur(mask, (0, 0), pad / 3)[..., None]
    return (out * (1 - mask * 0.6) + blur * (mask * 0.6)).astype(np.uint8)


def whitemodel(img: np.ndarray) -> np.ndarray:
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    smooth = cv2.bilateralFilter(gray, 9, 60, 60)
    clay = cv2.convertScaleAbs(smooth, alpha=1.18, beta=10)
    edges = cv2.Canny(smooth, 50, 130)
    edges = cv2.dilate(edges, np.ones((2, 2), dtype=np.uint8))
    clay = cv2.subtract(clay, (edges.astype(np.float32) * 0.55).astype(np.uint8))
    clay = cv2.equalizeHist(clay)
    return cv2.cvtColor(clay, cv2.COLOR_GRAY2BGR)


def panorama(images: list, mode: str) -> np.ndarray:
    if len(images) < 2:
        raise ValueError("全景拼接至少需要两张图片")
    if mode == "stitch":
        stitcher = cv2.Stitcher_create(cv2.Stitcher_SCANS)
        status, result = stitcher.stitch(images)
        if status == cv2.Stitcher_OK:
            return result
    # 顺序横向拼接：统一到最小高度，保持比例
    target_h = min(img.shape[0] for img in images)
    resized = []
    for img in images:
        scale = target_h / img.shape[0]
        resized.append(cv2.resize(img, (max(1, int(img.shape[1] * scale)), target_h)))
    return np.hstack(resized)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--action", required=True, choices=["erase", "cutout", "outpaint", "whitemodel", "panorama"])
    parser.add_argument("--in", dest="inputs", action="append", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--x", type=int, default=0)
    parser.add_argument("--y", type=int, default=0)
    parser.add_argument("--w", type=int, default=0)
    parser.add_argument("--h", type=int, default=0)
    parser.add_argument("--pad", type=int, default=128)
    parser.add_argument("--mode", default="replicate")
    args = parser.parse_args()

    images = [read_image(p) for p in args.inputs]
    if args.action == "erase":
        result = erase(images[0], args)
    elif args.action == "cutout":
        result = cutout(images[0])
    elif args.action == "outpaint":
        result = outpaint(images[0], max(1, min(1024, args.pad)), args.mode)
    elif args.action == "whitemodel":
        result = whitemodel(images[0])
    else:
        result = panorama(images, args.mode)
    write_image(args.out, result)
    print(json.dumps({"ok": True, "width": int(result.shape[1]), "height": int(result.shape[0])}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # noqa: BLE001
        print(str(err), file=sys.stderr, flush=True)
        sys.exit(1)
