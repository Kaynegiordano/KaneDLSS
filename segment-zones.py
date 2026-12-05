import argparse
import json
import os
import sys
import numpy as np
from PIL import Image, ImageFilter


def find_model(models_dir, candidates):
    for name in candidates:
        p = os.path.join(models_dir, name)
        if os.path.exists(p):
            return p, name
    return None, None


def extract_mask_and_box(yolo_model, img, conf=0.20, only_best=False):
    w, h = img.size
    results = yolo_model.predict(img, conf=conf, verbose=False)
    mask_acc = np.zeros((h, w), dtype=np.float32)
    best_mask = None
    best_box = None
    best_conf = -1.0

    for r in results:
        if r.masks is not None and r.masks.data is not None and len(r.masks.data) > 0:
            mdata = r.masks.data.cpu().numpy()
            confs = r.boxes.conf.cpu().numpy() if r.boxes is not None else np.ones(len(mdata))
            boxes = r.boxes.xyxy.cpu().numpy() if r.boxes is not None else [None] * len(mdata)
            for idx, m in enumerate(mdata):
                c = float(confs[idx])
                m_img = Image.fromarray((m * 255).astype(np.uint8)).resize((w, h), Image.BILINEAR)
                m_arr = np.asarray(m_img, dtype=np.float32) / 255.0
                if not only_best:
                    mask_acc = np.maximum(mask_acc, m_arr)
                if c > best_conf:
                    best_conf = c
                    best_mask = m_arr
                    if boxes[idx] is not None:
                        best_box = boxes[idx].tolist()
        elif r.boxes is not None and len(r.boxes) > 0:
            for b in r.boxes:
                c = float(b.conf[0].item())
                x1, y1, x2, y2 = [int(round(v)) for v in b.xyxy[0].tolist()]
                x1, y1 = max(0, x1), max(0, y1)
                x2, y2 = min(w, x2), min(h, y2)
                if x2 > x1 and y2 > y1:
                    yy, xx = np.ogrid[:h, :w]
                    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
                    rx, ry = max(1.0, (x2 - x1) / 2.0), max(1.0, (y2 - y1) / 2.0)
                    ell = (((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2) <= 1.0
                    m_arr = ell.astype(np.float32)
                    if not only_best:
                        mask_acc = np.maximum(mask_acc, m_arr)
                    if c > best_conf:
                        best_conf = c
                        best_mask = m_arr
                        best_box = [float(x1), float(y1), float(x2), float(y2)]

    if only_best and best_mask is not None:
        mask_acc = best_mask

    has = bool(mask_acc.max() > 0.25)
    box_norm = None
    if has:
        ys, xs = np.where(mask_acc > 0.25)
        if len(xs) > 0 and len(ys) > 0:
            x1, x2 = float(xs.min()), float(xs.max())
            y1, y2 = float(ys.min()), float(ys.max())
            box_norm = {
                'x': round(x1 / w, 5),
                'y': round(y1 / h, 5),
                'w': round(max(1.0, x2 - x1) / w, 5),
                'h': round(max(1.0, y2 - y1) / h, 5),
            }
    return mask_acc, has, box_norm, round(max(0.0, best_conf), 3)


def feather_mask(arr, radius):
    im = Image.fromarray((np.clip(arr, 0.0, 1.0) * 255.0).astype(np.uint8), mode='L')
    if radius > 0:
        im = im.filter(ImageFilter.GaussianBlur(radius=float(radius)))
    return im


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--image', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--models-dir', default=r'C:\KaneOS\models\adetailer')
    ap.add_argument('--feather', type=float, default=14.0)
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    img = Image.open(args.image).convert('RGB')
    w, h = img.size

    from ultralytics import YOLO

    # 1. Person / Body mask
    p_path, p_name = find_model(args.models_dir, [
        'person_yolov8m-seg.pt',
        'person_yolov8s-seg.pt',
        'person_yolov8n-seg.pt',
    ])
    body_arr = np.zeros((h, w), dtype=np.float32)
    has_body = False
    if p_path:
        body_arr, has_body, _, _ = extract_mask_and_box(YOLO(p_path), img, conf=0.25)

    # 2. Head / Face mask (keep clean face segmentation without dark-cape false positives from headhair)
    f_path, f_name = find_model(args.models_dir, [
        'anzhc_face_seg_640_v4_y11n.pt',
        'face_yolov8s.pt',
        'face_yolov8n.pt',
    ])
    head_arr = np.zeros((h, w), dtype=np.float32)
    has_head = False
    head_box = None
    if f_path:
        head_arr, has_head, head_box, _ = extract_mask_and_box(YOLO(f_path), img, conf=0.25, only_best=True)

    # Ensure body mask always includes head mask
    if has_head:
        body_arr = np.maximum(body_arr, head_arr)
        has_body = True

    # 3. Eyes mask: prefer Eyeful_v2-Paired (reliably catches both eyes) + union with anzhc_eyes_seg_hd if detected
    e_path, e_name = find_model(args.models_dir, [
        'Eyeful_v2-Paired.pt',
        'anzhc_eyes_seg_hd.pt',
        'Eyeful_v2-Individual.pt',
    ])
    eyes_arr = np.zeros((h, w), dtype=np.float32)
    has_eyes = False
    eyes_box = None
    if e_path:
        eyes_arr, has_eyes, eyes_box, _ = extract_mask_and_box(YOLO(e_path), img, conf=0.20, only_best=True)

    # Slightly dilate eyes mask so lashes/eyelids are included cleanly
    if has_eyes:
        eye_im = Image.fromarray((eyes_arr * 255).astype(np.uint8), mode='L')
        eye_im = eye_im.filter(ImageFilter.MaxFilter(size=9))
        eyes_arr = np.asarray(eye_im, dtype=np.float32) / 255.0

    # Save feathered grayscale masks
    body_path = os.path.join(args.out_dir, 'mask_body.png')
    head_path = os.path.join(args.out_dir, 'mask_head.png')
    eyes_path = os.path.join(args.out_dir, 'mask_eyes.png')
    preview_path = os.path.join(args.out_dir, 'preview_zones.png')

    feather_mask(body_arr, args.feather).save(body_path)
    feather_mask(head_arr, max(4.0, args.feather * 0.7)).save(head_path)
    feather_mask(eyes_arr, max(3.0, args.feather * 0.45)).save(eyes_path)

    # Build translucent RGBA preview overlay:
    # Décor = subtle blue, Corps = cyan, Tête = amber/yellow, Yeux = bright green
    overlay = np.zeros((h, w, 4), dtype=np.uint8)
    overlay[:, :] = [59, 130, 246, 48]  # Décor (blue)
    if has_body:
        m = body_arr > 0.35
        overlay[m] = [34, 211, 238, 80]  # Corps (cyan)
    if has_head:
        m = head_arr > 0.35
        overlay[m] = [250, 204, 21, 95]  # Tête (yellow)
    if has_eyes:
        m = eyes_arr > 0.30
        overlay[m] = [118, 185, 0, 155]  # Yeux (NVIDIA green)
    Image.fromarray(overlay, mode='RGBA').save(preview_path)

    print(json.dumps({
        'width': w,
        'height': h,
        'hasBody': has_body,
        'hasHead': has_head,
        'hasEyes': has_eyes,
        'headBox': head_box,
        'eyesBox': eyes_box,
        'models': {'body': p_name, 'head': f_name, 'eyes': e_name},
        'masks': {
            'body': body_path,
            'head': head_path,
            'eyes': eyes_path,
            'preview': preview_path,
        },
    }))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as e:
        print(json.dumps({'error': f'{type(e).__name__}: {e}'}))
        sys.exit(1)
