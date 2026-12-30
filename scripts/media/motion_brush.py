"""本地运动笔刷：让图片的指定区域按方向与强度持续位移，生成短视频（cinemagraph 式局部运动）。

纯本机 OpenCV + NumPy + FFmpeg，不联网、不需要模型。
用法示例：
  python motion_brush.py --image a.png --out b.mp4 --x 80 --y 60 --w 240 --h 160 \
      --dx 1 --dy 0 --power 28 --duration 3 --fps 25

成功时 stdout 输出 {"ok":true,"frames":N,"width":W,"height":H,"fps":F,"duration":D}；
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
    p.add_argument("--image", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--x", type=int, required=True)
    p.add_argument("--y", type=int, required=True)
    p.add_argument("--w", type=int, required=True)
    p.add_argument("--h", type=int, required=True)
    p.add_argument("--dx", type=float, default=1.0)
    p.add_argument("--dy", type=float, default=0.0)
    p.add_argument("--power", type=float, default=28.0, help="每秒位移像素")
    p.add_argument("--duration", type=float, default=3.0)
    p.add_argument("--fps", type=int, default=25)
    p.add_argument("--feather", type=int, default=7)
    p.add_argument("--zoom", type=float, default=0.0, help="整体缓慢推近幅度，0 表示不动")
    return p.parse_args()


def feather_alpha(w: int, h: int, feather: int) -> np.ndarray:
    """区域内部为 1、边缘渐隐的 alpha，位移后不出现硬切边"""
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


def main() -> int:
    args = parse_args()
    if not os.path.isfile(args.image):
        raise ValueError(f"源图片不存在：{args.image}")
    raw = np.fromfile(args.image, dtype=np.uint8)
    image = cv2.imdecode(raw, cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError(f"无法读取图片：{args.image}")

    height, width = image.shape[:2]
    x = max(0, min(width - 2, args.x))
    y = max(0, min(height - 2, args.y))
    w = max(8, min(width - x, args.w))
    h = max(8, min(height - y, args.h))

    norm = float(np.hypot(args.dx, args.dy)) or 1.0
    ux, uy = args.dx / norm, args.dy / norm
    fps = max(5, min(60, args.fps))
    duration = max(0.5, min(20.0, args.duration))
    frames = int(round(duration * fps))
    power = max(0.0, min(400.0, args.power))

    patch = image[y:y + h, x:x + w].astype(np.float32)
    alpha = feather_alpha(w, h, args.feather)[:, :, None]
    # 先把区域用邻域补全成"空背景"，位移后的原位置才不会留下重影（单图无真实背景，只能邻域推断）
    bg_mask = np.zeros((height, width), dtype=np.uint8)
    bg_mask[y:y + h, x:x + w] = 255
    blank = cv2.inpaint(image, bg_mask, 5, cv2.INPAINT_TELEA).astype(np.float32)
    tmp_dir = tempfile.mkdtemp(prefix="motion-brush-")
    try:
        for index in range(frames):
            t = index / fps
            base = blank.copy()
            if args.zoom > 0:
                scale = 1.0 + min(0.4, args.zoom) * (t / duration)
                m = cv2.getRotationMatrix2D((width / 2, height / 2), 0, scale)
                base = cv2.warpAffine(base, m, (width, height), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)

            shift_x = int(round(ux * power * t))
            shift_y = int(round(uy * power * t))
            px = x + shift_x
            py = y + shift_y
            # 位移出画的部分裁掉，避免越界写内存
            sx0 = max(0, -px)
            sy0 = max(0, -py)
            dx0 = max(0, px)
            dy0 = max(0, py)
            copy_w = min(w - sx0, width - dx0)
            copy_h = min(h - sy0, height - dy0)
            if copy_w > 0 and copy_h > 0:
                src = patch[sy0:sy0 + copy_h, sx0:sx0 + copy_w]
                a = alpha[sy0:sy0 + copy_h, sx0:sx0 + copy_w]
                roi = base[dy0:dy0 + copy_h, dx0:dx0 + copy_w]
                base[dy0:dy0 + copy_h, dx0:dx0 + copy_w] = roi * (1 - a) + src * a

            out_path = os.path.join(tmp_dir, f"{index:06d}.png")
            cv2.imwrite(out_path, np.clip(base, 0, 255).astype(np.uint8))

        cmd = [
            "ffmpeg", "-y", "-framerate", str(fps),
            "-i", os.path.join(tmp_dir, "%06d.png"),
            "-c:v", "libx264", "-crf", "18", "-preset", "veryfast",
            "-pix_fmt", "yuv420p", "-movflags", "+faststart",
            args.out,
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        if proc.returncode != 0 or not os.path.isfile(args.out):
            raise ValueError("FFmpeg 合成失败：" + (proc.stderr or "")[-400:])
        print(json.dumps({
            "ok": True,
            "frames": frames,
            "width": width,
            "height": height,
            "fps": fps,
            "duration": round(frames / fps, 3),
            "region": {"x": x, "y": y, "w": w, "h": h},
            "motion": {"dx": round(ux, 3), "dy": round(uy, 3), "power": power},
        }, ensure_ascii=False))
        return 0
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
