#!/usr/bin/env python3
"""
Craft Flow Official Flow Pack (Level 2): Naked-Eye 3D Pop-Out Poster & Motion MP4
Renders an editorial gallery / comic frame where the background stays clipped inside
the 3D frame while the RGBA foreground subject breaks cleanly OUTSIDE the border
with realistic depth drop shadow, optional SFX badge, and optional 30fps parallax MP4!
"""

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont


STYLES = {
    "warm-comic": {
        "bg": (239, 234, 224, 255),
        "dot": (214, 206, 193, 255),
        "frame_border": (20, 22, 26, 255),
        "inner_accent": (224, 70, 52, 255),
        "frame_shadow": (20, 18, 16, 115),
        "fg_shadow": (14, 12, 10, 145),
        "caption_bg": (20, 22, 26, 255),
        "caption_fg": (244, 239, 230, 255),
        "badge_bg": (224, 70, 52, 255),
        "badge_fg": (255, 251, 245, 255),
        "badge_stroke": (20, 22, 26, 255),
    },
    "obsidian-gallery": {
        "bg": (14, 15, 20, 255),
        "dot": (34, 38, 48, 255),
        "frame_border": (244, 239, 230, 230),
        "inner_accent": (227, 160, 72, 255),
        "frame_shadow": (0, 0, 0, 175),
        "fg_shadow": (0, 0, 0, 195),
        "caption_bg": (24, 27, 35, 245),
        "caption_fg": (244, 239, 230, 255),
        "badge_bg": (227, 160, 72, 255),
        "badge_fg": (14, 15, 20, 255),
        "badge_stroke": (244, 239, 230, 255),
    },
    "vermilion-editorial": {
        "bg": (20, 21, 27, 255),
        "dot": (44, 34, 36, 255),
        "frame_border": (224, 70, 52, 255),
        "inner_accent": (244, 239, 230, 220),
        "frame_shadow": (0, 0, 0, 180),
        "fg_shadow": (0, 0, 0, 195),
        "caption_bg": (224, 70, 52, 255),
        "caption_fg": (255, 250, 244, 255),
        "badge_bg": (244, 239, 230, 255),
        "badge_fg": (20, 21, 27, 255),
        "badge_stroke": (224, 70, 52, 255),
    },
}


def load_font(size: int):
    candidates = [
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Medium.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ]
    for fp in candidates:
        if os.path.exists(fp):
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                pass
    return ImageFont.load_default()


def build_backdrop(w: int, h: int, style: dict) -> Image.Image:
    im = Image.new("RGBA", (w, h), style["bg"])
    draw = ImageDraw.Draw(im)
    step = max(24, int(min(w, h) / 30))
    dot_r = max(1, int(step / 14))
    for y in range(step // 2, h, step):
        for x in range(step // 2, w, step):
            draw.ellipse((x - dot_r, y - dot_r, x + dot_r, y + dot_r), fill=style["dot"])
    return im


def make_drop_shadow(rgba_img: Image.Image, color: tuple, blur_radius: float) -> Image.Image:
    alpha = rgba_img.getchannel("A")
    shadow = Image.new("RGBA", rgba_img.size, (color[0], color[1], color[2], 0))
    scaled_alpha = alpha.point(lambda a: int(a * (color[3] / 255.0)))
    shadow.putalpha(scaled_alpha)
    if blur_radius > 0:
        shadow = shadow.filter(ImageFilter.GaussianBlur(radius=blur_radius))
    return shadow


def render_popout_frame(
    canvas_w: int,
    canvas_h: int,
    backdrop: Image.Image,
    bg_layer: Image.Image,
    fg_layers: list,
    style: dict,
    pop_scale: float,
    pop_lift_pct: float,
    shadow_depth: float,
    badge_text: str,
    caption_text: str,
    parallax_x: float = 0.0,
    parallax_y: float = 0.0,
) -> Image.Image:
    out = backdrop.copy()

    # Frame occupies clean inset region so foreground has dramatic pop-out room on all sides
    margin_x = int(canvas_w * 0.145)
    margin_top = int(canvas_h * 0.135)
    margin_bottom = int(canvas_h * 0.165)
    fx0 = margin_x + int(parallax_x * 6)
    fy0 = margin_top + int(parallax_y * 5)
    fw = canvas_w - margin_x * 2
    fh = canvas_h - margin_top - margin_bottom
    border_w = max(8, int(min(canvas_w, canvas_h) * 0.011))

    # 1. Outer frame drop shadow
    fsh = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
    fsh_draw = ImageDraw.Draw(fsh)
    fsh_draw.rectangle(
        (fx0 + 14, fy0 + 22, fx0 + fw + 14, fy0 + fh + 22),
        fill=style["frame_shadow"],
    )
    fsh = fsh.filter(ImageFilter.GaussianBlur(radius=22))
    out.alpha_composite(fsh)

    # 2. Clipped interior background with subtle counter-parallax shift
    bg_zoom = 1.12
    bg_w = max(fw + 8, int(fw * bg_zoom))
    bg_h = max(fh + 8, int(fh * bg_zoom))
    bg_resized = bg_layer.resize((bg_w, bg_h), Image.Resampling.LANCZOS)
    crop_cx = bg_w / 2 - parallax_x * fw * 0.035
    crop_cy = bg_h / 2 - parallax_y * fh * 0.03
    cx0 = int(max(0, min(bg_w - fw, crop_cx - fw / 2)))
    cy0 = int(max(0, min(bg_h - fh, crop_cy - fh / 2)))
    bg_clipped = bg_resized.crop((cx0, cy0, cx0 + fw, cy0 + fh))

    # Paste clipped background inside frame
    out.alpha_composite(bg_clipped, (fx0, fy0))

    # 3. Draw crisp gallery / comic border + inner accent hairline
    draw = ImageDraw.Draw(out)
    draw.rectangle((fx0, fy0, fx0 + fw, fy0 + fh), outline=style["frame_border"], width=border_w)
    inset = border_w + 5
    draw.rectangle(
        (fx0 + inset, fy0 + inset, fx0 + fw - inset, fy0 + fh - inset),
        outline=style["inner_accent"],
        width=max(2, border_w // 4),
    )

    # 4. Optional gallery caption strip underneath the frame
    if caption_text.strip():
        cap_h = max(34, int(canvas_h * 0.044))
        cap_y0 = fy0 + fh + max(10, int(canvas_h * 0.014))
        draw.rectangle((fx0, cap_y0, fx0 + fw, cap_y0 + cap_h), fill=style["caption_bg"])
        font = load_font(max(14, int(cap_h * 0.44)))
        bbox = draw.textbbox((0, 0), caption_text.strip(), font=font)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        draw.text(
            (fx0 + (fw - tw) / 2, cap_y0 + (cap_h - th) / 2 - 2),
            caption_text.strip(),
            fill=style["caption_fg"],
            font=font,
        )

    # 5. Composite each RGBA foreground layer POPPING OUT past the frame border!
    for idx, fg in enumerate(fg_layers):
        depth_factor = 1.0 + idx * 0.25
        # Scale relative to frame size * pop_scale so subject breaks outside frame cleanly
        fg_w = max(8, int(fw * pop_scale * (1.0 + idx * 0.03)))
        fg_h = max(8, int(fh * pop_scale * (1.0 + idx * 0.03)))
        fg_scaled = fg.resize((fg_w, fg_h), Image.Resampling.LANCZOS)

        lift_px = int(fh * (pop_lift_pct / 100.0))
        px_shift = int(parallax_x * fw * 0.065 * depth_factor)
        py_shift = int(parallax_y * fh * 0.055 * depth_factor)

        paste_x = int(fx0 + (fw - fg_w) / 2 + px_shift)
        paste_y = int(fy0 + (fh - fg_h) / 2 - lift_px + py_shift)

        # Realistic cast drop-shadow onto frame + outer backdrop
        sh_off_x = int(shadow_depth * 0.65 - parallax_x * 12)
        sh_off_y = int(shadow_depth * 0.95 - parallax_y * 10)
        fg_shadow = make_drop_shadow(fg_scaled, style["fg_shadow"], blur_radius=max(6.0, shadow_depth * 0.65))

        sh_layer = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
        sh_layer.alpha_composite(fg_shadow, (paste_x + sh_off_x, paste_y + sh_off_y))
        out.alpha_composite(sh_layer)

        fg_canvas = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
        fg_canvas.alpha_composite(fg_scaled, (paste_x, paste_y))
        out.alpha_composite(fg_canvas)

    # 6. Optional dynamic angled pop-out SFX / title badge breaking upper-right corner!
    if badge_text.strip():
        txt = badge_text.strip()
        font_sz = max(26, int(min(canvas_w, canvas_h) * 0.052))
        font = load_font(font_sz)
        tmp = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
        td = ImageDraw.Draw(tmp)
        bb = td.textbbox((0, 0), txt, font=font)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        pad_x, pad_y = int(font_sz * 0.45), int(font_sz * 0.28)
        bw, bh = tw + pad_x * 2 + 12, th + pad_y * 2 + 12

        pill = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
        pd = ImageDraw.Draw(pill)
        pd.rounded_rectangle(
            (4, 4, bw - 4, bh - 4),
            radius=12,
            fill=style["badge_bg"],
            outline=style["badge_stroke"],
            width=4,
        )
        pd.text((pad_x + 4, pad_y + 2), txt, fill=style["badge_fg"], font=font)
        pill_rot = pill.rotate(7, resample=Image.Resampling.BICUBIC, expand=True)

        bx = int(fx0 + fw - pill_rot.width * 0.72 + parallax_x * 26)
        by = int(fy0 - pill_rot.height * 0.35 + parallax_y * 18)
        bx = max(12, min(canvas_w - pill_rot.width - 12, bx))
        by = max(12, min(canvas_h - pill_rot.height - 12, by))

        bsh = make_drop_shadow(pill_rot, style["fg_shadow"], blur_radius=12)
        b_canvas = Image.new("RGBA", (canvas_w, canvas_h), (0, 0, 0, 0))
        b_canvas.alpha_composite(bsh, (bx + 8, by + 12))
        b_canvas.alpha_composite(pill_rot, (bx, by))
        out.alpha_composite(b_canvas)

    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--context", required=True)
    args = parser.parse_args()

    with open(args.context, "r", encoding="utf-8") as f:
        ctx = json.load(f)

    inputs = ctx.get("inputs", {})
    project = ctx.get("project") or {}
    out_dir = ctx["outputDir"]
    os.makedirs(out_dir, exist_ok=True)

    layers = [
        l for l in (project.get("layers") or [])
        if l.get("visible", True) and l.get("path") and os.path.exists(l["path"])
    ]
    if len(layers) < 2:
        raise RuntimeError(
            "破框裸眼 3D 需要至少 2 个可见图层（背景层 + 透明前景层）。请在输入框选择本地图片自动拆层，或先在 Extract 模块拆解图片。"
        )

    bg_path = layers[0]["path"]
    fg_paths = [l["path"] for l in layers[1:]]

    bg_img = Image.open(bg_path).convert("RGBA")
    fg_imgs = [Image.open(p).convert("RGBA") for p in fg_paths]

    # Output canvas maintains source aspect ratio with clean even dimensions (<= 1440px)
    src_w, src_h = bg_img.size
    max_side = 1280
    scale_fit = min(1.0, max_side / max(src_w, src_h))
    # Expand outer canvas slightly around the source aspect for rich pop-out gallery mat
    canvas_w = int(round(src_w * scale_fit * 1.18))
    canvas_h = int(round(src_h * scale_fit * 1.18))
    canvas_w = max(512, canvas_w - (canvas_w % 2))
    canvas_h = max(512, canvas_h - (canvas_h % 2))

    style_key = str(inputs.get("frameStyle") or "warm-comic")
    style = STYLES.get(style_key, STYLES["warm-comic"])
    pop_scale = max(1.02, min(1.5, float(inputs.get("popScale") or 1.2)))
    pop_lift = float(inputs.get("popLift") if inputs.get("popLift") is not None else 5)
    shadow_depth = max(4.0, min(60.0, float(inputs.get("shadowDepth") or 26)))
    badge_text = str(inputs.get("badgeText") or "")
    caption_text = str(inputs.get("captionText") or "")
    render_video = bool(inputs.get("renderVideo", True))
    duration_sec = max(2, min(8, int(inputs.get("durationSec") or 4)))

    backdrop = build_backdrop(canvas_w, canvas_h, style)

    # Render hero still PNG
    hero = render_popout_frame(
        canvas_w, canvas_h, backdrop, bg_img, fg_imgs, style,
        pop_scale, pop_lift, shadow_depth, badge_text, caption_text,
        parallax_x=0.18, parallax_y=-0.12,
    )
    poster_path = os.path.join(out_dir, "naked_eye_3d_poster.png")
    hero.convert("RGB").save(poster_path, "PNG")

    outputs = [{"kind": "image", "label": "破框裸眼 3D 海报 PNG", "path": poster_path}]
    video_path = None

    if render_video:
        fps = 30
        total_frames = duration_sec * fps
        # Render video at up to 960px long edge for fast silky H.264 output
        v_scale = min(1.0, 960 / max(canvas_w, canvas_h))
        vw = max(480, int(canvas_w * v_scale))
        vh = max(480, int(canvas_h * v_scale))
        vw -= vw % 2
        vh -= vh % 2
        v_backdrop = build_backdrop(vw, vh, style)
        v_bg = bg_img.resize((max(16, int(bg_img.width * v_scale)), max(16, int(bg_img.height * v_scale))), Image.Resampling.LANCZOS)
        v_fgs = [
            f.resize((max(16, int(f.width * v_scale)), max(16, int(f.height * v_scale))), Image.Resampling.LANCZOS)
            for f in fg_imgs
        ]

        video_warning = ""
        tmp_frames = tempfile.mkdtemp(prefix="cf-naked3d-")
        try:
            for i in range(total_frames):
                t = i / total_frames
                # Smooth figure-8 / orbit sway that maximizes naked-eye 3D depth perception!
                px = math.sin(t * 2.0 * math.pi)
                py = math.sin(t * 4.0 * math.pi) * 0.45
                frame = render_popout_frame(
                    vw, vh, v_backdrop, v_bg, v_fgs, style,
                    pop_scale, pop_lift, shadow_depth * v_scale, badge_text, caption_text,
                    parallax_x=px, parallax_y=py,
                )
                frame.convert("RGB").save(os.path.join(tmp_frames, f"f_{i:04d}.jpg"), "JPEG", quality=92)

            candidate_video_path = os.path.join(out_dir, "naked_eye_3d_motion.mp4")
            ffmpeg_bin = os.environ.get("CRAFT_FLOW_FFMPEG") or shutil.which("ffmpeg") or "ffmpeg"
            subprocess.run(
                [
                    ffmpeg_bin, "-hide_banner", "-loglevel", "error", "-y",
                    "-framerate", str(fps),
                    "-i", os.path.join(tmp_frames, "f_%04d.jpg"),
                    "-c:v", "libx264", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", "-crf", "18",
                    candidate_video_path,
                ],
                check=True,
                timeout=120,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            video_path = candidate_video_path
            outputs.append({"kind": "video", "label": f"裸眼 3D 视差摆动 MP4 ({duration_sec}s)", "path": video_path})
        except Exception as vid_err:
            # Preserve the rendered 3D poster PNG even when FFmpeg is unavailable or fails!
            video_path = None
            err_msg = getattr(vid_err, "stderr", None)
            if isinstance(err_msg, (bytes, bytearray)):
                err_msg = err_msg.decode("utf-8", errors="ignore").strip()[-240:]
            video_warning = str(err_msg or vid_err)[:240]
        finally:
            shutil.rmtree(tmp_frames, ignore_errors=True)
    else:
        video_warning = ""

    result = {
        "summary": (
            f"破框裸眼 3D 渲染完成（{canvas_w}×{canvas_h}，前景层数 {len(fg_imgs)}，风格={style_key}，溢出倍率={pop_scale:.2f}x"
            + (f"，含 {duration_sec}s 30fps 动态 MP4" if video_path else "")
            + (f"；⚠️ 动态 MP4 生成失败，已保留 3D 海报：{video_warning}" if video_warning else "")
            + "）"
        ),
        "previewImagePath": poster_path,
        "videoPath": video_path,
        "warning": video_warning or None,
        "outputs": outputs,
        "nextModule": "timeline" if video_path else "extract",
    }

    with open(ctx["resultPath"], "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
