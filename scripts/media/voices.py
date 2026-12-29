"""列出 Edge-TTS 可用音色，输出 JSON 供主进程缓存与界面分组。

用法：python voices.py --list
输出：[{"id":"kk-KZ-AigulNeural","locale":"kk-KZ","gender":"Female","friendly":"Microsoft Aigul Neural (Kazakh)"}]
依赖：pip install edge-tts
"""

import argparse
import asyncio
import json
import sys

import edge_tts


async def collect() -> None:
    voices = await edge_tts.list_voices()
    items = [
        {
            "id": item.get("ShortName", ""),
            "locale": item.get("Locale", ""),
            "gender": item.get("Gender", ""),
            "friendly": item.get("FriendlyName", ""),
        }
        for item in voices
        if item.get("ShortName")
    ]
    print(json.dumps(items, ensure_ascii=False), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--list", action="store_true", help="列出全部音色")
    parser.parse_args()
    try:
        asyncio.run(asyncio.wait_for(collect(), timeout=15))
    except asyncio.TimeoutError:
        print("获取音色超时：请检查网络（Edge-TTS 需要联网）", file=sys.stderr, flush=True)
        sys.exit(3)
    except Exception as err:  # noqa: BLE001
        print(f"获取音色失败：{err}", file=sys.stderr, flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
