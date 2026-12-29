"""faster-whisper 语音转字幕：输出 SRT，并把每句以 JSON 打到 stdout。

用法：python asr.py --input a.mp4 --out a.srt --model small --language zh
依赖：pip install faster-whisper
"""

import argparse
import json
import sys


def fmt(seconds: float) -> str:
    total = int(round(seconds * 1000))
    hours, rest = divmod(total, 3600000)
    minutes, rest = divmod(rest, 60000)
    secs, millis = divmod(rest, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def load_model(name: str, device: str):
    # PyAV 19 移除了 metadata_errors 参数，而 faster-whisper 仍在传，这里做兼容处理
    try:
        import av

        _orig_open = av.open

        def _patched_open(*args, **kwargs):
            kwargs.pop("metadata_errors", None)
            return _orig_open(*args, **kwargs)

        av.open = _patched_open
    except Exception:
        pass

    from faster_whisper import WhisperModel

    if device == "auto":
        try:
            import ctranslate2

            device = "cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu"
        except Exception:
            device = "cpu"
    compute = "float16" if device == "cuda" else "int8"
    print(f"加载模型 {name}（{device}）…", flush=True)
    try:
        return WhisperModel(name, device=device, compute_type=compute)
    except Exception as err:  # GPU 缺 cuDNN 等依赖时回退 CPU
        print(f"GPU 初始化失败，回退 CPU：{err}", flush=True)
        return WhisperModel(name, device="cpu", compute_type="int8")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", default="small")
    parser.add_argument("--language", default="zh")
    parser.add_argument("--device", default="auto")
    args = parser.parse_args()

    model = load_model(args.model, args.device)
    language = None if args.language in ("", "auto") else args.language

    def run(current):
        segs, meta = current.transcribe(args.input, language=language, vad_filter=True)
        return list(segs), meta

    try:
        segments, info = run(model)
    except Exception as err:  # 缺 cuBLAS/cuDNN 等 CUDA 运行库时回退 CPU
        message = str(err)
        if "cublas" in message.lower() or "cudnn" in message.lower() or "cuda" in message.lower():
            print(f"CUDA 运行库不可用，回退 CPU：{message}", flush=True)
            model = load_model(args.model, "cpu")
            segments, info = run(model)
        else:
            raise
    print(f"识别语言：{info.language}（置信度 {info.language_probability:.2f}）", flush=True)

    lines = []
    index = 0
    for segment in segments:
        text = segment.text.strip()
        if not text:
            continue
        index += 1
        lines.append(f"{index}\n{fmt(segment.start)} --> {fmt(segment.end)}\n{text}\n")
        print(
            json.dumps(
                {"start": round(segment.start, 2), "end": round(segment.end, 2), "text": text},
                ensure_ascii=False,
            ),
            flush=True,
        )

    with open(args.out, "w", encoding="utf-8") as handle:
        handle.write("\n".join(lines))
    print(f"OK {args.out}", flush=True)


if __name__ == "__main__":
    main()
