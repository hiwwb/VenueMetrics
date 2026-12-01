from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
source = root / "chrome"
output = root / "dist" / "venuemetrics-chrome.zip"
output.parent.mkdir(parents=True, exist_ok=True)

with ZipFile(output, "w", ZIP_DEFLATED) as archive:
    for path in sorted(source.rglob("*")):
        if path.is_file():
            archive.write(path, path.relative_to(source))

print(output)
