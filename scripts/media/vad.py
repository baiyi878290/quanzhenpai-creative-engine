"""
Silero VAD 脚本（MIT 许可，onnxruntime 后端，不需要 torch）

用法：
  python vad.py --input <音频/视频> [--min-silence 0.35] [--threshold 0.5]

输出（stdout，单行 JSON）：
  {"ok": true, "data": {"duration": 12.3, "speech": [{"start": 0.4, "end": 3.1}, ...]}}

为什么单独一个文件：和 asr.py 一样，Python 侧能力通过子进程隔离，
装不上 silero-vad 就返回 vad_missing，由主进程回落到 ffmpeg silencedetect。
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile


def fail(code, hint):
    print(json.dumps({"ok": False, "error": {"code": code, "hint": hint}}, ensure_ascii=False))
    sys.exit(0)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--min-silence", type=float, default=0.35)
    parser.add_argument("--threshold", type=float, default=0.5)
    args = parser.parse_args()

    try:
        import array
        import wave

        import torch
        from silero_vad import get_speech_timestamps, load_silero_vad
    except Exception as exc:
        fail(
            "vad_missing",
            "未安装 silero-vad 或 torch，执行 pip install silero-vad 后重试：%s" % exc,
        )
        return

    try:
        model = load_silero_vad(onnx=False)
    except Exception as exc:
        fail("vad_model_failed", "silero 模型加载失败（可能缺少模型文件）：%s" % exc)
        return

    # silero 6.x 自带的 read_audio 需要 torchaudio/torchcodec（两个都是几百 MB 的重依赖）。
    # 这里改成「ffmpeg 转 16k 单声道 wav + 标准库 wave 解码 + torch 张量」，不引入额外依赖。
    # 临时文件必须每次唯一：同一素材并发跑多路时，固定文件名会被另一路删掉/覆盖，
    # 实测表现为「音频解码失败：No such file or directory」。放系统临时目录，也不写进用户素材目录。
    handle_fd = -1
    wav_path = ""
    try:
        handle_fd, wav_path = tempfile.mkstemp(prefix="qf-vad-", suffix=".16k.wav")
        os.close(handle_fd)
        handle_fd = -1
        proc = subprocess.run(
            ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", args.input,
             "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", wav_path],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            fail("vad_decode_failed", "音频解码失败：%s" % (proc.stderr or "")[-300:])
            return
        with wave.open(wav_path, "rb") as handle:
            channels = handle.getnchannels()
            width = handle.getsampwidth()
            frames = handle.readframes(handle.getnframes())
        if channels != 1 or width != 2:
            fail("vad_decode_failed", "转码结果不是 16bit 单声道（channels=%s width=%s）" % (channels, width))
            return
        samples = array.array("h")
        samples.frombytes(frames)
        wav = torch.tensor(samples, dtype=torch.float32) / 32768.0
    except Exception as exc:
        fail("vad_decode_failed", "音频解码失败：%s" % exc)
        return
    finally:
        # 临时文件只在本次进程内有效：删掉自己这一份，不碰别人的
        try:
            if wav_path:
                os.remove(wav_path)
        except Exception:
            pass

    try:
        stamps = get_speech_timestamps(
            wav,
            model,
            sampling_rate=16000,
            threshold=args.threshold,
            min_silence_duration_ms=int(args.min_silence * 1000),
            return_seconds=True,
        )
    except Exception as exc:
        fail("vad_failed", "silero 推理失败：%s" % exc)
        return

    duration = float(len(wav)) / 16000.0
    speech = [
        {"start": round(float(item["start"]), 3), "end": round(float(item["end"]), 3)}
        for item in stamps
        if float(item["end"]) > float(item["start"])
    ]
    print(json.dumps({"ok": True, "data": {"duration": round(duration, 3), "speech": speech}}, ensure_ascii=False))


if __name__ == "__main__":
    main()
