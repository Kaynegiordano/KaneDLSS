import argparse
import json
import os
import sys

def pick_model(mode, models_dir):
    if mode == 'eyes':
        candidates = [
            'Eyeful_v2-Paired.pt',
            'anzhc_eyes_seg_hd.pt',
            'Eyeful_v2-Individual.pt',
        ]
    else:
        candidates = [
            'face_yolov8s.pt',
            'anzhc_face_seg_640_v4_y11n.pt',
            'face_yolov8n.pt',
            'face_yolov9c.pt',
        ]
    for name in candidates:
        p = os.path.join(models_dir, name)
        if os.path.exists(p):
            return p, name
    return None, None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--image', required=True)
    ap.add_argument('--mode', choices=['eyes', 'face'], default='eyes')
    ap.add_argument('--models-dir', default=r'C:\KaneOS\models\adetailer')
    args = ap.parse_args()

    model_path, model_name = pick_model(args.mode, args.models_dir)
    if not model_path:
        print(json.dumps({'error': f'Aucun modèle adetailer trouvé pour {args.mode} dans {args.models_dir}'}))
        return 1

    from PIL import Image
    from ultralytics import YOLO

    img = Image.open(args.image).convert('RGB')
    w, h = img.size

    model = YOLO(model_path)
    results = model.predict(img, conf=0.20, verbose=False)
    boxes = []
    for r in results:
        if r.boxes is None:
            continue
        for b in r.boxes:
            xyxy = b.xyxy[0].tolist()
            conf = float(b.conf[0].item())
            boxes.append((conf, xyxy))

    if not boxes:
        print(json.dumps({'error': f'Aucune zone ({args.mode}) détectée avec {model_name}.', 'model': model_name}))
        return 0

    boxes.sort(key=lambda item: item[0], reverse=True)
    conf, (x1, y1, x2, y2) = boxes[0]

    # Add gentle margin around eyes/face so eyebrows, lashes or chin are never clipped
    pad_x = (x2 - x1) * (0.22 if args.mode == 'eyes' else 0.14)
    pad_y = (y2 - y1) * (0.35 if args.mode == 'eyes' else 0.14)
    x1 = max(0.0, x1 - pad_x)
    y1 = max(0.0, y1 - pad_y)
    x2 = min(float(w), x2 + pad_x)
    y2 = min(float(h), y2 + pad_y)

    print(json.dumps({
        'x': round(x1 / w, 5),
        'y': round(y1 / h, 5),
        'w': round((x2 - x1) / w, 5),
        'h': round((y2 - y1) / h, 5),
        'conf': round(conf, 3),
        'model': model_name,
        'count': len(boxes),
    }))
    return 0

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as e:
        print(json.dumps({'error': f'{type(e).__name__}: {e}'}))
        sys.exit(1)
