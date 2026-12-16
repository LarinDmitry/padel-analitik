"""Скачивает веса нейросетей в models/ (один раз, ~50 МБ).

* yolo11m-pose.pt — позы игроков, Ultralytics (AGPL-3.0)
* wasb_tennis.pth.tar — детектор мяча WASB, NTT Communications (MIT)
"""
import sys
import urllib.request
from pathlib import Path

MODELS = Path(__file__).resolve().parent / "models"
POSE_URL = "https://github.com/ultralytics/assets/releases/download/v8.4.0/yolo11m-pose.pt"
WASB_GDRIVE_ID = "14AeyIOCQ2UaQmbZLNQJa1H_eSwxUXk7z"


def main():
    MODELS.mkdir(exist_ok=True)
    pose = MODELS / "yolo11m-pose.pt"
    if not pose.exists():
        print("Скачиваю модель поз игроков…")
        urllib.request.urlretrieve(POSE_URL, pose)
    wasb = MODELS / "wasb_tennis.pth.tar"
    if not wasb.exists():
        print("Скачиваю модель мяча (WASB)…")
        import gdown

        gdown.download(id=WASB_GDRIVE_ID, output=str(wasb), quiet=False)
    ok = pose.exists() and wasb.exists()
    print("Готово: модели в", MODELS if ok else "ОШИБКА: не все модели скачались")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
