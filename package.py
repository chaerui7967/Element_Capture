"""크롬 웹 스토어 업로드용 zip을 만듭니다.  사용: python package.py"""
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).parent
FILES = [
    "manifest.json",
    "background.js",
    "content.js",
    "popup.html",
    "popup.css",
    "popup.js",
    "settings.js",
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/icon128.png",
]

version = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
out = ROOT / "dist" / f"element-pdf-capture-{version}.zip"
out.parent.mkdir(exist_ok=True)

with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for f in FILES:
        z.write(ROOT / f, f)  # zip 안 경로는 항상 '/' 구분자

print(f"생성됨: {out}")
