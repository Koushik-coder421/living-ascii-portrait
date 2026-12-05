import json
import math
import os
import sys

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps


R_HAIR = 1
R_FACE = 2
R_EYE_L = 3
R_EYE_R = 4
R_BODY = 7

RAMP = " .,:;-~=+*!?#%@08&$"
CHAR_ASPECT = 0.65
TARGET_CELLS = 18500


def integral_image(arr):
    return np.pad(arr, ((1, 0), (1, 0)), mode="constant").cumsum(axis=0).cumsum(axis=1)


def box_mean(ii, rows, cols, y0, y1, x0, x1):
    y0 = max(0, min(rows, y0))
    y1 = max(0, min(rows, y1))
    x0 = max(0, min(cols, x0))
    x1 = max(0, min(cols, x1))
    if y1 <= y0 or x1 <= x0:
        return 0.0
    total = ii[y1, x1] - ii[y0, x1] - ii[y1, x0] + ii[y0, x0]
    return float(total) / ((y1 - y0) * (x1 - x0))


def detect_faces_and_eyes(arr, Y, grad):
    rows, cols = Y.shape
    R, G, B = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    Cb = 128.0 - 0.168736 * R - 0.331264 * G + 0.5 * B
    Cr = 128.0 + 0.5 * R - 0.418688 * G - 0.081312 * B

    sat = np.maximum(np.maximum(R, G), B) - np.minimum(np.minimum(R, G), B)
    skin = (
        (R > G)
        & (R > B)
        & (Cr >= 133)
        & (Cr <= 178)
        & (Cb >= 75)
        & (Cb <= 128)
        & (Cr - Cb >= 10)
        & (sat >= 14)
        & (Y >= 25)
    ).astype(np.float32)

    ii_skin = integral_image(skin)
    ii_grad = integral_image(grad)
    ii_Y = integral_image(Y / 255.0)

    border_pts = np.concatenate(
        [
            arr[0 : max(2, rows // 25), :, :].reshape(-1, 3),
            arr[: int(rows * 0.90), 0 : max(2, cols // 24), :].reshape(-1, 3),
            arr[: int(rows * 0.90), -max(2, cols // 24) :, :].reshape(-1, 3),
        ],
        axis=0,
    )
    b_samp = border_pts[:: max(1, len(border_pts) // 90)]
    diff_b = arr[:, :, None, :] - b_samp[None, None, :, :]
    min_bdist = np.sqrt(np.min(np.sum(diff_b * diff_b, axis=3), axis=2)) / 255.0
    ii_bdist = integral_image(np.clip(min_bdist * 2.5, 0, 1))

    has_skin = float(skin.mean()) > 0.012
    min_fh = max(12, int(rows * 0.12))
    max_fh = max(min_fh + 2, int(rows * 0.66))
    step_fh = max(2, int(rows * 0.03))

    candidates = []
    for fh in range(min_fh, max_fh, step_fh):
        fw = max(10, int(fh * 0.80 / CHAR_ASPECT))
        if fw >= cols - 2:
            continue
        for cy in range(max(fh // 2, int(rows * 0.10)), min(rows - fh // 2, int(rows * 0.70)), 2):
            for cx in range(max(fw // 2, int(cols * 0.08)), min(cols - fw // 2, int(cols * 0.92)), 2):
                y0, y1 = cy - fh // 2, cy + fh // 2
                x0, x1 = cx - fw // 2, cx + fw // 2

                s_grad = box_mean(ii_grad, rows, cols, y0 + fh // 6, y1 - fh // 10, x0 + fw // 8, x1 - fw // 8)
                s_bdist = box_mean(ii_bdist, rows, cols, y0, y1, x0, x1)
                s_crown = 1.0 - box_mean(ii_Y, rows, cols, max(0, y0 - fh // 2), y0 + fh // 8, x0, x1)

                if has_skin:
                    s_skin = box_mean(ii_skin, rows, cols, y0 + fh // 6, y1, x0 + fw // 10, x1 - fw // 10)
                    s_ring = box_mean(
                        ii_skin,
                        rows,
                        cols,
                        max(0, y0 - fh // 3),
                        min(rows, y1 + fh // 3),
                        max(0, x0 - fw // 3),
                        min(cols, x1 + fw // 3),
                    )
                    feat = s_skin * 1.5 + s_grad * 1.2 + s_bdist * 0.5 + s_crown * 0.35 - max(0.0, s_ring - s_skin) * 0.8
                else:
                    s_skin = 0.0
                    feat = s_grad * 1.6 + s_bdist * 0.8 + s_crown * 0.3

                dx = cx / cols - 0.5
                dy = cy / rows - 0.36
                prior = max(0.55, 1.0 - (dx * dx * 0.55 + dy * dy * 1.1))
                score = feat * prior * ((fh / rows) ** 0.22)
                candidates.append((score, cx, cy, fw, fh, s_grad, s_bdist, s_skin))

    candidates.sort(key=lambda item: item[0], reverse=True)
    conf_thresh = 0.42 if has_skin else 0.35

    if not candidates:
        fallback = (cols // 2, int(rows * 0.34), max(14, int(cols * 0.22)), max(16, int(rows * 0.26)))
        return [fallback], [], False, border_pts, min_bdist

    best_score = candidates[0][0]
    confident = best_score > conf_thresh

    if not confident:
        _, fcx, fcy, fw, fh, _, _, _ = candidates[0]
        return [(fcx, fcy, fw, fh)], [], False, border_pts, min_bdist

    kept = []
    best_fh = candidates[0][4]
    for score, cx, cy, fw, fh, s_grad, s_bdist, s_skin in candidates:
        if score < max(conf_thresh, best_score * 0.78):
            break
        if fh < best_fh * 0.62:
            continue
        if len(kept) > 0 and (s_grad < 0.25 or s_bdist < 0.14 or (has_skin and s_skin < 0.48)):
            continue
        overlaps = False
        for _, kcx, kcy, kfw, kfh in kept:
            if abs(cx - kcx) < 1.15 * max(fw, kfw) and abs(cy - kcy) < 1.15 * max(fh, kfh):
                overlaps = True
                break
        if not overlaps:
            kept.append((score, cx, cy, fw, fh))
            if len(kept) >= 5:
                break

    faces = [(cx, cy, fw, fh) for _, cx, cy, fw, fh in kept]

    # Locate left & right eyes for each detected face
    gx_raw = np.abs(np.diff(Y, axis=1, prepend=Y[:, :1]))
    eye_score = (255.0 - Y) * 0.55 + gx_raw * 1.35

    all_eyes = []
    for fcx, fcy, fw, fh in faces:
        y_top = max(0, int(fcy - fh * 0.24))
        y_bot = min(rows, int(fcy + fh * 0.08))
        x_l0, x_l1 = max(0, int(fcx - fw * 0.44)), max(1, int(fcx - fw * 0.04))
        x_r0, x_r1 = min(cols - 1, int(fcx + fw * 0.04)), min(cols, int(fcx + fw * 0.44))

        if y_bot > y_top + 1 and x_l1 > x_l0 + 1 and x_r1 > x_r0 + 1:
            sub_l = eye_score[y_top:y_bot, x_l0:x_l1]
            sub_r = eye_score[y_top:y_bot, x_r0:x_r1]
            il = np.unravel_index(np.argmax(sub_l), sub_l.shape)
            ir = np.unravel_index(np.argmax(sub_r), sub_r.shape)
            lx, ly, ls = x_l0 + int(il[1]), y_top + int(il[0]), float(sub_l[il])
            rx_pos, ry_pos, rs = x_r0 + int(ir[1]), y_top + int(ir[0]), float(sub_r[ir])

            if (
                ls > 55.0
                and rs > 55.0
                and abs(ly - ry_pos) <= max(2, fh * 0.20)
                and (rx_pos - lx) >= max(4, fw * 0.18)
            ):
                erx = max(2.2, fw * 0.14)
                ery = max(1.8, fh * 0.11)
                all_eyes.append(
                    {
                        "left": {"cx": lx, "cy": ly, "rx": erx, "ry": ery},
                        "right": {"cx": rx_pos, "cy": ry_pos, "rx": erx, "ry": ery},
                    }
                )

    return faces, all_eyes, True, border_pts, min_bdist


def segment_foreground(arr, faces, confident_faces, border_pts, min_bdist):
    rows, cols, _ = arr.shape
    yy, xx = np.mgrid[0:rows, 0:cols].astype(np.float32)

    if not confident_faces:
        fcx, fcy, fw, fh = faces[0]
        fg = np.clip(0.35 + min_bdist * 1.4, 0.0, 1.0)
        fg = np.array(Image.fromarray((fg * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(radius=1.0)), dtype=np.float32) / 255.0
        min_head_d = np.sqrt(((xx - fcx) / (fw * 0.9)) ** 2 + ((yy - fcy) / (fh * 0.9)) ** 2)
        return fg, min_head_d, np.zeros((rows, cols), dtype=np.int32), np.zeros((rows, cols), dtype=bool)

    min_head_d = np.full((rows, cols), 99.0, dtype=np.float32)
    nearest_face_idx = np.zeros((rows, cols), dtype=np.int32)
    subj_allow = np.zeros((rows, cols), dtype=bool)
    face_core_all = np.zeros((rows, cols), dtype=bool)
    fg_core_all = np.zeros((rows, cols), dtype=bool)
    spatial_core = np.zeros((rows, cols), dtype=np.float32)

    fg_sample_chunks = []
    per_face_budget = max(35, 160 // len(faces))

    for idx_f, (fcx, fcy, fw, fh) in enumerate(faces):
        hd = np.sqrt(((xx - fcx) / (fw * 1.02)) ** 2 + ((yy - (fcy - fh * 0.18)) / (fh * 1.02)) ** 2)
        closer = hd < min_head_d
        min_head_d = np.where(closer, hd, min_head_d)
        nearest_face_idx = np.where(closer, idx_f, nearest_face_idx)

        dy_t = np.maximum(0.0, yy - (fcy + fh * 0.35))
        torso_outer = (yy >= fcy + fh * 0.32) & (np.abs(xx - fcx) < (fw * 1.42 + dy_t * 1.38))
        head_outer = hd < 1.32
        subj_allow |= head_outer | torso_outer

        face_c = (((xx - fcx) / (fw * 0.48)) ** 2 + ((yy - fcy) / (fh * 0.46)) ** 2) < 1.0
        crown_c = (((xx - fcx) / (fw * 0.44)) ** 2 + ((yy - (fcy - fh * 0.58)) / (fh * 0.32)) ** 2) < 1.0
        torso_c = (yy > fcy + fh * 0.55) & (yy < fcy + fh * 2.10) & (np.abs(xx - fcx) < fw * 0.62)
        lower_c = (yy >= fcy + fh * 2.10) & (np.abs(xx - fcx) < fw * 0.70) & (min_bdist > 0.16)

        person_seeds = face_c | crown_c | torso_c | lower_c
        face_core_all |= face_c
        fg_core_all |= face_c | crown_c | torso_c

        pts = arr[person_seeds]
        if len(pts) > 0:
            fg_sample_chunks.append(pts[:: max(1, len(pts) // per_face_budget)])

        torso_d = np.where(
            yy >= fcy + fh * 0.28,
            np.abs(xx - fcx) / np.maximum(1.0, fw * 1.15 + dy_t * 0.98),
            9.0,
        )
        person_spatial = np.maximum(np.clip(1.25 - hd, 0, 1), np.clip(1.20 - torso_d, 0, 1))
        spatial_core = np.maximum(spatial_core, person_spatial)

    # Allow bridge between adjacent people (arms/hands/shared dresses)
    if len(faces) >= 2:
        sorted_f = sorted(faces, key=lambda f: f[0])
        for a, b in zip(sorted_f[:-1], sorted_f[1:]):
            ax, ay, aw, ah = a
            bx, by, bw, bh = b
            if bx - ax < (aw + bw) * 3.2:
                bridge_top = max(ay + ah * 0.45, by + bh * 0.45)
                bridge = (yy >= bridge_top) & (xx >= ax) & (xx <= bx)
                subj_allow |= bridge

    bg_seed_mask = (~fg_core_all) & (
        (yy < max(3, rows * 0.06))
        | ((xx < max(4, cols * 0.05)) & (yy < rows * 0.90))
        | ((xx >= cols - max(4, cols * 0.05)) & (yy < rows * 0.90))
        | ((~subj_allow) & (yy < rows * 0.72))
    )
    bg_pts = arr[bg_seed_mask]
    if len(bg_pts) < 20:
        bg_pts = border_pts
    b_samp = bg_pts[:: max(1, len(bg_pts) // 160)]

    f_samp = np.concatenate(fg_sample_chunks, axis=0) if fg_sample_chunks else arr[fg_core_all]

    diff_fg = arr[:, :, None, :] - f_samp[None, None, :, :]
    min_fdist = np.sqrt(np.min(np.sum(diff_fg * diff_fg, axis=3), axis=2)) / 255.0

    diff_bg = arr[:, :, None, :] - b_samp[None, None, :, :]
    min_bdist2 = np.sqrt(np.min(np.sum(diff_bg * diff_bg, axis=3), axis=2)) / 255.0

    bg_luma = float(np.median(0.299 * b_samp[:, 0] + 0.587 * b_samp[:, 1] + 0.114 * b_samp[:, 2]))

    color_llr = (min_bdist2 - min_fdist) * 3.8
    unary = np.clip(0.50 + color_llr * 1.85 + (spatial_core - 0.50) * 0.75, 0, 1)
    unary = np.where(fg_core_all, 0.98, unary)
    unary = np.where((yy < 2) | (xx < 2) | (xx >= cols - 2), 0.02, unary)

    w_h = np.exp(-np.sum((arr[:, 1:] - arr[:, :-1]) ** 2, axis=2) / (2 * 22.0 ** 2)) * 1.2
    w_v = np.exp(-np.sum((arr[1:, :] - arr[:-1, :]) ** 2, axis=2) / (2 * 22.0 ** 2)) * 1.2
    prob = unary.copy()
    for _ in range(28):
        acc = unary * 0.20
        wsum = np.full_like(prob, 0.20)
        acc[:, 1:] += prob[:, :-1] * w_h
        wsum[:, 1:] += w_h
        acc[:, :-1] += prob[:, 1:] * w_h
        wsum[:, :-1] += w_h
        acc[1:, :] += prob[:-1, :] * w_v
        wsum[1:, :] += w_v
        acc[:-1, :] += prob[1:, :] * w_v
        wsum[:-1, :] += w_v
        prob = acc / wsum

    fg = np.clip((prob - 0.40) / 0.24, 0, 1)
    fg = fg * np.where(subj_allow, 1.0, 0.0)
    if bg_luma < 24.0:
        fg = np.maximum(fg, np.where(subj_allow & (min_bdist2 > 0.08), 0.85, 0.0))

    fg = np.array(
        Image.fromarray((fg * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(radius=0.8)),
        dtype=np.float32,
    ) / 255.0
    return fg, min_head_d, nearest_face_idx, face_core_all


def build_portrait(img_path, out_js, scratch_dir):
    original = ImageOps.exif_transpose(Image.open(img_path)).convert("RGB")
    img_w, img_h = original.size
    aspect = img_w / max(1, img_h)

    rows = max(68, min(145, round(math.sqrt(TARGET_CELLS * CHAR_ASPECT / aspect))))
    cols = max(90, min(260, round(rows * aspect / CHAR_ASPECT)))

    scale = 800.0 / max(img_w, img_h)
    src_w = max(200, round(img_w * scale))
    src_h = max(200, round(img_h * scale))

    small = original.resize((cols, rows), Image.Resampling.LANCZOS)
    arr = np.array(small, dtype=np.float32)
    R, G, B = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    Y = 0.299 * R + 0.587 * G + 0.114 * B

    gx = np.abs(np.diff(Y, axis=1, prepend=Y[:, :1]))
    gy = np.abs(np.diff(Y, axis=0, prepend=Y[:1, :]))
    grad = np.clip((gx + gy) / 40.0, 0, 1)

    faces, all_eyes, confident_faces, border_pts, min_bdist = detect_faces_and_eyes(arr, Y, grad)
    fg, min_head_d, nearest_face_idx, face_core_all = segment_foreground(
        arr, faces, confident_faces, border_pts, min_bdist
    )

    yy, xx = np.mgrid[0:rows, 0:cols].astype(np.float32)

    Y_blur = np.array(Image.fromarray(Y.astype(np.uint8)).filter(ImageFilter.GaussianBlur(radius=4.5)), dtype=np.float32)
    Y_detail = Y - Y_blur

    face_patch = Y[face_core_all] if np.any(face_core_all) else Y
    face_med = float(np.median(face_patch))
    gamma = float(np.clip(math.log(0.60) / math.log(max(0.15, min(0.86, face_med / 255.0))), 0.42, 1.32))

    Y_norm = 255.0 * np.power(np.clip(Y / 255.0, 0, 1), gamma)
    Y_enh = np.clip(Y_norm + Y_detail * 1.15, 0, 255)

    is_face_area = min_head_d < 0.95
    Y_enh = np.where(~is_face_area & (Y_enh > 180), 180 + (Y_enh - 180) * 0.42, Y_enh)

    # Preserve subtle texture on dark hair and dark clothing/dresses inside foreground
    hair_zone_mask = (min_head_d < 1.18) & (Y < 62) & (fg > 0.30)
    hair_tex = np.clip(44.0 + grad * 130.0 + (Y / 62.0) * 32.0, 0, 135)
    Y_enh = np.where(hair_zone_mask, np.maximum(Y_enh, hair_tex), Y_enh)

    dark_body_mask = (~is_face_area) & (Y < 55) & (fg > 0.45)
    body_tex = np.clip(26.0 + grad * 100.0, 0, 115)
    Y_enh = np.where(dark_body_mask, np.maximum(Y_enh, body_tex), Y_enh)

    # Preserve full-photo context softly while keeping detected subjects crisp and prominent
    fg_full = np.clip(0.26 + fg * 0.74, 0.26, 1.0)
    final_v = Y_enh * fg_full

    # Assign semantic regions across ALL detected people
    region_grid = np.full((rows, cols), R_BODY, dtype=np.int32)
    if confident_faces:
        Cb = 128.0 - 0.168736 * R - 0.331264 * G + 0.5 * B
        Cr = 128.0 + 0.5 * R - 0.418688 * G - 0.081312 * B
        sat = np.maximum(np.maximum(R, G), B) - np.minimum(np.minimum(R, G), B)
        is_skin = (R > G) & (R > B) & (Cr >= 132) & (Cb <= 130) & (sat >= 12)
        hair_lum_thresh = max(65.0, min(115.0, face_med * 0.72))

        for fcx, fcy, fw, fh in faces:
            face_mask = (((xx - fcx) / (fw * 0.62)) ** 2 + ((yy - (fcy + fh * 0.02)) / (fh * 0.60)) ** 2) <= 1.0
            region_grid[face_mask] = R_FACE

            hd_local = np.sqrt(((xx - fcx) / (fw * 1.02)) ** 2 + ((yy - (fcy - fh * 0.18)) / (fh * 1.02)) ** 2)
            is_hair_tone = (Y < hair_lum_thresh) & (~is_skin)
            crown_hair = (hd_local < 1.24) & (yy < fcy - fh * 0.12) & (~is_skin) & (Y < max(125.0, face_med * 0.92)) & (fg > 0.35)
            side_hair = (hd_local < 1.22) & (yy >= fcy - fh * 0.12) & (yy < fcy + fh * 0.30) & (~face_mask) & is_hair_tone & (fg > 0.35)
            long_hair = (
                (yy >= fcy + fh * 0.30)
                & (yy < fcy + fh * 1.45)
                & (np.abs(xx - fcx) >= fw * 0.35)
                & (np.abs(xx - fcx) < fw * 0.95)
                & (~face_mask)
                & is_hair_tone
                & (fg > 0.55)
            )
            region_grid[crown_hair | side_hair | long_hair] = R_HAIR

    # Preview images
    os.makedirs(scratch_dir, exist_ok=True)
    prev_w = 1200
    prev_h = max(400, round(prev_w / aspect))
    prev = Image.new("RGB", (prev_w, prev_h), (0, 0, 0))
    pdraw = ImageDraw.Draw(prev)
    font_size = max(8, int(prev_h / rows * 1.10))
    try:
        font = ImageFont.truetype("consola.ttf", font_size)
    except OSError:
        try:
            font = ImageFont.truetype("/System/Library/Fonts/Menlo.ttc", font_size)
        except OSError:
            font = ImageFont.load_default()
    sx_p, sy_p = prev_w / cols, prev_h / rows

    mask_vis = Image.fromarray((arr * fg[:, :, None]).astype(np.uint8)).resize((prev_w, prev_h), Image.Resampling.NEAREST)
    mdraw = ImageDraw.Draw(mask_vis)

    cells = []
    threshold = 14.0
    for r in range(rows):
        for c in range(cols):
            v = float(final_v[r, c])
            if v < threshold:
                continue

            idx = min(len(RAMP) - 1, max(1, int(((v / 255.0) ** 0.90) * (len(RAMP) - 1))))
            lum = int(min(255, 42 + v * 0.84))
            reg = int(region_grid[r, c])

            hw = 0
            hs = 0
            hz = 0
            u_int = 0
            v_int = 0

            for eye_pair in all_eyes:
                matched_eye = False
                for eye_reg, eye in ((R_EYE_L, eye_pair["left"]), (R_EYE_R, eye_pair["right"])):
                    eu = (c - eye["cx"]) / eye["rx"]
                    ev = (r - eye["cy"]) / eye["ry"]
                    if eu * eu + ev * ev <= 1.05:
                        reg = eye_reg
                        u_int = int(max(-100, min(100, round(eu * 100))))
                        v_int = int(max(-100, min(100, round(ev * 100))))
                        matched_eye = True
                        break
                if matched_eye:
                    break

            if reg == R_HAIR:
                fcx, fcy, fw, fh = faces[int(nearest_face_idx[r, c])]
                dist_scalp = max(0.0, min_head_d[r, c] - 0.45)
                hw = int(max(12, min(52, round(14 + dist_scalp * 36))))
                hs = int((c + r * 0.35) % 16)
                if r < fcy - fh * 0.32:
                    hz = 0
                elif r > fcy + fh * 0.45:
                    hz = 3 if c < fcx else 4
                elif c < fcx:
                    hz = 1
                else:
                    hz = 2
                is_edge = (
                    r == 0
                    or c == 0
                    or c == cols - 1
                    or final_v[r - 1, c] < threshold
                    or final_v[r, c - 1] < threshold
                    or final_v[r, c + 1] < threshold
                )
                u_int = 1 if is_edge else 0

            cells.append([c, r, idx, lum, reg, hw, hs, hz, u_int, v_int])

            pdraw.text((c * sx_p, r * sy_p), RAMP[idx], fill=(lum, lum, lum), font=font)

            if reg == R_EYE_L or reg == R_EYE_R:
                mdraw.rectangle([c * sx_p, r * sy_p, c * sx_p + 4, r * sy_p + 4], fill=(40, 230, 120))
            elif reg == R_HAIR:
                mdraw.rectangle([c * sx_p, r * sy_p, c * sx_p + 3, r * sy_p + 3], fill=(90, 160, 255))
            elif reg == R_FACE:
                mdraw.rectangle([c * sx_p, r * sy_p, c * sx_p + 3, r * sy_p + 3], fill=(255, 200, 80))

    preview_path = os.path.join(scratch_dir, "ascii_preview_tuned.png")
    mask_path = os.path.join(scratch_dir, "mask_preview.png")
    prev.save(preview_path)
    mask_vis.save(mask_path)

    # Compute union framing across all detected faces
    min_fx = min(fcx - fw * 0.55 for fcx, _, fw, _ in faces)
    max_fx = max(fcx + fw * 0.55 for fcx, _, fw, _ in faces)
    min_fy = min(fcy - fh * 0.55 for _, fcy, _, fh in faces)
    max_fy = max(fcy + fh * 0.55 for _, fcy, _, fh in faces)

    face_center_x = (min_fx + max_fx) * 0.5 / cols
    face_center_y = (min_fy + max_fy) * 0.5 / rows
    face_size_w = (max_fx - min_fx) / cols
    face_size_h = (max_fy - min_fy) / rows

    if all_eyes:
        avg_lx = sum(ep["left"]["cx"] for ep in all_eyes) / len(all_eyes)
        avg_ly = sum(ep["left"]["cy"] for ep in all_eyes) / len(all_eyes)
        avg_lrx = sum(ep["left"]["rx"] for ep in all_eyes) / len(all_eyes)
        avg_lry = sum(ep["left"]["ry"] for ep in all_eyes) / len(all_eyes)
        avg_rx = sum(ep["right"]["cx"] for ep in all_eyes) / len(all_eyes)
        avg_ry = sum(ep["right"]["cy"] for ep in all_eyes) / len(all_eyes)
        avg_rrx = sum(ep["right"]["rx"] for ep in all_eyes) / len(all_eyes)
        avg_rry = sum(ep["right"]["ry"] for ep in all_eyes) / len(all_eyes)
        eyes_payload = {
            "left": {"cx": avg_lx / cols, "cy": avg_ly / rows, "rx": avg_lrx / cols, "ry": avg_lry / rows},
            "right": {"cx": avg_rx / cols, "cy": avg_ry / rows, "rx": avg_rrx / cols, "ry": avg_rry / rows},
        }
    else:
        eyes_payload = {
            "left": {"cx": face_center_x, "cy": face_center_y, "rx": 0.0, "ry": 0.0},
            "right": {"cx": face_center_x, "cy": face_center_y, "rx": 0.0, "ry": 0.0},
        }

    payload = {
        "cols": cols,
        "rows": rows,
        "srcW": src_w,
        "srcH": src_h,
        "ramp": RAMP,
        "faceCount": len(faces) if confident_faces else 0,
        "faceCenter": [face_center_x, face_center_y],
        "faceSize": [face_size_w, face_size_h],
        "eyes": eyes_payload,
        "cells": cells,
    }

    with open(out_js, "w", encoding="utf-8") as f:
        f.write("// Auto-generated Living ASCII Portrait data\n")
        f.write("window.PORTRAIT_DATA = ")
        json.dump(payload, f, separators=(",", ":"))
        f.write(";\n")

    print("Source:", img_path, f"({img_w}x{img_h})")
    print("Grid:", f"{cols}x{rows}", "Cells:", len(cells))
    print("Faces detected:", len(faces) if confident_faces else 0, "Eyes pairs:", len(all_eyes))
    print("JS size (KB):", round(os.path.getsize(out_js) / 1024, 1))
    print("Preview:", preview_path)
    print("Mask:", mask_path)


if __name__ == "__main__":
    root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    img_arg = sys.argv[1] if len(sys.argv) > 1 else os.path.join(root_dir, "images", "robo.jpg")
    if not os.path.isabs(img_arg) and not os.path.exists(img_arg):
        img_arg = os.path.join(root_dir, img_arg)
    out_js_path = os.path.join(root_dir, "portrait-data.js")
    scratch_path = os.path.join(root_dir, "scratch")
    build_portrait(img_arg, out_js_path, scratch_path)
