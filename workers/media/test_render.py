#!/usr/bin/env python3
"""Unit tests for render.py pure functions (no ffmpeg required).

@author zhangbaohong
@date 2026-09-17
@see https://github.com/1241751430/AIVideo.git
"""
import unittest
from tempfile import NamedTemporaryFile, TemporaryDirectory
from pathlib import Path
from unittest.mock import patch

from render import (
    BGM_FALLBACK_GAIN,
    BGM_SOLO_LUFS,
    BGM_TARGET_LUFS,
    QC_BLACK_MIN_DURATION,
    QC_DURATION_TOLERANCE_RATIO,
    QC_SILENCE_MIN_DURATION,
    QC_SILENCE_NOISE,
    bgm_target_lufs,
    build_black_detect_command,
    build_bgm_mix_command,
    build_caption_ass,
    build_clip_command,
    build_image_prepare_command,
    build_silence_detect_command,
    build_subtitle_burn_command,
    build_title_card_fallback_command,
    compute_caption_layout,
    describe_quality_issues,
    escape_ass_text,
    escape_drawtext,
    escape_filter_path,
    find_bgm,
    format_ass_timestamp,
    has_audio_stream,
    make_clip,
    normalize_positive_number,
    normalize_manifest,
    parse_black_intervals,
    parse_loudnorm_measurement,
    parse_silence_intervals,
    parse_srt_cues,
    prepare_manifest_media,
    resolve_media_path,
    resolve_project_path,
    validate_output_video,
    validate_manifest,
    validate_manifest_paths,
)


class TestEscapeDrawtext(unittest.TestCase):
    def test_colon(self):
        """
        功能：验证冒号按 drawtext 规则被转义
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(escape_drawtext("a:b"), "a\\:b")

    def test_backslash(self):
        """
        功能：验证反斜杠被双倍转义
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(escape_drawtext("a\\b"), "a\\\\b")

    def test_single_quote(self):
        """
        功能：验证单引号被转义
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(escape_drawtext("it's"), "it\\'s")

    def test_percent(self):
        """
        功能：验证百分号被转义为双百分号
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(escape_drawtext("50%"), "50%%")


class TestEscapeFilterPath(unittest.TestCase):
    def test_brackets(self):
        """
        功能：验证路径中的方括号被转义
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(escape_filter_path("[a]"), "\\[a\\]")

    def test_comma(self):
        """
        功能：验证路径中的逗号被转义
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(escape_filter_path("a,b"), "a\\,b")


class TestResolveMediaPath(unittest.TestCase):
    def test_none(self):
        """
        功能：验证 None 路径解析结果为 None
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertIsNone(resolve_media_path(Path("/p"), None))

    def test_empty(self):
        """
        功能：验证空字符串路径解析结果为 None
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertIsNone(resolve_media_path(Path("/p"), ""))

    def test_relative(self):
        """
        功能：验证相对路径与项目目录拼接为绝对路径
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(resolve_media_path(Path("/p"), "audio/x.wav"), "/p/audio/x.wav")

    def test_absolute(self):
        """
        功能：验证绝对路径原样返回
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(resolve_media_path(Path("/p"), "/tmp/x.wav"), "/tmp/x.wav")


class TestResolveProjectPath(unittest.TestCase):
    def test_stays_within(self):
        """
        功能：验证项目内路径可正常解析且保持在项目目录内
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        result = resolve_project_path(Path("/app/project/demo"), "output/final.mp4", "Output")
        self.assertTrue(str(result).startswith("/app/project/demo"))

    def test_escapes_project(self):
        """
        功能：验证越出项目边界的穿越路径被拒绝
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with self.assertRaises(RuntimeError):
            resolve_project_path(Path("/app/project/demo"), "../../etc/passwd", "Bad")


class TestBuildClipCommand(unittest.TestCase):
    def test_title_card_has_duration_and_drawtext(self):
        """
        功能：验证标题卡命令含 lavfi 背景、drawtext 绘制与基础编码参数
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", None, None
        )
        self.assertIn("-f", cmd)
        self.assertIn("lavfi", cmd)
        self.assertIn("-shortest", cmd)
        self.assertIn("libx264", cmd)
        self.assertIn("-r", cmd)
        self.assertIn("30", cmd)
        self.assertIn("-crf", cmd)
        self.assertIn("20", cmd)
        self.assertIn("geq=", " ".join(cmd))
        self.assertIn("box=1", " ".join(cmd))

    @patch("os.path.exists", return_value=True)
    def test_image_has_loop_t_and_motion(self, _mock):
        """
        功能：验证图片命令含循环输入、时长限制与 zoompan 动效滤镜
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", "/tmp/img.png", None
        )
        self.assertIn("-loop", cmd)
        self.assertIn("-t", cmd)
        t_index = cmd.index("-t")
        self.assertEqual(cmd[t_index + 1], "5")
        filter_index = cmd.index("-vf")
        self.assertIn("zoompan", cmd[filter_index + 1])
        self.assertIn("fade=t=in", cmd[filter_index + 1])
        self.assertIn("fade=t=out", cmd[filter_index + 1])

    @patch("os.path.exists", return_value=True)
    def test_cut_shot_skips_fades(self, _mock):
        """
        功能：验证硬切镜（transition=cut）不叠淡入淡出，否则每个切点前后会黑 0.35 秒
        @author zhangbaohong  @date 2026-11-02  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", "/tmp/img.png", None,
            "libx264", "image", "cut",
        )
        filters = cmd[cmd.index("-vf") + 1]
        self.assertNotIn("fade=", filters)
        self.assertIn("zoompan", filters)
        self.assertIn("format=yuv420p", filters)

    @patch("os.path.exists", return_value=True)
    def test_video_asset_cut_skips_fades(self, _mock):
        """
        功能：验证视频素材的硬切镜同样不叠淡入淡出
        @author zhangbaohong  @date 2026-11-02  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", "/tmp/scene.mp4", None,
            "libx264", "video", "cut",
        )
        filters = cmd[cmd.index("-vf") + 1]
        self.assertNotIn("fade=", filters)
        self.assertIn("fps=30", filters)

    @patch("os.path.exists", return_value=True)
    def test_fade_and_unknown_transition_keep_fades(self, _mock):
        """
        功能：验证 fade 与未知转场值都按淡入淡出处理——老清单没有该字段时成片必须与升级前一致
        @author zhangbaohong  @date 2026-11-02  @see https://github.com/1241751430/AIVideo.git
        """
        for transition in ("fade", "cross-dissolve"):
            with self.subTest(transition=transition):
                cmd = build_clip_command(
                    Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", "/tmp/img.png", None,
                    "libx264", "image", transition,
                )
                filters = cmd[cmd.index("-vf") + 1]
                self.assertIn("fade=t=in", filters)
                self.assertIn("fade=t=out", filters)

    def test_clip_command_uses_stable_audio_and_faststart_settings(self):
        """
        功能：验证片段命令固定采样率、码率并启用 faststart
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", None, None
        )
        self.assertIn("-ar", cmd)
        self.assertIn("48000", cmd)
        self.assertIn("-b:a", cmd)
        self.assertIn("192k", cmd)
        self.assertIn("+faststart", cmd)

    @patch("os.path.exists", return_value=True)
    def test_image_with_audio_pads_to_exact_duration_no_shortest(self, _mock):
        """
        功能：验证图片配旁白时用 apad 补齐到精确时长且不使用 -shortest
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        # Narration is usually shorter than the planned shot. Using -shortest
        # here would trim the clip to the audio and desync the fixed-length
        # caption timeline, so the image+audio branch must pad the audio to
        # silence and pin the output to exactly -t duration instead.
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", "/tmp/img.png", "/tmp/narr.wav"
        )
        self.assertNotIn("-shortest", cmd)
        self.assertIn("-af", cmd)
        self.assertEqual(cmd[cmd.index("-af") + 1], "apad")
        # The output is pinned to exactly the planned duration: the -t that
        # follows -af apad carries the shot duration.
        self.assertEqual(cmd[cmd.index("-t", cmd.index("-af")) + 1], "5")

    @patch("os.path.exists", return_value=True)
    def test_video_asset_with_audio_pads_to_exact_duration(self, _mock):
        """
        功能：验证视频素材配旁白时循环补齐并固定输出时长
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"),
            1080,
            1920,
            "6",
            "Hello",
            "/tmp/scene.mp4",
            "/tmp/narr.wav",
            "libx264",
            "video",
        )
        self.assertIn("-stream_loop", cmd)
        self.assertNotIn("-shortest", cmd)
        self.assertIn("apad", cmd)
        self.assertEqual(cmd[cmd.index("-t", cmd.index("-af")) + 1], "6")

    def test_title_card_branch_keeps_shortest(self):
        """
        功能：验证标题卡分支保留 -shortest 且不追加 apad
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        # No visual asset: both streams are already duration-bound, so the
        # title-card branch keeps -shortest (and must not gain -af apad).
        cmd = build_clip_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", "Hello", None, "/tmp/narr.wav"
        )
        self.assertIn("-shortest", cmd)
        self.assertNotIn("apad", cmd)

    def test_title_card_fallback_has_no_drawtext(self):
        """
        功能：验证兜底标题卡命令不含 drawtext 且使用 libx264
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_title_card_fallback_command(
            Path("/tmp/clip.mp4"), 1080, 1920, "5", None
        )
        self.assertNotIn("drawtext", " ".join(cmd))
        self.assertIn("libx264", cmd)
        self.assertIn("-crf", cmd)

    def test_subtitle_burn_command_uses_prepared_caption_file(self):
        """
        功能：验证字幕烧录命令直接吃已排好版的字幕文件，不再用 force_style 让 libass 猜样式
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_subtitle_burn_command(Path("/tmp/in.mp4"), Path("/tmp/captions.ass"), Path("/tmp/out.mp4"))
        joined = " ".join(cmd)
        self.assertIn("subtitles=", joined)
        self.assertIn("/tmp/captions.ass", joined)
        # 样式已写进 ASS 的 Style 行：再传 force_style 会覆盖它，等于把排版改回旧的猜法。
        self.assertNotIn("force_style", joined)

    def test_bgm_mix_command_ducks_music_under_voice(self):
        """
        功能：验证 BGM 混音命令先做响度归一、再侧链压缩让人声优先，最后限幅防削顶
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_bgm_mix_command(Path("/tmp/in.mp4"), Path("/tmp/bgm.mp3"), Path("/tmp/out.mp4"))
        joined = " ".join(cmd)
        self.assertIn("sidechaincompress", joined)
        self.assertIn("duration=first", joined)
        self.assertIn("alimiter", joined)
        # amix 缺省会把两路平均，把刚归一的 BGM 又压低一半，必须显式关掉。
        self.assertIn("normalize=0", joined)

    def test_bgm_mix_command_normalizes_to_target_loudness(self):
        """
        功能：验证测量结果就位时用线性 loudnorm 把 BGM 拉到目标响度，而不是靠固定衰减系数
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        loudness = {
            "input_i": "-31.20",
            "input_tp": "-2.10",
            "input_lra": "6.40",
            "input_thresh": "-41.30",
            "target_offset": "0.50",
        }
        joined = " ".join(build_bgm_mix_command(Path("/tmp/in.mp4"), Path("/tmp/bgm.mp3"), Path("/tmp/out.mp4"), loudness))
        self.assertIn(f"loudnorm=I={BGM_TARGET_LUFS}", joined)
        self.assertIn("measured_I=-31.20", joined)
        self.assertIn("measured_thresh=-41.30", joined)
        self.assertIn("linear=true", joined)
        # 有了测量值就不该再叠一层固定衰减，否则两级衰减会让音乐小到听不见。
        self.assertNotIn(f"volume={BGM_FALLBACK_GAIN}", joined)

    def test_bgm_mix_command_falls_back_when_measurement_missing(self):
        """
        功能：验证测量不可用时退回旧的固定衰减，成片仍有音乐（宁可响度不准也不静音）
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        joined = " ".join(
            build_bgm_mix_command(Path("/tmp/in.mp4"), Path("/tmp/bgm.mp3"), Path("/tmp/out.mp4"), None)
        )
        self.assertIn(f"volume={BGM_FALLBACK_GAIN}", joined)
        self.assertNotIn("loudnorm", joined)
        self.assertIn("sidechaincompress", joined)

    def test_bgm_target_depends_on_voice(self):
        """
        功能：验证有人声时 BGM 压低当配角，无人声时抬高当主体
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(bgm_target_lufs(True), BGM_TARGET_LUFS)
        self.assertEqual(bgm_target_lufs(False), BGM_SOLO_LUFS)
        self.assertLess(float(BGM_SOLO_LUFS), 0)
        self.assertNotEqual(BGM_SOLO_LUFS, BGM_TARGET_LUFS)
        joined = " ".join(
            build_bgm_mix_command(
                Path("/tmp/in.mp4"),
                Path("/tmp/bgm.mp3"),
                Path("/tmp/out.mp4"),
                {"input_i": "-20", "input_tp": "-1", "input_lra": "5", "input_thresh": "-30"},
                has_voice=False,
            )
        )
        self.assertIn(f"loudnorm=I={BGM_SOLO_LUFS}", joined)

    def test_image_prepare_command_outputs_png(self):
        """
        功能：验证图片准备命令输出单帧 PNG
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        cmd = build_image_prepare_command("/tmp/input.webp", Path("/tmp/out.png"))
        self.assertIn("-frames:v", cmd)
        self.assertIn("format=rgba", cmd)
        self.assertEqual(cmd[-1], "/tmp/out.png")


class TestManifestValidation(unittest.TestCase):
    def test_rejects_empty_shots(self):
        """
        功能：验证空分镜列表的清单被拒绝
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with self.assertRaises(RuntimeError):
            validate_manifest({"width": 1080, "height": 1920, "shots": []})

    def test_rejects_invalid_duration(self):
        """
        功能：验证非正数的分镜时长被拒绝
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with self.assertRaises(RuntimeError):
            normalize_positive_number(0, "duration")

    def test_normalizes_valid_duration(self):
        """
        功能：验证合法时长被规范化到三位小数
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        manifest = {"width": 1080, "height": 1920, "shots": [{"durationSeconds": 1.23456}]}
        validate_manifest(manifest)
        self.assertEqual(manifest["shots"][0]["durationSeconds"], 1.235)


class TestNormalizeManifest(unittest.TestCase):
    def test_merges_state_into_input_shots(self):
        """
        功能：验证新格式（input/state 分节）按 shotId 把执行状态合并回每镜入参
        @author zhangbaohong  @date 2026-10-27  @see https://github.com/1241751430/AIVideo.git
        """
        raw = {
            "version": 1,
            "input": {
                "width": 1080,
                "height": 1920,
                "shots": [
                    {"shotId": "s1", "durationSeconds": 3},
                    {"shotId": "s2", "durationSeconds": 3},
                ],
            },
            "state": {
                "shots": {
                    "s1": {"assetKind": "image", "assetPath": "assets/s1.png", "audioPath": "audio/s1.wav"},
                    "s2": {"assetKind": "video", "assetPath": "assets/s2.mp4"},
                }
            },
        }
        manifest = normalize_manifest(raw)
        self.assertEqual(manifest["width"], 1080)
        first, second = manifest["shots"]
        self.assertEqual(first["assetKind"], "image")
        self.assertEqual(first["assetPath"], "assets/s1.png")
        self.assertEqual(first["audioPath"], "audio/s1.wav")
        self.assertNotIn("audioPath", second)
        self.assertEqual(second["assetPath"], "assets/s2.mp4")
        self.assertNotIn("version", manifest)

    def test_state_order_follows_input_not_state(self):
        """
        功能：验证镜头顺序只看 input.shots，state 按 id 绑定（重排后状态仍跟随各自 shotId）
        @author zhangbaohong  @date 2026-10-27  @see https://github.com/1241751430/AIVideo.git
        """
        raw = {
            "input": {"width": 1080, "height": 1920, "shots": [{"shotId": "s2"}, {"shotId": "s1"}]},
            "state": {"shots": {"s1": {"assetKind": "image", "assetPath": "a.png"}, "s2": {"assetKind": "video"}}},
        }
        manifest = normalize_manifest(raw)
        self.assertEqual([shot["shotId"] for shot in manifest["shots"]], ["s2", "s1"])
        self.assertEqual(manifest["shots"][1]["assetPath"], "a.png")

    def test_missing_state_falls_back_to_generated_card(self):
        """
        功能：验证缺少状态条目的镜头按未生成的标题卡处理
        @author zhangbaohong  @date 2026-10-27  @see https://github.com/1241751430/AIVideo.git
        """
        raw = {"input": {"width": 1080, "height": 1920, "shots": [{"shotId": "s1"}]}}
        shot = normalize_manifest(raw)["shots"][0]
        self.assertEqual(shot["assetKind"], "generated-card")
        self.assertNotIn("assetPath", shot)

    def test_legacy_flat_manifest_passes_through(self):
        """
        功能：验证老格式（顶层直接是 shots）原样返回，不补默认字段、不丢未知字段
        @author zhangbaohong  @date 2026-10-27  @see https://github.com/1241751430/AIVideo.git
        """
        legacy = {"width": 1080, "height": 1920, "shots": [{"shotId": "s1"}], "extra": "keep"}
        self.assertIs(normalize_manifest(legacy), legacy)

    def test_rejects_non_object(self):
        """
        功能：验证非对象清单被拒绝
        @author zhangbaohong  @date 2026-10-27  @see https://github.com/1241751430/AIVideo.git
        """
        with self.assertRaises(RuntimeError):
            normalize_manifest([])


class TestFallbacks(unittest.TestCase):
    @patch("render.os.path.exists", return_value=True)
    @patch("render.run")
    def test_image_or_audio_clip_failure_falls_back_to_plain_title_card_with_silent_audio(self, run_mock, _exists_mock):
        """
        功能：验证图片或音频渲染失败时回退为带静音音轨的纯标题卡
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        run_mock.side_effect = [RuntimeError("bad image"), None]
        clip = make_clip(
            Path("/project"),
            Path("/work"),
            {"durationSeconds": 5, "assetPath": "bad.png", "audioPath": "bad.aiff", "title": "Title"},
            1080,
            1920,
            0,
        )
        self.assertEqual(clip, Path("/work/clip_000.mp4"))
        self.assertEqual(run_mock.call_count, 2)
        fallback_command = " ".join(run_mock.call_args_list[1].args[0])
        self.assertNotIn("drawtext", fallback_command)
        self.assertNotIn("bad.aiff", fallback_command)
        self.assertIn("anullsrc", fallback_command)

    @patch("render.os.path.exists", return_value=True)
    @patch("render.run")
    def test_make_clip_forwards_transition_to_filter(self, run_mock, _exists_mock):
        """
        功能：验证 make_clip 把镜头声明的 transition 透传到滤镜——cut 硬切、缺省按 fade
        @author zhangbaohong  @date 2026-11-02  @see https://github.com/1241751430/AIVideo.git
        """
        run_mock.return_value = None
        make_clip(
            Path("/project"),
            Path("/work"),
            {"durationSeconds": 5, "assetPath": "assets/a.png", "transition": "cut"},
            1080,
            1920,
            0,
        )
        cut_command = run_mock.call_args_list[0].args[0]
        self.assertNotIn("fade=", cut_command[cut_command.index("-vf") + 1])

        run_mock.reset_mock()
        make_clip(
            Path("/project"),
            Path("/work"),
            {"durationSeconds": 5, "assetPath": "assets/a.png"},
            1080,
            1920,
            0,
        )
        legacy_command = run_mock.call_args_list[0].args[0]
        self.assertIn("fade=t=out", legacy_command[legacy_command.index("-vf") + 1])

    @patch("render.run")
    @patch("render.has_audio_stream", return_value=False)
    def test_prepare_manifest_media_normalizes_images_and_drops_bad_audio(self, _audio_mock, run_mock):
        """
        功能：验证素材预处理将图片归一化为 PNG 并丢弃无有效流的音频
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with TemporaryDirectory() as tmp:
            project_dir = Path(tmp) / "project"
            work_dir = project_dir / ".render_tmp"
            image = project_dir / "assets" / "ref.webp"
            audio = project_dir / "audio" / "bad.aiff"
            image.parent.mkdir(parents=True)
            audio.parent.mkdir(parents=True)
            image.write_bytes(b"image")
            audio.write_bytes(b"audio")
            manifest = {
                "shots": [
                    {
                        "assetPath": "assets/ref.webp",
                        "audioPath": "audio/bad.aiff",
                    }
                ]
            }
            prepare_manifest_media(project_dir, work_dir, manifest)
            self.assertTrue(str(manifest["shots"][0]["assetPath"]).endswith("shot_000.png"))
            self.assertIsNone(manifest["shots"][0]["audioPath"])
            self.assertEqual(run_mock.call_count, 1)

    def test_prepare_manifest_media_drops_missing_image(self):
        """
        功能：验证素材预处理会丢弃不存在的图片路径
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with TemporaryDirectory() as tmp:
            project_dir = Path(tmp) / "project"
            manifest = {"shots": [{"assetPath": "assets/missing.png"}]}
            prepare_manifest_media(project_dir, project_dir / ".render_tmp", manifest)
            self.assertIsNone(manifest["shots"][0]["assetPath"])


class TestOutputValidation(unittest.TestCase):
    def test_accepts_valid_video_probe(self):
        """
        功能：验证探测结果分辨率与时长匹配时输出校验通过
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with NamedTemporaryFile() as tmp:
            tmp.write(b"video")
            tmp.flush()
            with patch(
                "render.probe_video",
                return_value={
                    "format": {"duration": "5.0"},
                    "streams": [{"codec_type": "video", "width": 1080, "height": 1920}],
                },
            ):
                validate_output_video(Path(tmp.name), 1080, 1920)

    def test_rejects_resolution_mismatch(self):
        """
        功能：验证分辨率不匹配的输出视频被拒绝
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with NamedTemporaryFile() as tmp:
            tmp.write(b"video")
            tmp.flush()
            with patch(
                "render.probe_video",
                return_value={
                    "format": {"duration": "5.0"},
                    "streams": [{"codec_type": "video", "width": 720, "height": 1280}],
                },
            ):
                with self.assertRaises(RuntimeError):
                    validate_output_video(Path(tmp.name), 1080, 1920)

    def test_has_audio_stream_requires_positive_duration(self):
        """
        功能：验证音频流必须具有正时长才算有效
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with patch(
            "render.probe_media",
            return_value={
                "format": {"duration": "0"},
                "streams": [{"codec_type": "audio", "duration": "0"}],
            },
        ):
            self.assertFalse(has_audio_stream(Path("/tmp/audio.aiff")))


class TestManifestPathBoundary(unittest.TestCase):
    def _manifest(self, **shot_extra):
        """
        功能：构造用于路径边界测试的清单夹具
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        shot = {"assetPath": "assets/scene.mp4", "audioPath": "audio/scene.wav"}
        shot.update(shot_extra)
        return {
            "width": 1080,
            "height": 1920,
            "outputFile": "output/final.mp4",
            "captionsFile": "captions/captions.srt",
            "shots": [shot],
        }

    def test_accepts_relative_paths(self):
        """
        功能：验证项目内的相对路径清单通过校验
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with TemporaryDirectory() as tmp:
            validate_manifest_paths(Path(tmp), self._manifest())

    def test_rejects_traversal(self):
        """
        功能：验证穿越出项目目录的视频素材路径被拒绝
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with TemporaryDirectory() as tmp:
            manifest = self._manifest(assetPath="../outside/evil.mp4", assetKind="video")
            with self.assertRaises(RuntimeError):
                validate_manifest_paths(Path(tmp), manifest)

    def test_gates_video_asset_only(self):
        """
        功能：验证仅视频素材受项目边界检查约束
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        with TemporaryDirectory() as tmp:
            # Reference images may live outside the project (user-supplied);
            # only video assets are boundary-checked.
            validate_manifest_paths(
                Path(tmp), self._manifest(assetPath="/tmp/user-ref.png", assetKind="image")
            )


class TestFindBgm(unittest.TestCase):
    def test_no_bgm(self):
        """
        功能：验证无 BGM 文件时返回 None
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertIsNone(find_bgm(Path("/nonexistent")))

    @patch("render.Path.exists", return_value=True)
    def test_finds_mp3(self, _mock):
        """
        功能：验证能在 audio 目录下找到 bgm.mp3 文件
        @author zhangbaohong  @date 2026-09-17  @see https://github.com/1241751430/AIVideo.git
        """
        result = find_bgm(Path("/project"))
        self.assertIsNotNone(result)
        self.assertTrue(str(result).endswith("bgm.mp3"))


class TestCaptionLayout(unittest.TestCase):
    def test_portrait_landscape_font_scales_with_height(self):
        """
        功能：验证字号按画面高度等比放大，竖屏与横屏得到不同的像素但同样比例
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        portrait = compute_caption_layout(1080, 1920)
        landscape = compute_caption_layout(1920, 1080)
        # 同样 9:16 / 16:9 的两种成片，字号必须随高度走，而不是写死一个数
        self.assertAlmostEqual(portrait["fontSize"] / 1920, landscape["fontSize"] / 1080, delta=0.005)
        self.assertGreater(portrait["fontSize"], landscape["fontSize"])

    def test_portrait_keeps_more_bottom_safe_area(self):
        """
        功能：验证竖屏底边距比横屏更大——竖屏成片底部有平台的操作栏
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        portrait = compute_caption_layout(1080, 1920)
        landscape = compute_caption_layout(1920, 1080)
        self.assertGreater(portrait["marginV"] / 1920, landscape["marginV"] / 1080)

    def test_outline_follows_font_size_and_is_bounded(self):
        """
        功能：验证描边随字号放大但被上下限夹住，极小或极大画布都不会算出荒谬的边宽
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        tiny = compute_caption_layout(144, 256)
        huge = compute_caption_layout(4320, 7680)
        self.assertGreaterEqual(tiny["outline"], 2)
        self.assertLessEqual(huge["outline"], 8)
        self.assertLess(tiny["outline"], huge["outline"])

    def test_degenerate_dimensions_do_not_crash(self):
        """
        功能：验证坏清单里的零/负尺寸不会除零或算出负数字号
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        layout = compute_caption_layout(0, 0)
        self.assertGreater(layout["fontSize"], 0)
        self.assertGreater(layout["marginV"], 0)
        self.assertGreater(layout["marginH"], 0)


class TestSrtToAss(unittest.TestCase):
    SRT = (
        "1\n00:00:00,000 --> 00:00:02,500\n第一句台词\n\n"
        "2\n00:00:02,500 --> 00:00:05,000\n第二句\n换行也算\n\n"
    )

    def test_parses_cues_and_skips_broken_blocks(self):
        """
        功能：验证 SRT 解析能处理索引、毫秒与坏块（时间倒挂/非时间行整块丢弃）
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        cues = parse_srt_cues(self.SRT + "3\n00:00:09,000 --> 00:00:08,000\n倒挂\n\n乱码块\n")
        self.assertEqual(len(cues), 2)
        self.assertAlmostEqual(cues[0]["start"], 0.0)
        self.assertAlmostEqual(cues[0]["end"], 2.5)
        self.assertEqual(cues[1]["text"], "第二句\n换行也算")

    def test_timestamp_rounding_keeps_centiseconds_in_range(self):
        """
        功能：验证 ASS 时间戳用百分秒且进位后不会出现 100
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(format_ass_timestamp(0), "0:00:00.00")
        self.assertEqual(format_ass_timestamp(2.5), "0:00:02.50")
        self.assertEqual(format_ass_timestamp(61.999), "0:01:02.00")
        # 小时位也要正确进位（毫秒源数据取 6ms，避开 x.xx5 的浮点表示误差）
        self.assertEqual(format_ass_timestamp(3661.006), "1:01:01.01")

    def test_ass_declares_playres_equal_to_output(self):
        """
        功能：验证 ASS 把 PlayResX/Y 写成成片尺寸——这是字号与边距成为真实像素的前提
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        cues = [{"start": 0.0, "end": 2.0, "text": "你好"}]
        ass = build_caption_ass(cues, 1080, 1920)
        self.assertIn("PlayResX: 1080", ass)
        self.assertIn("PlayResY: 1920", ass)
        self.assertIn("[V4+ Styles]", ass)
        self.assertIn("[Events]", ass)
        self.assertIn("Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,你好", ass)
        layout = compute_caption_layout(1080, 1920)
        # 关键词 Style 行必须带上算出来的字号与底边距，否则 PlayRes 只是一句空话
        self.assertIn(f",{layout['fontSize']},", ass)
        self.assertIn(f",{layout['marginV']}", ass)

    def test_escape_blocks_ass_override_tags(self):
        """
        功能：验证花括号被转义：台词里的 {\\an8} 这类 ASS 覆盖标签不能真的生效
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        self.assertEqual(escape_ass_text("{\\an8}顶"), "\\{\\\\an8\\}顶")
        self.assertEqual(escape_ass_text("上\n下"), "上\\N下")
        ass = build_caption_ass([{"start": 0.0, "end": 1.0, "text": "{\\an8}"}], 1080, 1920)
        # 正文里不应留下可被 libass 识别的裸 {\an8} 标签
        dialogue = next(line for line in ass.splitlines() if line.startswith("Dialogue:"))
        self.assertNotIn("{\\an8}", dialogue)


class TestLoudnormMeasurement(unittest.TestCase):
    def test_extracts_json_from_stderr_noise(self):
        """
        功能：验证能从 loudnorm 混杂在 stderr 的统计里挑出测量 JSON
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        text = (
            'frame=  100 fps=0.0\n{\n  "input_i" : "-31.20",\n  "input_tp" : "-2.10",\n'
            '  "input_lra" : "6.40",\n  "input_thresh" : "-41.30",\n  "target_offset" : "0.50"\n}\n'
            'frame=  200 fps=10\n'
        )
        measurement = parse_loudnorm_measurement(text)
        self.assertIsNotNone(measurement)
        self.assertEqual(measurement["input_i"], "-31.20")
        self.assertEqual(measurement["target_offset"], "0.50")

    def test_inf_and_missing_fields_are_unusable(self):
        """
        功能：验证 -inf（静音曲子）与缺字段都判为测量不可用，交给固定衰减兜底
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        silent = '{"input_i" : "-inf", "input_tp" : "-inf", "input_lra" : "0.00", "input_thresh" : "-inf"}'
        self.assertIsNone(parse_loudnorm_measurement(silent))
        partial = '{"input_i" : "-20.00", "input_tp" : "-1.00"}'
        self.assertIsNone(parse_loudnorm_measurement(partial))
        self.assertIsNone(parse_loudnorm_measurement("no json here"))


class TestQualityCheck(unittest.TestCase):
    def test_detect_commands_carry_thresholds(self):
        """
        功能：验证黑屏/静音检测命令带上阈值——阈值写死在滤镜串里，一旦改丢就变成「什么也测不出」
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        black = build_black_detect_command(Path("/tmp/final.mp4"))
        joined_black = " ".join(black)
        self.assertIn(f"blackdetect=d={QC_BLACK_MIN_DURATION}", joined_black)
        self.assertIn("pic_th=0.98", joined_black)
        # -an：黑屏检测不需要音频，省掉一条解码链
        self.assertIn("-an", black)
        self.assertEqual(black[-2:], ["null", "-"])

        silence = build_silence_detect_command(Path("/tmp/final.mp4"))
        joined_silence = " ".join(silence)
        self.assertIn(f"silencedetect=noise={QC_SILENCE_NOISE}", joined_silence)
        self.assertIn(f"d={QC_SILENCE_MIN_DURATION}", joined_silence)
        # -vn：静音检测只需音频
        self.assertIn("-vn", silence)
        self.assertEqual(silence[-2:], ["null", "-"])

    def test_parse_black_intervals_pairs_start_and_end(self):
        """
        功能：验证 blackdetect 日志能配对成区间，且 duration 缺失时用 end-start 兜底
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        log = (
            "[blackdetect @ 0x7f8] black_start:1.200 black_end:1.800 black_duration:0.600\n"
            "[blackdetect @ 0x7f8] black_start:5.000 black_end:6.000\n"
        )
        intervals = parse_black_intervals(log)
        self.assertEqual(len(intervals), 2)
        self.assertAlmostEqual(intervals[0]["start"], 1.2)
        self.assertAlmostEqual(intervals[0]["duration"], 0.6)
        # 没有 black_duration 时按区间长度兜底
        self.assertAlmostEqual(intervals[1]["duration"], 1.0)

    def test_parse_black_intervals_handles_black_to_end(self):
        """
        功能：验证「黑到片尾」只有 black_start 没有 black_end 时也不丢，duration 记为 None
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        intervals = parse_black_intervals("[blackdetect @ 0x1] black_start:9.500\n")
        self.assertEqual(len(intervals), 1)
        self.assertAlmostEqual(intervals[0]["start"], 9.5)
        self.assertIsNone(intervals[0]["end"])
        self.assertIsNone(intervals[0]["duration"])
        self.assertEqual(parse_black_intervals("no blackdetect output"), [])

    def test_parse_silence_intervals_handles_negative_start(self):
        """
        功能：验证 silence_start 为负数（从 0 之前就开始静音）时夹到 0，未闭合区间同样保留
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        log = (
            "[silencedetect @ 0x1] silence_start: -0.005\n"
            "[silencedetect @ 0x1] silence_end: 3.000 | silence_duration: 3.005\n"
            "[silencedetect @ 0x1] silence_start: 12.000\n"
        )
        intervals = parse_silence_intervals(log)
        self.assertEqual(len(intervals), 2)
        self.assertEqual(intervals[0]["start"], 0.0)
        self.assertAlmostEqual(intervals[0]["duration"], 3.005)
        self.assertIsNone(intervals[1]["end"])
        self.assertAlmostEqual(intervals[1]["start"], 12.0)

    def test_describe_quality_issues_reports_black_and_duration(self):
        """
        功能：验证黑屏与时长偏差会被翻成人话，且时长偏差刚好等于 5% 时不算问题
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        interval = [{"start": 3.0, "end": 4.0, "duration": 1.0}]
        issues = describe_quality_issues(interval, [], 20.0, 20.0, has_voice=False)
        self.assertEqual(len(issues), 1)
        self.assertIn("3.0s", issues[0])
        self.assertIn("1.0s 纯黑", issues[0])

        # 恰好等于容差边界：不报（用 >，不是 >=）
        at_edge = 20.0 * (1 + QC_DURATION_TOLERANCE_RATIO)
        self.assertEqual(describe_quality_issues([], [], 20.0, at_edge, has_voice=False), [])
        beyond = describe_quality_issues([], [], 20.0, 20.0 * 1.2, has_voice=False)
        self.assertEqual(len(beyond), 1)
        self.assertIn("时长", beyond[0])

    def test_describe_quality_issues_ignores_silence_without_voice(self):
        """
        功能：验证没有旁白时不报静音——纯 BGM/纯标题卡的片子本来就不该有台词声
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        silence = [{"start": 2.0, "end": 5.0, "duration": 3.0}]
        self.assertEqual(describe_quality_issues([], silence, 10.0, 10.0, has_voice=False), [])
        issues = describe_quality_issues([], silence, 10.0, 10.0, has_voice=True)
        self.assertEqual(len(issues), 1)
        self.assertIn("无声段", issues[0])

    def test_describe_quality_issues_skips_duration_when_unknown(self):
        """
        功能：验证时长探测失败（actual=0）时不硬凑一条时长告警，只报已确认的黑屏
        @author zhangbaohong  @date 2026-11-03  @see https://github.com/1241751430/AIVideo.git
        """
        interval = [{"start": 1.0, "end": None, "duration": None}]
        issues = describe_quality_issues(interval, [], 10.0, 0.0, has_voice=True)
        self.assertEqual(len(issues), 1)
        self.assertIn("一直到结尾", issues[0])


if __name__ == "__main__":
    unittest.main()
