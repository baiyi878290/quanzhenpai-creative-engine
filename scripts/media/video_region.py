"""本地视频区域处理：主体消除 / 元素替换。

全部基于本机 OpenCV + NumPy + FFmpeg，不联网、不需要模型文件。
用法示例：
  python video_region.py --action remove  --in a.mp4 --out b.mp4 --x 10 --y 10 --w 200 --h 150
  python video_region.py --action replace --in a.mp4 --image patch.png --out b.mp4 --x 10 --y 10 --w 200 --h 150

成功时 stdout 输出 {"ok":true,"action":"...","frames":N,"width":W,"height":H,"fps":F}；
失败输出到 stderr 并以非零码退出。
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

import cv2
import numpy as np


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser()
    p.add_argument("--action", required=True, choices=["remove", "replace"])
    p.add_argument("--in", dest="src", required=True)
    p.add_argument("--out", dest="dst", required=True)
    p.add_argument("--x", type=int, required=True)
    p.add_argument("--y", type=int, required=True)
    p.add_argument("--w", type=int, required=True)
    p.add_argument("--h", type=int, required=True)
    p.add_argument("--image", default="")
    p.add_argument("--samples", type=int, default=25)
    p.add_argument("--feather", type=int, default=7)
    p.add_argument("--keep-static", type=int, default=14)
    return p.parse_args()


def clamp_region(args, width: int, height: int):
    x = max(0, min(width - 2, args.x))
    y = max(0, min(height - 2, args.y))
    w = max(4, min(width - x, args.w))
    h = max(4, min(height - y, args.h))
    return x, y, w, h


def feather_alpha(w: int, h: int, feather: int) -> np.ndarray:
    """矩形内部为 1、边界按羽化宽度渐隐的 alpha，避免替换后出现硬边"""
    alpha = np.ones((h, w), dtype=np.float32)
    f = max(0, min(feather, min(w, h) // 2 - 1))
    if f <= 0:
        return alpha
    ramp = np.linspace(0.0, 1.0, f + 1, dtype=np.float32)[1:]
    alpha[:f, :] *= ramp[:, None]
    alpha[-f:, :] *= ramp[::-1][:, None]
    alpha[:, :f] *= ramp[None, :]
    alpha[:, -f:] *= ramp[::-1][None, :]
    return alpha


def background_of(cap, x, y, w, h, samples: int, total: int) -> np.ndarray:
    """按时间取均匀采样帧，对区域做逐像素中值，得到近似背景（运动主体不会长期占同一像素）"""
    step = max(1, total // max(2, samples))
    frames = []
    index = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break
        if index % step == 0:
            frames.append(frame[y:y + h, x:x + w].astype(np.float32))
            if len(frames) >= samples:
                break
        index += 1
    cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
    if not frames:
        raise ValueError("没有取到可用的采样帧")
    return np.median(np.stack(frames, axis=0), axis=0).astype(np.float32)


def main() -> int:
    args = parse_args()
    if not os.path.isfile(args.src):
        raise ValueError(f"源视频不存在：{args.src}")
    if args.action == "replace":
        if not args.image or not os.path.isfile(args.image):
            raise ValueError("元素替换需要一张可读的替换图片")
    tmp_dir = tempfile.mkdtemp(prefix="vid-region-")
    try:
        cap = cv2.VideoCapture(args.src)
        if not cap.isOpened():
            raise ValueError(f"无法打开视频：{args.src}")
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
        fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) or 0
        x, y, w, h = clamp_region(args, width, height)

        patch = None
        if args.action == "replace":
            raw = np.fromfile(args.image, dtype=np.uint8)
            patch = cv2.imdecode(raw, cv2.IMREAD_COLOR)
            if patch is None:
                raise ValueError(f"无法读取替换图片：{args.image}")
            patch = cv2.resize(patch, (w, h), interpolation=cv2.INTER_AREA).astype(np.float32)

        bg = background_of(cap, x, y, w, h, max(2, args.samples), total) if args.action == "remove" else None
        alpha = feather_alpha(w, h, args.feather)[:, :, None]

        index = 0
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            work = frame.astype(np.float32)
            roi = work[y:y + h, x:x + w]
            if args.action == "remove":
                # 与背景差异大的像素才替换，静止背景保持原始细节，避免整块发糊
                diff = np.abs(roi - bg).mean(axis=2)
                mask = (diff > max(0, args.keep_static)).astype(np.float32)[:, :, None]
                blended = roi * (1 - mask * alpha) + bg * (mask * alpha)
            else:
                blended = roi * (1 - alpha) + patch * alpha
            work[y:y + h, x:x + w] = blended
            out_path = os.path.join(tmp_dir, f"{index:06d}.png")
            cv2.imwrite(out_path, np.clip(work, 0, 255).astype(np.uint8))
            index += 1
        cap.release()
        if index == 0:
            raise ValueError("视频里没有可处理的帧")

        cmd = [
            "ffmpeg", "-y", "-framerate", f"{fps:.6f}",
            "-i", os.path.join(tmp_dir, "%06d.png"),
            "-i", args.src,
            "-map", "0:v:0", "-map", "1:a?",
            "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-movflags", "+faststart",
            args.dst,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if proc.returncode != 0 or not os.path.isfile(args.dst):
            raise ValueError("FFmpeg 合成失败：" + (proc.stderr or "")[-400:])
        print(json.dumps({
            "ok": True,
            "action": args.action,
            "frames": index,
            "width": width,
            "height": height,
            "fps": round(float(fps), 3),
            "region": {"x": x, "y": y, "w": w, "h": h},
        }, ensure_ascii=False))
        return 0
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # 统一把失败原文交给主进程，便于回写到状态区
        print(str(exc), file=sys.stderr)
        sys.exit(1)
