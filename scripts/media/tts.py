"""Edge-TTS 配音：把文本合成为 mp3。

用法：python tts.py --text-file a.txt --voice zh-CN-XiaoxiaoNeural --rate +0% --out a.mp3
依赖：pip install edge-tts
"""

import argparse
import asyncio
import os
import sys

import edge_tts


async def run(args: argparse.Namespace) -> None:
    text = open(args.text_file, encoding="utf-8").read().strip()
    if not text:
        print("文本为空", flush=True)
        sys.exit(2)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    communicate = edge_tts.Communicate(
        text,
        args.voice,
        rate=args.rate,
        volume=args.volume,
        pitch=args.pitch,
    )
    chars = 0
    with open(args.out, "wb") as handle:
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                handle.write(chunk["data"])
                chars += 1
    print(f"OK {args.out}", flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--text-file", required=True)
    parser.add_argument("--voice", default="zh-CN-XiaoxiaoNeural")
    parser.add_argument("--rate", default="+0%")
    parser.add_argument("--volume", default="+0%")
    parser.add_argument("--pitch", default="+0Hz")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    try:
        asyncio.run(asyncio.wait_for(run(args), timeout=90))
    except asyncio.TimeoutError:
        print("配音超时：请检查网络（Edge-TTS 需要联网）", flush=True)
        sys.exit(3)


if __name__ == "__main__":
    main()
