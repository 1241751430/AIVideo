#!/usr/bin/env python3
"""
媒体渲染脚本：驱动 ffmpeg 将标题卡、图片与视频素材按分镜渲染为片段，再拼接、烧录字幕并混入 BGM 产出最终视频。

@author zhangbaohong
@date 2026-09-17
@see https://github.com/1241751430/AIVideo.git
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

OUTPUT_FPS = "30"
VIDEO_CRF = "20"
AUDIO_SAMPLE_RATE = "48000"
AUDIO_BITRATE = "192k"

# 字幕排版：不再把 captions.srt 直接丢给 libass 猜样式，而是按成片分辨率生成一份
# PlayResX/PlayResY 与画面一致的 ASS，字号、边距、描边全部是成片里的真实像素。
# 之前用「SRT + force_style」时 libass 会假设字幕坐标系是 384x288 再把整套样式隐式放大：
# 于是 FontSize=18 在 1920 高的画面上变成约 120px，MarginV=90 变成离底 600px，
# 而 Outline=2 变成 13px 的大白边——这些数字在代码里看不出问题，只能等看片才发现。
# 下面的比例乘画面高度就是像素；竖屏与横屏的底部安全区本来就不该一样，因此分开取值。
CAPTION_FONT_RATIO = 0.048           # 字号占画面高度：1080x1920 → 92px，1920x1080 → 52px
CAPTION_FONT_MIN = 24                # 再小的画布也别让字缩到看不清
CAPTION_MARGIN_V_PORTRAIT = 0.12     # 竖屏底边距占画面高度：让开抖音/视频号的底部操作栏
CAPTION_MARGIN_V_LANDSCAPE = 0.07    # 横屏没有底部操作栏，压低一点更自然
CAPTION_MARGIN_H_RATIO = 0.05        # 左右留白，长句不贴边
CAPTION_OUTLINE_RATIO = 0.06         # 描边约为字号的 6%，随字号一起放大
CAPTION_OUTLINE_MIN = 2
CAPTION_OUTLINE_MAX = 8
CAPTION_SHADOW = 2
CAPTION_MARGIN_MIN = 16

# BGM 响度：有旁白时音乐是配角，全片没有旁白时它就是主体，两档不能共用一个固定系数。
# 目标值取自 EBU R128 的常用短视频做法：人声约 -16 LUFS，BGM 比它低 8dB 左右。
BGM_TARGET_LUFS = "-24"
BGM_SOLO_LUFS = "-16"
BGM_TRUE_PEAK = "-3"
BGM_LRA = "11"
# 测不到响度时退回升级前的固定衰减；这个数字只兜底，正常路径走两遍 loudnorm。
BGM_FALLBACK_GAIN = "0.22"
BGM_LIMITER = "0.95"

# 成片质检：黑屏与静音都要求「连续超过阈值」才算问题，避免把转场淡入淡出误报成事故。
# 阈值为什么是这几个数：
# - d=0.4s：镜头之间是 0.35s 淡出 + 0.25s 淡入，真正的纯黑只出现在交界处的几帧；0.4s 以上的黑才是素材没渲染出来。
# - p=0.98 / pix_th 默认 0.10：标题卡底色 0x101826 的亮度约 36/255，高于 25.5 的判定线，不会被误判为黑屏。
# - 静音 2s / -45dB：一句旁白之间的停顿、纯标题卡镜头都短于这个长度。
QC_BLACK_MIN_DURATION = "0.4"
QC_BLACK_PICTURE_RATIO = "0.98"
QC_SILENCE_NOISE = "-45dB"
QC_SILENCE_MIN_DURATION = "2"
QC_DURATION_TOLERANCE_RATIO = 0.05


def run(command: list[str]) -> None:
    """
    功能：执行外部命令，命令失败时抛出 RuntimeError
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    completed = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip() or "command failed")


def warn(message: str) -> None:
    """
    功能：向控制台输出 WARNING 级别的警告信息
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    print(f"WARNING: {message}", flush=True)


def ensure_binary(name: str) -> None:
    """
    功能：检查指定二进制程序存在于 PATH 中，否则抛出异常
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    if shutil.which(name) is None:
        raise RuntimeError(f"{name} is required but not found in PATH")


def detect_gpu_encoder() -> str | None:
    """Detect available hardware video encoder via ffmpeg.

    Returns the encoder name if a supported GPU encoder is found,
    or None if only CPU encoding is available.

    Detection order:
    - macOS: h264_videotoolbox (Apple VideoToolbox)
    - Linux/Windows NVIDIA: h264_nvenc
    - Linux VAAPI: h264_vaapi

    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    candidates: list[str]
    if platform.system() == "Darwin":
        candidates = ["h264_videotoolbox"]
    elif platform.system() == "Linux":
        candidates = ["h264_nvenc", "h264_vaapi"]
    elif platform.system() == "Windows":
        candidates = ["h264_nvenc", "h264_amf"]
    else:
        candidates = ["h264_nvenc"]

    try:
        result = subprocess.run(
            ["ffmpeg", "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
        )
        encoder_output = result.stdout
    except Exception:
        return None

    for encoder in candidates:
        if encoder in encoder_output:
            return encoder
    return None


def resolve_video_encoder(gpu_flag: bool) -> str:
    """Return the video encoder to use.

    When *gpu_flag* is True the function tries to auto-detect a hardware
    encoder.  If detection fails it falls back to ``libx264`` and prints
    a warning.

    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    if not gpu_flag:
        return "libx264"

    encoder = detect_gpu_encoder()
    if encoder:
        print(f"GPU encoder detected: {encoder}", flush=True)
        return encoder

    print("WARNING: --gpu enabled but no hardware encoder found, falling back to libx264", flush=True)
    return "libx264"


def resolve_media_path(project_dir: Path, value: str | None) -> str | None:
    """
    功能：将相对项目目录的媒体路径解析为绝对路径，空值返回 None
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    if not value:
        return None
    candidate = Path(value)
    if candidate.is_absolute():
        return str(candidate)
    return str(project_dir / candidate)


def resolve_project_path(project_dir: Path, value: str, label: str) -> Path:
    """
    功能：解析项目内路径并拒绝越出项目目录边界的访问
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    candidate = (project_dir / value).resolve()
    project_root = project_dir.resolve()
    if candidate != project_root and project_root not in candidate.parents:
        raise RuntimeError(f"{label} must stay within the project directory")
    return candidate


def escape_drawtext(value: str) -> str:
    """
    功能：转义 drawtext 滤镜文本参数中的特殊字符
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    return (
        value.replace("\\", "\\\\")
        .replace(":", "\\:")
        .replace("'", "\\'")
        .replace("%", "%%")
    )


def escape_filter_path(value: str) -> str:
    """
    功能：转义滤镜表达式中文件路径的特殊字符
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    return (
        value.replace("\\", "\\\\")
        .replace(":", "\\:")
        .replace("'", "\\'")
        .replace("[", "\\[")
        .replace("]", "\\]")
        .replace(",", "\\,")
    )


_CJK_FONT_FILES: dict[str, list[str]] = {
    "Linux": [
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
        "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
        "/usr/share/fonts/wenquanyi/wqy-microhei/wqy-microhei.ttc",
    ],
    "Darwin": [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
    ],
    "Windows": [
        "C:\\Windows\\Fonts\\msyh.ttc",
        "C:\\Windows\\Fonts\\msyh.ttf",
        "C:\\Windows\\Fonts\\simhei.ttf",
    ],
}

_TEXT_FONT_PATH: str | None | bool = False
_CAPTION_FONT_FAMILY: str | None | bool = False


def resolve_text_font_file() -> str | None:
    """
    功能：探测当前平台第一个可用的含中文字形的字体文件（供 drawtext 用），结果进程内缓存；找不到返回 None 维持原行为
    @author zhangbaohong  @date 2026-10-08  @see https://github.com/1241751430/AIVideo.git
    """
    global _TEXT_FONT_PATH
    if _TEXT_FONT_PATH is False:
        candidates = _CJK_FONT_FILES.get(platform.system(), [])
        _TEXT_FONT_PATH = next((path for path in candidates if Path(path).is_file()), None)
    return _TEXT_FONT_PATH


def resolve_caption_font_family() -> str:
    """
    功能：探测字幕烧录（libass）用的中文字体族名；Linux 走 fc-list 查询含中文的族名，探测不到回退 Arial 由 libass 自行回退
    @author zhangbaohong  @date 2026-10-08  @see https://github.com/1241751430/AIVideo.git
    """
    global _CAPTION_FONT_FAMILY
    if _CAPTION_FONT_FAMILY is False:
        system = platform.system()
        family: str | None = None
        if system == "Darwin":
            family = "PingFang SC"
        elif system == "Windows":
            family = "Microsoft YaHei"
        elif shutil.which("fc-list"):
            try:
                completed = subprocess.run(
                    ["fc-list", "-f", "%{family}\n", ":lang=zh"],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    text=True,
                    timeout=5,
                )
                if completed.returncode == 0:
                    for line in completed.stdout.splitlines():
                        name = line.split(",")[0].strip()
                        if name:
                            family = name
                            break
            except Exception:
                family = None
        _CAPTION_FONT_FAMILY = family
    return _CAPTION_FONT_FAMILY or "Arial"


def is_hard_cut(transition: str | None) -> bool:
    """
    功能：判断该镜是否为硬切——只有显式的 cut 才算，缺省与未知值一律按 fade（老清单没有该字段，成片保持不变）
    @author zhangbaohong  @date 2026-11-02  @see https://github.com/1241751430/AIVideo.git
    """
    return (transition or "").strip().lower() == "cut"


def build_image_filter(width: int, height: int, duration: str, transition: str = "fade") -> str:
    """
    功能：构建图片的放大缩放（zoompan）动效与转场滤镜链；硬切镜不叠淡入淡出，避免切点前后黑 0.35s
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    frames = max(1, int(round(float(duration) * int(OUTPUT_FPS))))
    fade_out_start = max(0.0, float(duration) - 0.35)
    motion = (
        f"scale={width * 2}:{height * 2}:force_original_aspect_ratio=increase,"
        f"crop={width}:{height},"
        f"zoompan=z='min(zoom+0.0008,1.08)':d={frames}:s={width}x{height}:fps={OUTPUT_FPS},"
    )
    if is_hard_cut(transition):
        return motion + "format=yuv420p"
    return (
        motion
        + f"fade=t=in:st=0:d=0.25,fade=t=out:st={fade_out_start:.3f}:d=0.35,"
        "format=yuv420p"
    )


def build_video_filter(width: int, height: int, duration: str, transition: str = "fade") -> str:
    """
    功能：构建视频的缩放裁切、统一帧率与转场滤镜链；硬切镜同样不叠淡入淡出
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    motion = (
        f"scale={width}:{height}:force_original_aspect_ratio=increase,"
        f"crop={width}:{height},"
        f"fps={OUTPUT_FPS},"
    )
    if is_hard_cut(transition):
        return motion + "format=yuv420p"
    return (
        motion
        + f"fade=t=in:st=0:d=0.25,fade=t=out:st={max(0.0, float(duration) - 0.35):.3f}:d=0.35,"
        "format=yuv420p"
    )


def build_title_card_filter(width: int, height: int, title: str) -> str:
    """
    功能：构建标题卡的渐变背景、装饰条与文字绘制滤镜链
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    title_size = max(44, min(72, width // 18))
    accent_height = max(10, height // 120)
    font_file = resolve_text_font_file()
    font_arg = f"fontfile={escape_filter_path(font_file)}:" if font_file else ""
    return (
        f"geq=r='16+34*Y/H':g='24+24*X/W':b='38+70*(1-Y/H)',"
        f"drawbox=x=0:y={height - accent_height}:w={width}:h={accent_height}:color=0x6d5dfc@0.95:t=fill,"
        f"drawbox=x={width * 0.08:.0f}:y={height * 0.34:.0f}:w={width * 0.84:.0f}:h={height * 0.28:.0f}:color=black@0.35:t=fill,"
        f"drawtext={font_arg}text='{title}':fontcolor=white:fontsize={title_size}:line_spacing=16:"
        "box=1:boxcolor=black@0.22:boxborderw=28:x=(w-text_w)/2:y=(h-text_h)/2,"
        "format=yuv420p"
    )


def append_output_quality_settings(command: list[str], video_encoder: str) -> None:
    """
    功能：向 ffmpeg 命令追加统一的帧率、视频编码与音频质量参数
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    command.extend(["-r", OUTPUT_FPS, "-c:v", video_encoder])
    if video_encoder == "libx264":
        command.extend(["-preset", "medium", "-crf", VIDEO_CRF])
    command.extend(
        [
            "-c:a",
            "aac",
            "-ar",
            AUDIO_SAMPLE_RATE,
            "-b:a",
            AUDIO_BITRATE,
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ]
    )


def build_subtitle_burn_command(input_path: Path, captions: Path, output_path: Path) -> list[str]:
    """
    功能：构建将字幕烧录进视频的 ffmpeg 命令（字幕文件由 build_caption_ass 生成，样式已写进文件本身）
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    return [
        "ffmpeg",
        "-y",
        "-loglevel",
        "error",
        "-i",
        str(input_path),
        "-vf",
        f"subtitles='{escape_filter_path(captions.as_posix())}'",
        "-c:a",
        "copy",
        str(output_path),
    ]


def compute_caption_layout(width: int, height: int) -> dict:
    """
    功能：按成片分辨率算字幕排版（字号、底边距、左右留白、描边），竖屏与横屏用不同的底部安全区
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    # 尺寸来自清单，理论上已被校验为正数；这里仍兜底，避免一份坏清单在字号上除零或算出负数。
    safe_height = max(1, int(height))
    safe_width = max(1, int(width))
    font_size = max(CAPTION_FONT_MIN, round(safe_height * CAPTION_FONT_RATIO))
    portrait = safe_height > safe_width
    margin_v = max(
        CAPTION_MARGIN_MIN,
        round(safe_height * (CAPTION_MARGIN_V_PORTRAIT if portrait else CAPTION_MARGIN_V_LANDSCAPE)),
    )
    margin_h = max(CAPTION_MARGIN_MIN, round(safe_width * CAPTION_MARGIN_H_RATIO))
    outline = min(
        CAPTION_OUTLINE_MAX,
        max(CAPTION_OUTLINE_MIN, round(font_size * CAPTION_OUTLINE_RATIO)),
    )
    return {
        "fontSize": font_size,
        "marginV": margin_v,
        "marginH": margin_h,
        "outline": outline,
        "shadow": CAPTION_SHADOW,
    }


def parse_srt_timestamp(value: str) -> float | None:
    """
    功能：把 SRT 的 hh:mm:ss,mmm 时间戳解析为秒，格式不符返回 None
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    match = re.match(r"^\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})\s*$", value)
    if not match:
        return None
    hours, minutes, seconds, millis = match.groups()
    return int(hours) * 3600 + int(minutes) * 60 + int(seconds) + int(millis.ljust(3, "0")) / 1000


def parse_srt_cues(text: str) -> list[dict]:
    """
    功能：解析 SRT 文本为 [{start, end, text}]；跳过序号与空块，时间轴倒挂或解析失败的块整块丢弃
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    cues: list[dict] = []
    # 统一换行并去掉 BOM：字幕文件可能来自 Windows 侧，\r 留在行尾会让时间戳解析失败。
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    for block in re.split(r"\n\s*\n", normalized):
        lines = [line for line in block.split("\n") if line.strip()]
        if not lines:
            continue
        # 时间行可能在第 1 行（有索引）或第 0 行（无索引），按是否含 "-->" 定位最稳。
        timing_index = next((i for i, line in enumerate(lines) if "-->" in line), None)
        if timing_index is None:
            continue
        start_raw, _, end_raw = lines[timing_index].partition("-->")
        start = parse_srt_timestamp(start_raw)
        end = parse_srt_timestamp(end_raw)
        if start is None or end is None or end <= start:
            continue
        body = "\n".join(lines[timing_index + 1 :]).strip()
        if not body:
            continue
        cues.append({"start": start, "end": end, "text": body})
    return cues


def format_ass_timestamp(seconds: float) -> str:
    """
    功能：把秒数格式化为 ASS 的 h:mm:ss.cc 时间戳（百分秒，进位后不出现 100）
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    total_centis = max(0, round(seconds * 100))
    hours, remainder = divmod(total_centis, 360000)
    minutes, remainder = divmod(remainder, 6000)
    whole_seconds, centis = divmod(remainder, 100)
    return f"{hours}:{minutes:02d}:{whole_seconds:02d}.{centis:02d}"


def escape_ass_text(value: str) -> str:
    """
    功能：转义 ASS 对白文本——换行转 \\N，花括号是覆盖标签会吞掉文字，必须挡住
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    return value.replace("\\", "\\\\").replace("{", "\\{").replace("}", "\\}").replace("\n", "\\N")


def build_caption_ass(cues: list[dict], width: int, height: int) -> str:
    """
    功能：按成片分辨率生成 ASS 字幕文件内容：PlayResX/Y 就是画面尺寸，于是字号与边距都是真实像素
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    layout = compute_caption_layout(width, height)
    font = resolve_caption_font_family()
    style = ",".join(
        [
            "Default",
            font,
            str(layout["fontSize"]),
            "&H00FFFFFF",   # 主色：白
            "&H000000FF",   # 次色：SRT 没有卡拉 OK 效果，保留默认红不影响显示
            "&H80000000",   # 描边：半透明黑，亮背景下压住画面
            "&H80000000",   # 阴影
            "0",            # Bold
            "0",            # Italic
            "0",            # Underline
            "0",            # StrikeOut
            "100",          # ScaleX
            "100",          # ScaleY
            "0",            # Spacing
            "0",            # Angle
            "1",            # BorderStyle：描边 + 阴影
            str(layout["outline"]),
            str(layout["shadow"]),
            "2",            # Alignment：底部居中
            str(layout["marginH"]),
            str(layout["marginH"]),
            str(layout["marginV"]),
            "1",            # Encoding：默认
        ]
    )
    header = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {int(width)}",
        f"PlayResY: {int(height)}",
        # 0 = 智能换行：长句按左右留白自动折行，而不是顶出画面。
        "WrapStyle: 0",
        # 让描边与阴影也跟着 PlayRes 一起缩放，否则高分屏上描边会细到看不见。
        "ScaledBorderAndShadow: yes",
        "",
        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: {style}",
        "",
        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    events = [
        "Dialogue: 0,{},{},Default,,0,0,0,,{}".format(
            format_ass_timestamp(cue["start"]), format_ass_timestamp(cue["end"]), escape_ass_text(cue["text"])
        )
        for cue in cues
    ]
    return "\n".join(header + events) + "\n"


def prepare_caption_file(captions: Path, work_dir: Path, width: int, height: int) -> Path | None:
    """
    功能：把项目里的 captions.srt 转成按分辨率排版的 captions.ass 写进工作目录；源文件不可读或无有效字幕时返回 None
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    try:
        raw = captions.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        warn(f"cannot read captions, skipping subtitle burn-in: {exc}")
        return None
    cues = parse_srt_cues(raw)
    if not cues:
        # 空字幕不该变成一条「烧录失败」的告警：没有台词本来就是正常情况。
        return None
    target = work_dir / "captions.ass"
    target.write_text(build_caption_ass(cues, width, height), encoding="utf-8")
    return target


def bgm_target_lufs(has_voice: bool) -> str:
    """
    功能：按「本片有没有人声」选 BGM 目标响度：有旁白时压到 -24 LUFS 当配角，全程无人声时提到 -16 LUFS 当主体
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    return BGM_TARGET_LUFS if has_voice else BGM_SOLO_LUFS


def parse_loudnorm_measurement(text: str) -> dict | None:
    """
    功能：从 ffmpeg loudnorm 的 JSON 输出（写在 stderr 里）解析测量结果；非数值（-inf/nan）或缺字段时返回 None
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    candidates = re.findall(r"\{[^{}]*\"input_i\"[^{}]*\}", text, re.S)
    if not candidates:
        return None
    try:
        data = json.loads(candidates[-1])
    except json.JSONDecodeError:
        return None
    required = ("input_i", "input_tp", "input_lra", "input_thresh")
    measurement: dict = {}
    for key in required:
        value = data.get(key)
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
        # 静音或极短的曲子会给出 -inf：这不是「很安静」，而是测量不可用。
        if number != number or number in (float("inf"), float("-inf")):
            return None
        measurement[key] = str(value)
    offset = data.get("target_offset")
    if isinstance(offset, str) and offset.strip() not in ("", "-inf", "inf", "nan"):
        measurement["target_offset"] = offset.strip()
    return measurement


def measure_bgm_loudness(bgm: Path, target_lufs: str) -> dict | None:
    """
    功能：第一遍测量 BGM 响度（不编码、只分析），供第二遍做常数增益的线性归一化；测不到时返回 None
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    command = [
        "ffmpeg",
        "-hide_banner",
        "-nostats",
        "-i",
        str(bgm),
        "-af",
        f"loudnorm=I={target_lufs}:TP={BGM_TRUE_PEAK}:LRA={BGM_LRA}:print_format=json",
        "-f",
        "null",
        "-",
    ]
    completed = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if completed.returncode != 0:
        warn(f"BGM loudness measurement failed; falling back to fixed gain: {completed.stderr.strip()[-200:]}")
        return None
    measurement = parse_loudnorm_measurement(completed.stderr)
    if measurement is None:
        warn("BGM loudness measurement returned unusable values; falling back to fixed gain")
    return measurement


def build_bgm_mix_command(
    input_path: Path,
    bgm: Path,
    output_path: Path,
    loudness: dict | None = None,
    has_voice: bool = True,
) -> list[str]:
    """
    功能：构建 BGM 混音命令——先把 BGM 按测量结果线性归一到目标响度，再经侧链压缩给人声让路，最后限幅防削顶
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    if loudness:
        # linear=true 让 loudnorm 施加一个常数增益而不是逐段动态压缩：循环播放的 BGM 不会忽大忽小。
        # 测量值来自原曲的一遍完整播放，与 -stream_loop 循环出来的内容同源，增益对整段有效。
        parts = [
            f"I={bgm_target_lufs(has_voice)}",
            f"TP={BGM_TRUE_PEAK}",
            f"LRA={BGM_LRA}",
            f"measured_I={loudness['input_i']}",
            f"measured_TP={loudness['input_tp']}",
            f"measured_LRA={loudness['input_lra']}",
            f"measured_thresh={loudness['input_thresh']}",
        ]
        if "target_offset" in loudness:
            parts.append(f"offset={loudness['target_offset']}")
        parts.append("linear=true")
        bgm_filter = "loudnorm=" + ":".join(parts)
    else:
        # 测量失败才走这里：维持升级前的固定衰减，宁可响度不精确，也不让成片因为一次探测失败而没音乐。
        bgm_filter = f"volume={BGM_FALLBACK_GAIN}"
    filter_complex = (
        f"[1:a]{bgm_filter}[bgm];"
        "[bgm][0:a]sidechaincompress=threshold=0.05:ratio=8:attack=20:release=500[ducked];"
        # normalize=0 必须写：amix 缺省会把两路按输入数平均，等于把刚调好的 BGM 又压低一半。
        "[0:a][ducked]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[mixed];"
        # level=0 关掉 alimiter 的自动回拉增益，否则它会把整体电平再推回 0dB，抵消掉上面的响度目标。
        f"[mixed]alimiter=limit={BGM_LIMITER}:level=0[aout]"
    )
    return [
        "ffmpeg",
        "-y",
        "-loglevel",
        "error",
        "-i",
        str(input_path),
        "-stream_loop",
        "-1",
        "-i",
        str(bgm),
        "-filter_complex",
        filter_complex,
        "-map",
        "0:v",
        "-map",
        "[aout]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-ar",
        AUDIO_SAMPLE_RATE,
        "-b:a",
        AUDIO_BITRATE,
        str(output_path),
    ]


def build_clip_command(
    clip_path: Path,
    width: int,
    height: int,
    duration: str,
    title: str,
    image_path: str | None,
    audio_path: str | None,
    video_encoder: str = "libx264",
    asset_kind: str = "image",
    transition: str = "fade",
    envelope_path: str | None = None,
) -> list[str]:
    """
    功能：根据素材类型（视频/图片/标题卡）构建单个分镜片段的渲染 ffmpeg 命令；transition 决定镜尾是否淡出
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    has_video_asset = asset_kind == "video" and bool(image_path and os.path.exists(image_path))
    has_image = (not has_video_asset) and bool(image_path and os.path.exists(image_path))
    has_audio = bool(audio_path and os.path.exists(audio_path))
    # 原生音频：视频模型直接带声（对白口型同步）且没有单独配音时，保留片段自身的音轨，
    # 不再用 anullsrc 静音覆盖它。有单独 TTS 时仍以 TTS 为准。
    has_envelope = bool(envelope_path and os.path.exists(envelope_path))

    if has_video_asset:
        # Loop the generated clip so a short clip still fills the shot's
        # planned duration; -t on this input caps it there exactly.
        command = [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-stream_loop",
            "-1",
            "-t",
            duration,
            "-i",
            image_path,
        ]
    elif has_image:
        command = [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-loop",
            "1",
            "-t",
            duration,
            "-i",
            image_path,
        ]
    else:
        command = [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            f"color=c=0x101826:s={width}x{height}:d={duration}",
        ]

    native_audio = has_video_asset and not has_audio and has_envelope
    if native_audio:
        # 原生音频：把带声的视频作第二输入（-i envelope_path），取其音轨；视频仍取输入 0 的循环流。
        command.extend(["-i", envelope_path])
    elif has_audio:
        # Cap the narration input at the planned duration so the output can
        # reach exactly -t without -shortest ending it early when the clip
        # loops; when narration is shorter than the shot, the (video-less)
        # audio stream simply pads with silence at the end.
        command.extend(["-t", duration, "-i", audio_path])
    else:
        command.extend(
            [
                "-f",
                "lavfi",
                "-t",
                duration,
                "-i",
                "anullsrc=channel_layout=stereo:sample_rate=44100",
            ]
        )

    if has_video_asset:
        command.extend(
            [
                "-vf",
                build_video_filter(width, height, duration, transition),
            ]
        )
    elif has_image:
        command.extend(
            [
                "-vf",
                build_image_filter(width, height, duration, transition),
            ]
        )
    else:
        command.extend(
            [
                "-vf",
                build_title_card_filter(width, height, title),
            ]
        )

    # The image and video branches already bound their visual stream to
    # `duration` (via -loop 1 -t / -stream_loop -1 -t on the input). When they
    # also carry narration, we must NOT use -shortest: it would trim the clip to
    # the (usually shorter) narration audio and desync the fixed-length caption
    # timeline. Instead pad the audio with silence (-af apad) and pin the output
    # to exactly -t duration, so every clip is precisely durationSeconds long and
    # the concatenated total matches the SRT. The title-card branch has no such
    # asset and keeps -shortest (both its streams are already duration-bound).
    has_visual_asset = has_video_asset or has_image
    if native_audio:
        command.extend(
            [
                "-af",
                "apad",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-t",
                duration,
            ]
        )
    elif has_visual_asset and has_audio:
        command.extend(
            [
                "-af",
                "apad",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-t",
                duration,
            ]
        )
    else:
        command.extend(
            [
                "-shortest",
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
            ]
        )
    append_output_quality_settings(command, video_encoder)
    command.append(str(clip_path))
    return command


def build_title_card_fallback_command(
    clip_path: Path,
    width: int,
    height: int,
    duration: str,
    audio_path: str | None,
    video_encoder: str = "libx264",
) -> list[str]:
    """
    功能：构建素材渲染失败时兜底的纯色标题卡 ffmpeg 命令
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    command = [
        "ffmpeg",
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"color=c=0x101826:s={width}x{height}:d={duration}",
    ]
    if audio_path and os.path.exists(audio_path):
        command.extend(["-i", audio_path])
    else:
        command.extend(
            [
                "-f",
                "lavfi",
                "-t",
                duration,
                "-i",
                "anullsrc=channel_layout=stereo:sample_rate=44100",
            ]
        )
    command.extend(
        [
            "-shortest",
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-vf",
            "format=yuv420p",
        ]
    )
    append_output_quality_settings(command, video_encoder)
    command.append(str(clip_path))
    return command


def build_image_prepare_command(source_path: str, target_path: Path) -> list[str]:
    """
    功能：构建将源图片归一化为单帧 PNG 的 ffmpeg 命令
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    return [
        "ffmpeg",
        "-y",
        "-loglevel",
        "error",
        "-i",
        source_path,
        "-frames:v",
        "1",
        "-vf",
        "format=rgba",
        str(target_path),
    ]


def prepare_manifest_media(project_dir: Path, work_dir: Path, manifest: dict) -> None:
    """
    功能：批量预处理清单中所有分镜引用的图片与音频素材
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    assets_dir = work_dir / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    for index, shot in enumerate(manifest["shots"]):
        prepare_shot_image(project_dir, assets_dir, shot, index)
        prepare_shot_audio(project_dir, shot, index)


def prepare_shot_image(project_dir: Path, assets_dir: Path, shot: dict, index: int) -> None:
    """
    功能：预处理单个分镜的图片/视频素材，不可用时降级为标题卡
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    image_path = resolve_media_path(project_dir, shot.get("assetPath"))
    if not image_path:
        return
    if shot.get("assetKind") == "video":
        # Video assets are already real motion clips; ffmpeg can consume them
        # directly. Probe for a usable video stream instead of normalizing to PNG.
        if not os.path.exists(image_path):
            warn(f"video asset missing for shot {index + 1}; using title card")
            shot["assetPath"] = None
            return
        try:
            if not has_video_stream(Path(image_path)):
                warn(f"video asset has no readable stream for shot {index + 1}; using title card")
                shot["assetPath"] = None
        except RuntimeError as exc:
            warn(f"video asset could not be probed for shot {index + 1}; using title card: {exc}")
            shot["assetPath"] = None
        return
    if not os.path.exists(image_path):
        warn(f"image asset missing for shot {index + 1}; using title card")
        shot["assetPath"] = None
        return
    prepared_path = assets_dir / f"shot_{index:03d}.png"
    try:
        run(build_image_prepare_command(image_path, prepared_path))
        shot["assetPath"] = str(prepared_path)
    except RuntimeError as exc:
        warn(f"image asset could not be normalized for shot {index + 1}; using title card: {exc}")
        shot["assetPath"] = None


def prepare_shot_audio(project_dir: Path, shot: dict, index: int) -> None:
    """
    功能：预处理单个分镜的旁白音频，不可用时降级为静音
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    audio_path = resolve_media_path(project_dir, shot.get("audioPath"))
    if not audio_path:
        return
    if not os.path.exists(audio_path):
        shot["audioPath"] = None
        return
    try:
        if not has_audio_stream(Path(audio_path)):
            warn(f"audio has no readable stream for shot {index + 1}; using silence")
            shot["audioPath"] = None
    except RuntimeError as exc:
        warn(f"audio could not be probed for shot {index + 1}; using silence: {exc}")
        shot["audioPath"] = None


def make_clip(project_dir: Path, work_dir: Path, shot: dict, width: int, height: int, index: int, video_encoder: str = "libx264") -> Path:
    """
    功能：渲染单个分镜片段的 mp4 文件，失败时依次回退软编码与纯标题卡
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    duration_seconds = normalize_positive_number(shot.get("durationSeconds"), f"Shot {index + 1} duration")
    duration = str(duration_seconds)
    clip_path = work_dir / f"clip_{index:03d}.mp4"
    image_path = resolve_media_path(project_dir, shot.get("assetPath"))
    audio_path = resolve_media_path(project_dir, shot.get("audioPath"))
    title = escape_drawtext(shot.get("overlayText") or shot.get("title") or "AI Video")
    asset_kind = shot.get("assetKind") or "image"
    # 缺省按 fade：老清单没有 transition 字段，成片必须与升级前逐帧一致。
    transition = shot.get("transition") or "fade"
    errors: list[str] = []
    # 原生音频标记：视频素材自带音轨（生成节点写入 manifest 的 nativeAudio 标记）。
    envelope_path = image_path if (asset_kind == "video" and shot.get("nativeAudio")) else None
    try:
        run(build_clip_command(clip_path, width, height, duration, title, image_path, audio_path, video_encoder, asset_kind, transition, envelope_path))
        return clip_path
    except RuntimeError as exc:
        errors.append(str(exc))
    if video_encoder != "libx264":
        try:
            run(build_clip_command(clip_path, width, height, duration, title, image_path, audio_path, "libx264", asset_kind, transition, envelope_path))
            return clip_path
        except RuntimeError as exc:
            errors.append(str(exc))

    fallback_reason = "image/audio processing failed" if image_path else "drawtext failed"
    warn(f"{fallback_reason} for shot {index + 1}; rendering plain title card with silent audio")
    try:
        run(build_title_card_fallback_command(clip_path, width, height, duration, None, "libx264"))
    except RuntimeError:
        raise RuntimeError(f"Shot {index + 1} failed after fallback attempts: {' | '.join(errors)}")
    return clip_path


def normalize_manifest(raw: object) -> dict:
    """
    功能：把 render-manifest.json 的两种磁盘格式归一化为渲染器使用的扁平清单——新格式（input/state 分节）
    按 shotId 把 state.shots 合并回 input.shots；老格式（顶层直接是 shots 数组）原样返回，不补默认字段、不丢未知字段。
    @author zhangbaohong  @date 2026-10-27  @see https://github.com/1241751430/AIVideo.git
    """
    if not isinstance(raw, dict):
        raise RuntimeError("Manifest must be a JSON object")
    section = raw.get("input")
    if isinstance(section, dict) and isinstance(section.get("shots"), list):
        state = raw.get("state")
        states = state.get("shots") if isinstance(state, dict) else None
        if not isinstance(states, dict):
            states = {}
        manifest = dict(section)
        manifest["shots"] = [_merge_shot_input(entry, states) for entry in section["shots"]]
        return manifest
    return raw


def _merge_shot_input(entry: object, states: dict) -> object:
    """
    功能：把一条 input.shots 条目与同 shotId 的执行状态合并成扁平镜头；状态缺失时按未生成的标题卡处理。
    @author zhangbaohong  @date 2026-10-27  @see https://github.com/1241751430/AIVideo.git
    """
    if not isinstance(entry, dict):
        return entry
    shot = dict(entry)
    shot_id = shot.get("shotId")
    recorded = states.get(shot_id) if isinstance(shot_id, str) else None
    state = recorded if isinstance(recorded, dict) else {}
    shot["assetKind"] = state.get("assetKind") or "generated-card"
    for key in ("assetPath", "audioPath", "nativeAudio"):
        if key in state:
            shot[key] = state[key]
    return shot


def validate_manifest(manifest: dict) -> None:
    """
    功能：校验并规范化渲染清单的宽高与分镜时长字段
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    width = normalize_positive_int(manifest.get("width"), "Manifest width")
    height = normalize_positive_int(manifest.get("height"), "Manifest height")
    shots = manifest.get("shots")
    if not isinstance(shots, list) or len(shots) == 0:
        raise RuntimeError("Manifest must contain at least one shot")
    manifest["width"] = width
    manifest["height"] = height
    for index, shot in enumerate(shots):
        if not isinstance(shot, dict):
            raise RuntimeError(f"Shot {index + 1} must be an object")
        shot["durationSeconds"] = normalize_positive_number(shot.get("durationSeconds"), f"Shot {index + 1} duration")


def normalize_positive_int(value: object, label: str) -> int:
    """
    功能：校验取值为正整数并返回，非法时抛出异常
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise RuntimeError(f"{label} must be a positive integer")
    return value


def normalize_positive_number(value: object, label: str) -> float:
    """
    功能：校验取值为正数并四舍五入到三位小数返回，非法时抛出异常
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        raise RuntimeError(f"{label} must be a positive number")
    return round(float(value), 3)


def probe_media(path: Path) -> dict:
    """
    功能：调用 ffprobe 获取媒体文件的格式与流信息字典
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    completed = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if completed.returncode != 0:
        raise RuntimeError(completed.stderr.strip() or "ffprobe failed")
    try:
        return json.loads(completed.stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"ffprobe returned invalid JSON: {exc}") from exc


def probe_video(path: Path) -> dict:
    """
    功能：探测视频文件的媒体信息
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    return probe_media(path)


def has_audio_stream(path: Path) -> bool:
    """
    功能：判断媒体文件是否包含时长为正的音频流
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    probe = probe_media(path)
    streams = probe.get("streams")
    if not isinstance(streams, list):
        return False
    audio_stream = next((stream for stream in streams if stream.get("codec_type") == "audio"), None)
    if not audio_stream:
        return False
    return parse_probe_duration(probe, audio_stream) > 0


def has_video_stream(path: Path) -> bool:
    """
    功能：判断媒体文件是否包含时长为正的视频流
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    probe = probe_media(path)
    streams = probe.get("streams")
    if not isinstance(streams, list):
        return False
    video_stream = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    if not video_stream:
        return False
    return parse_probe_duration(probe, video_stream) > 0


def validate_output_video(path: Path, width: int, height: int) -> None:
    """
    功能：校验渲染产出的视频存在、含视频流、分辨率匹配且时长为正
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    if not path.exists() or path.stat().st_size <= 0:
        raise RuntimeError(f"Rendered video is missing or empty: {path}")
    probe = probe_video(path)
    streams = probe.get("streams")
    if not isinstance(streams, list):
        raise RuntimeError("Rendered video has no readable streams")
    video_stream = next((stream for stream in streams if stream.get("codec_type") == "video"), None)
    if not video_stream:
        raise RuntimeError("Rendered video has no video stream")
    if video_stream.get("width") != width or video_stream.get("height") != height:
        raise RuntimeError(
            f"Rendered video resolution mismatch: expected {width}x{height}, got {video_stream.get('width')}x{video_stream.get('height')}"
        )
    duration = parse_probe_duration(probe, video_stream)
    if duration <= 0:
        raise RuntimeError("Rendered video duration is zero")


def parse_probe_duration(probe: dict, video_stream: dict) -> float:
    """
    功能：从 ffprobe 结果中解析时长秒数，优先 format 再回退到流字段
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    for value in (probe.get("format", {}).get("duration"), video_stream.get("duration")):
        try:
            duration = float(value)
        except (TypeError, ValueError):
            continue
        if duration > 0:
            return duration
    return 0.0


def build_black_detect_command(path: Path) -> list[str]:
    """
    功能：构建黑屏检测命令——完整解码一遍视频，把 blackdetect 的日志打到 stderr
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    return [
        "ffmpeg",
        "-hide_banner",
        "-nostats",
        "-i",
        str(path),
        "-vf",
        f"blackdetect=d={QC_BLACK_MIN_DURATION}:pix_th=0.10:pic_th={QC_BLACK_PICTURE_RATIO}",
        "-an",
        "-f",
        "null",
        "-",
    ]


def build_silence_detect_command(path: Path) -> list[str]:
    """
    功能：构建静音段检测命令——只分析音频，把 silencedetect 的日志打到 stderr
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    return [
        "ffmpeg",
        "-hide_banner",
        "-nostats",
        "-i",
        str(path),
        "-af",
        f"silencedetect=noise={QC_SILENCE_NOISE}:d={QC_SILENCE_MIN_DURATION}",
        "-vn",
        "-f",
        "null",
        "-",
    ]


def parse_black_intervals(log: str) -> list[dict]:
    """
    功能：从 blackdetect 日志中解析黑屏区间；胜出的是「这段黑开始/结束/持续多久」，而不是原始日志行
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    intervals: list[dict] = []
    start: float | None = None
    for line in log.splitlines():
        if "black_start" in line:
            match = re.search(r"black_start:\s*([\d.]+)", line)
            if match:
                start = float(match.group(1))
        if "black_end" in line and start is not None:
            end_match = re.search(r"black_end:\s*([\d.]+)", line)
            duration_match = re.search(r"black_duration:\s*([\d.]+)", line)
            if end_match:
                end = float(end_match.group(1))
                duration = float(duration_match.group(1)) if duration_match else max(0.0, end - start)
                intervals.append({"start": start, "end": end, "duration": duration})
                start = None
    # 黑场一直持续到片尾时 blackdetect 不打 black_end，只打 black_start——这段同样要报。
    if start is not None:
        intervals.append({"start": start, "end": None, "duration": None})
    return intervals


def parse_silence_intervals(log: str) -> list[dict]:
    """
    功能：从 silencedetect 日志中解析静音区间（silence_start / silence_end / silence_duration）
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    intervals: list[dict] = []
    start: float | None = None
    for line in log.splitlines():
        start_match = re.search(r"silence_start:\s*(-?[\d.]+)", line)
        if start_match:
            start = max(0.0, float(start_match.group(1)))
        end_match = re.search(r"silence_end:\s*([\d.]+)", line)
        if end_match and start is not None:
            end = float(end_match.group(1))
            duration_match = re.search(r"silence_duration:\s*([\d.]+)", line)
            duration = float(duration_match.group(1)) if duration_match else max(0.0, end - start)
            intervals.append({"start": start, "end": end, "duration": duration})
            start = None
    if start is not None:
        intervals.append({"start": start, "end": None, "duration": None})
    return intervals


def describe_quality_issues(
    black_intervals: list[dict],
    silence_intervals: list[dict],
    expected_seconds: float,
    actual_seconds: float,
    has_voice: bool,
) -> list[str]:
    """
    功能：把质检发现的问题翻成一句句人话；没有问题时返回空列表
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    issues: list[str] = []
    for interval in black_intervals:
        start = interval["start"]
        if interval["duration"] is not None:
            issues.append(f"成片在 {start:.1f}s 处有 {interval['duration']:.1f}s 纯黑画面（素材缺失或渲染失败）")
        else:
            issues.append(f"成片从 {start:.1f}s 起一直到结尾都是纯黑画面（素材缺失或渲染失败）")
    # 没有旁白却报静音没有意义：纯标题卡 + 只有 BGM 的片子，音轨本来就该是「安静的」。
    # 反过来，有旁白时整片静音几乎必然是配音没进去或混音把音轨压没了。
    if has_voice:
        for interval in silence_intervals:
            start = interval["start"]
            if interval["duration"] is not None:
                issues.append(f"成片在 {start:.1f}s 处有 {interval['duration']:.1f}s 无声段（旁白可能缺失或音量过低）")
            else:
                issues.append(f"成片从 {start:.1f}s 起直到结尾都没有声音（旁白可能缺失或音量过低）")
    if expected_seconds > 0 and actual_seconds > 0:
        tolerance = expected_seconds * QC_DURATION_TOLERANCE_RATIO
        if abs(actual_seconds - expected_seconds) > tolerance:
            issues.append(
                f"成片时长 {actual_seconds:.1f}s 与分镜合计 {expected_seconds:.1f}s 相差超过 {QC_DURATION_TOLERANCE_RATIO:.0%}"
                "（可能有镜头被截断或多出）"
            )
    return issues


def run_quality_check(path: Path, expected_seconds: float, has_voice: bool) -> list[str]:
    """
    功能：渲染后的成片质检——解码一遍找连续黑屏与无声段，并比对时长；返回问题描述（已 warn 输出）
    @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
    """
    black_log = ""
    silence_log = ""
    try:
        black = subprocess.run(
            build_black_detect_command(path), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True
        )
        black_log = black.stderr or ""
    except OSError as exc:
        # 质检本身失败不该让整片失败：它是「发现问题」的辅助，不是产出的一部分。
        warn(f"video quality check skipped (black frame detection unavailable): {exc}")
        return []
    # 没有音轨就没必要跑 silencedetect：它会立刻报「整片静音」，那条告警只会误导人。
    try:
        probe = probe_video(path)
        streams = probe.get("streams") if isinstance(probe.get("streams"), list) else []
        has_audio = any(stream.get("codec_type") == "audio" for stream in streams)
        if has_audio:
            silence = subprocess.run(
                build_silence_detect_command(path), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True
            )
            silence_log = silence.stderr or ""
        actual_seconds = parse_probe_duration(probe, next((s for s in streams if s.get("codec_type") == "video"), {}))
    except RuntimeError as exc:
        warn(f"video quality check partially skipped: {exc}")
        actual_seconds = 0.0

    issues = describe_quality_issues(
        parse_black_intervals(black_log),
        parse_silence_intervals(silence_log),
        expected_seconds,
        actual_seconds,
        has_voice and bool(silence_log),
    )
    for issue in issues:
        # 走 warn 而不是 print：服务端只透传 WARNING: 开头的行，用 print 的告警用户根本看不见。
        warn(issue)
    return issues


def validate_manifest_paths(project_dir: Path, manifest: dict) -> Path:
    """Resolve every manifest-declared file, rejecting paths outside the project.

    Video assets are pipeline-generated files that must live under the project;
    reference images (assetKind "image") may legitimately be user-supplied
    paths outside it, so only video is gated here.

    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    output_path = resolve_project_path(project_dir, manifest["outputFile"], "Output file")
    resolve_project_path(project_dir, manifest["captionsFile"], "Captions file")
    for shot in manifest["shots"]:
        audio_path = shot.get("audioPath")
        if audio_path:
            resolve_project_path(project_dir, audio_path, "Audio file")
        if shot.get("assetKind") == "video" and shot.get("assetPath"):
            resolve_project_path(project_dir, shot["assetPath"], "Video asset")
    return output_path


def render(project_dir: Path, manifest_path: Path, gpu: bool = False) -> Path:
    """
    功能：完整渲染流程——并行生成各分镜片段、拼接、烧录字幕、混入 BGM 并最终校验
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    ensure_binary("ffmpeg")
    ensure_binary("ffprobe")

    video_encoder = resolve_video_encoder(gpu)
    manifest = normalize_manifest(json.loads(manifest_path.read_text()))
    validate_manifest(manifest)
    work_dir = project_dir / ".render_tmp"
    work_dir.mkdir(parents=True, exist_ok=True)

    output_path = validate_manifest_paths(project_dir, manifest)
    captions = resolve_project_path(project_dir, manifest["captionsFile"], "Captions file")
    prepare_manifest_media(project_dir, work_dir, manifest)

    total_shots = len(manifest["shots"])
    clips: list[Path | None] = [None] * total_shots
    max_workers = min(4, total_shots) if total_shots > 1 else 1
    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = {
            executor.submit(
                make_clip, project_dir, work_dir, shot, manifest["width"], manifest["height"], index, video_encoder
            ): index
            for index, shot in enumerate(manifest["shots"])
        }
        for future in as_completed(futures):
            idx = futures[future]
            clips[idx] = future.result()
            print(f"Clip {idx + 1}/{total_shots} rendered", flush=True)

    concat_file = work_dir / "concat.txt"
    concat_file.write_text(
        "".join(
            f"file '{clip.as_posix().replace(chr(39), chr(39) + chr(92) + chr(39) + chr(39))}'\n"
            for clip in clips
        )
    )
    merged = work_dir / "merged.mp4"
    try:
        run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(concat_file), "-c", "copy", str(merged)])
    except RuntimeError:
        warn("stream-copy concat failed; retrying with re-encode")
        run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                str(concat_file),
                "-c:v",
                "libx264",
                "-c:a",
                "aac",
                "-pix_fmt",
                "yuv420p",
                str(merged),
            ]
        )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    # 字幕不再直接烧 captions.srt：先按成片分辨率转成带 PlayRes 的 ASS，样式才是确定的像素值。
    # 转换失败（文件读不了）时 prepare_caption_file 已经告警过，这里按「没有字幕」继续。
    caption_file = prepare_caption_file(captions, work_dir, manifest["width"], manifest["height"]) if captions.exists() else None
    if caption_file:
        try:
            run(build_subtitle_burn_command(merged, caption_file, output_path))
        except RuntimeError as exc:
            warn(f"subtitle burn-in failed; continuing without subtitles: {exc}")
            shutil.copyfile(merged, output_path)
    else:
        shutil.copyfile(merged, output_path)

    # 「本片有没有人声」决定 BGM 该站什么位置：有旁白就当配角压到 -24 LUFS，
    # 全程无人声（纯标题卡/只有环境声）时它就是主体，压到 -24 会让整片听着像没声音。
    # 质检的静音判定也看它，所以只算一次，两处用同一个事实。
    has_voice = any(shot.get("audioPath") for shot in manifest["shots"])

    bgm = find_bgm(project_dir)
    if bgm:
        print(f"Mixing BGM: {bgm.name}", flush=True)
        with_bgm = work_dir / "with_bgm.mp4"
        print(f"Analyzing BGM loudness: target {bgm_target_lufs(has_voice)} LUFS", flush=True)
        loudness = measure_bgm_loudness(bgm, bgm_target_lufs(has_voice))
        # 字幕可以降级、BGM 不可以，这个不对称是有意的：
        # 字幕缺失只是少了一层可选信息，而成片「有音乐」是用户上传/生成 BGM 的全部目的；
        # 静默吞掉混音失败，用户会拿到一条没有音乐的片子却以为一切正常——这比直接失败难查得多。
        # 因此这里不 catch：混音失败让渲染阶段真正失败，日志与界面都能看到原因。
        run(build_bgm_mix_command(output_path, bgm, with_bgm, loudness, has_voice))
        shutil.move(str(with_bgm), str(output_path))

    validate_output_video(output_path, manifest["width"], manifest["height"])

    # 质检放在最后：这里拿到的就是用户要下载的那条片子，黑屏/无声/时长偏差都在这条上验证。
    # 它只告警不抛错——渲染成功但画面有瑕疵时，用户更需要「片子 + 一句说明」，而不是一个失败。
    expected_seconds = sum(float(shot.get("durationSeconds") or 0) for shot in manifest["shots"])
    run_quality_check(output_path, expected_seconds, has_voice=has_voice)

    return output_path


def find_bgm(project_dir: Path) -> Path | None:
    """
    功能：在项目 audio 目录下按支持的扩展名查找 BGM 音频文件
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    for ext in ("mp3", "wav", "aac", "m4a", "ogg"):
        candidate = project_dir / "audio" / f"bgm.{ext}"
        if candidate.exists():
            return candidate
    return None


def main() -> int:
    """
    功能：命令行入口，解析参数并执行渲染，失败时输出错误并返回非零退出码
    @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--project-dir", required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--gpu", action="store_true", default=False, help="Enable GPU-accelerated encoding")
    args = parser.parse_args()

    project_dir = Path(args.project_dir).resolve()
    manifest_path = Path(args.manifest).resolve()

    try:
        output = render(project_dir, manifest_path, gpu=args.gpu)
    except Exception as exc:  # noqa: BLE001
        print(str(exc), file=sys.stderr)
        return 1

    print(str(output))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
