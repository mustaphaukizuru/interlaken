"""Open an uploaded picture with only the decoders the site accepts.

``Image.open`` tries every format Pillow knows (TIFF, JPEG 2000, PCX, FLI, …)
whatever the file is called, so a file named «foto.jpg» reached decoders the
site never meant to expose: the Pillow advisories of December 2026 were almost
all in those (TIFF, FlashPix, WMF, JPEG 2000). Every upload goes through
``open_image`` instead, which lets Pillow try the listed formats and nothing
else. A file in any other format is simply «not an image».
"""

from __future__ import annotations

#: Photos: what phones and browsers produce. A camera's MPO (several JPEGs in
#: one file) is read by the JPEG decoder itself and needs no entry: Pillow has
#: no separate opener called "MPO", and naming one here is a KeyError.
PHOTO_FORMATS = ("JPEG", "PNG", "WEBP")
#: The media library also keeps GIFs.
MEDIA_FORMATS = PHOTO_FORMATS + ("GIF",)


def open_image(source, formats=PHOTO_FORMATS):
    """``PIL.Image.open(source)`` limited to ``formats``. Raises what Pillow
    raises (``UnidentifiedImageError`` for anything else)."""
    from PIL import Image

    return Image.open(source, formats=list(formats))
