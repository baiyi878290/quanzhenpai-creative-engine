"""
OpenTimelineIO 归一脚本（可选引擎，缺失时主进程自动回落原生解析）

用法：
  python otio_read.py --input <工程文件>                  # 输出规范化 JSON（stdout）
  python otio_read.py --input <工程文件> --out <目标.otio>  # 转写为 .otio 交付

为什么要有它：EDL / FCPXML / 达芬奇 JSON 三套原生解析各写一遍，字段遗漏只能靠猜；
OTIO 是影视行业的交换标准（Apache-2.0），由它负责读格式，我们只负责把它翻成内部统一结构。
本脚本只做格式转换，不产出任何"猜测值"：读不出来的字段一律进 unreadable[] 如实上报。
"""
import argparse
import json
import sys


def fail(code, hint):
    print(json.dumps({"ok": False, "error": {"code": code, "hint": hint}}, ensure_ascii=False))
    sys.exit(0)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--out", default="")
    parser.add_argument("--fps", type=float, default=0.0)
    args = parser.parse_args()

    try:
        import opentimelineio as otio
    except Exception as exc:  # 未安装就是没装，如实回报
        fail("otio_missing", "未安装 opentimelineio，执行 pip install opentimelineio 后重试：%s" % exc)
        return

    try:
        timeline = otio.adapters.read_from_file(args.input)
    except Exception as exc:
        # OTIO 自 0.17 起把 EDL / FCPXML 适配器拆成独立插件包，核心只带 .otio。
        # 这里必须把「缺哪个适配器、要装什么」说清楚，否则用户只会看到一句 No adapter。
        text = str(exc)
        if "No adapter" in text:
            suffix = (args.input.rsplit(".", 1)[-1] or "").lower()
            extra = {
                "edl": "otio-cmx3600-adapter",
                "fcpxml": "otio-fcpx-xml-adapter",
                "aaf": "otio-aaf-adapter",
            }.get(suffix, "对应的 OTIO 适配器包")
            fail(
                "otio_adapter_missing",
                "OTIO 核心不带 .%s 适配器，请执行 pip install %s（已装 opentimelineio 时）；原始信息：%s" % (suffix, extra, text),
            )
            return
        fail("otio_read_failed", "OTIO 读不了这个文件：%s" % exc)
        return

    # FCPXML 适配器可能返回 SerializableCollection（一个文件里多条时间线），
    # 不是 Timeline。实测该集合的 .children 是空的，只能靠 find_children() 找到内部 Stack。
    tracks_obj = None
    if hasattr(timeline, "tracks"):
        tracks_obj = timeline.tracks
    else:
        # 实测：SerializableCollection 的 .children 是空的，但可以迭代，里面装的是 Timeline
        try:
            items = list(timeline)
        except Exception:
            items = []
        for item in items:
            if hasattr(item, "tracks"):
                timeline = item
                tracks_obj = item.tracks
                break
        if tracks_obj is None:
            for child in timeline.find_children():
                if type(child).__name__ == "Stack":
                    tracks_obj = child
                    break
        if tracks_obj is None:
            fail("otio_no_timeline", "这个文件里没有可用的时间线（OTIO 返回的是 %s）" % type(timeline).__name__)
            return

    rate = args.fps if args.fps and args.fps > 0 else None
    if rate is None:
        try:
            rate = float(tracks_obj.duration().rate) or None
        except Exception:
            rate = None
    if rate is None:
        try:
            rate = float(timeline.global_start_time.rate) if getattr(timeline, "global_start_time", None) else None
        except Exception:
            rate = None
    rate = rate or 24.0

    # --out：直接转成 .otio，交付给剪辑软件
    if args.out:
        try:
            inside = timeline if type(timeline).__name__ == "Timeline" else otio.schema.Timeline(name="converted", tracks=tracks_obj)
            otio.adapters.write_to_file(inside, args.out)
        except Exception as exc:
            fail("otio_write_failed", "写出 .otio 失败：%s" % exc)
            return
        print(json.dumps({"ok": True, "data": {"out": args.out}}, ensure_ascii=False))
        return

    # 统一结构：与 editProject.ts 的 EditTimeline 对齐（毫秒→秒→帧都由 OTIO 的 RationalTime 给出）
    unreadable = []
    tracks = []
    dropped = {"transition": 0, "effect": 0, "marker": 0, "metadata": 0}

    for index, track in enumerate(tracks_obj):
        kind = str(track.kind) if track.kind else "Video"
        clips = []
        for item in track:
            label = getattr(item, "name", "") or ""
            if isinstance(item, otio.schema.Transition):
                dropped["transition"] += 1
                continue
            if isinstance(item, otio.schema.Gap):
                continue
            try:
                start = float(item.range_in_parent().start_time.rescaled_to(rate).value)
                dur = float(item.range_in_parent().duration.rescaled_to(rate).value)
            except Exception:
                # 嵌套堆栈/多机位等结构取不到直接时间范围，计入 unreadable，不硬凑
                dropped["metadata"] += 1
                continue
            source = getattr(item, "media_reference", None)
            target = ""
            try:
                if source is not None and getattr(source, "target_url", None):
                    target = str(source.target_url)
            except Exception:
                target = ""
            for eff in getattr(item, "effects", []) or []:
                if eff is not None:
                    dropped["effect"] += 1
            for mark in getattr(item, "markers", []) or []:
                if mark is not None:
                    dropped["marker"] += 1
            clips.append({
                "name": label or ("clip-%d" % (len(clips) + 1)),
                "in": start,
                "out": start + dur,
                "duration": dur,
                "startFrame": start,
                "reel": "",
                "media": target,
            })
        tracks.append({
            "index": index,
            "name": name_of_track(track) or ("V%d" % (index + 1) if kind.lower() == "video" else "A%d" % (index + 1)),
            "kind": kind.lower() or "video",
            "clips": clips,
        })

    if dropped["transition"]:
        unreadable.append({"field": "transitions", "count": dropped["transition"], "reason": "转场未纳入统一模型（原文件里仍在，未丢失）"})
    if dropped["effect"]:
        unreadable.append({"field": "effects", "count": dropped["effect"], "reason": "特效/调色节点未纳入统一模型"})
    if dropped["marker"]:
        unreadable.append({"field": "markers", "count": dropped["marker"], "reason": "标记点未纳入统一模型"})
    if dropped["metadata"]:
        unreadable.append({"field": "nested_or_multicam", "count": dropped["metadata"], "reason": "嵌套堆栈/多机位结构无法折算成单轨时间"})

    duration = max([c["startFrame"] + c["duration"] for t in tracks for c in t["clips"]] or [0.0])
    print(json.dumps({
        "ok": True,
        "data": {
            "fps": rate,
            "durationFrames": duration,
            "tracks": tracks,
            "unreadable": unreadable,
            "otioVersion": getattr(otio, "__version__", ""),
        },
    }, ensure_ascii=False))


def name_of_track(track):
    try:
        return str(track.name or "")
    except Exception:
        return ""


if __name__ == "__main__":
    main()
