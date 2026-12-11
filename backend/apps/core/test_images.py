"""Uploads are opened with the few picture formats the site accepts, whatever
the file is called (apps/core/images.py), on a Pillow without the December
2026 advisories."""

import io
import re
from pathlib import Path

import pytest
from PIL import Image, UnidentifiedImageError

from apps.core.images import MEDIA_FORMATS, PHOTO_FORMATS, open_image


def picture(fmt: str) -> io.BytesIO:
    out = io.BytesIO()
    Image.new("RGB", (40, 30), (20, 120, 60)).save(out, format=fmt)
    out.seek(0)
    out.name = "foto.jpg"  # the name never decides
    return out


@pytest.mark.parametrize("fmt", ["JPEG", "PNG", "WEBP"])
def test_photos_open(fmt):
    with open_image(picture(fmt)) as img:
        assert img.format == fmt and img.size == (40, 30)


@pytest.mark.parametrize("fmt", ["TIFF", "BMP", "PCX", "PPM", "ICO", "GIF"])
def test_other_formats_are_not_a_photo(fmt):
    with pytest.raises(UnidentifiedImageError):
        open_image(picture(fmt))


def test_the_media_library_also_takes_gif_and_nothing_more():
    with open_image(picture("GIF"), MEDIA_FORMATS) as img:
        assert img.format == "GIF"
    with pytest.raises(UnidentifiedImageError):
        open_image(picture("TIFF"), MEDIA_FORMATS)
    assert set(MEDIA_FORMATS) - set(PHOTO_FORMATS) == {"GIF"}


def test_a_tiff_named_jpg_is_refused_at_every_upload():
    from apps.accounts.avatar import _square_webp
    from apps.admissions.required_docs_views import document_content_ok
    from apps.content.media import sniff_image_type

    tiff = picture("TIFF")
    with pytest.raises(UnidentifiedImageError):
        _square_webp(tiff.getvalue())
    assert document_content_ok(tiff, ".jpg") is False
    assert sniff_image_type(tiff) is None


def test_real_photos_still_pass_every_upload():
    from apps.accounts.avatar import _square_webp
    from apps.admissions.required_docs_views import document_content_ok
    from apps.content.media import sniff_image_type

    assert _square_webp(picture("JPEG").getvalue())[:4] == b"RIFF"  # stored as WebP
    assert document_content_ok(picture("JPEG"), ".jpg") is True
    assert document_content_ok(picture("PNG"), ".png") is True
    assert sniff_image_type(picture("WEBP")) == "image/webp"
    assert sniff_image_type(picture("GIF")) == "image/gif"


def test_no_upload_opens_a_picture_with_every_decoder():
    """A new upload must use ``open_image``: a bare ``Image.open`` reaches
    every format Pillow knows."""
    apps = Path(__file__).resolve().parents[1]
    bare = [
        f"{path.relative_to(apps)}:{n}"
        for path in apps.rglob("*.py")
        if "migrations" not in path.parts
        and not path.name.startswith("test_")
        and path.name != "images.py"
        for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1)
        if re.search(r"\bImage\.open\(", line)
    ]
    assert not bare, bare


def test_pillow_is_pinned_to_a_fixed_version():
    requirements = Path(__file__).resolve().parents[2] / "requirements.txt"
    [pin] = re.findall(r"^Pillow==(\d+)\.", requirements.read_text(encoding="utf-8"), re.M)
    assert int(pin) >= 13
