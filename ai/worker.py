"""Upscale one image 4x with Real-ESRGAN, then fit it to a maximum size.

Run by the AI toolkit's own Python (not the system one):
    worker.py IN OUT MAX Q
Exit codes: 0 ok, 1 any failure, 3 input image is too large.
"""
import sys

MAX_INPUT_MEGAPIXELS = 12


def main(argv):
    if len(argv) != 5:
        print("usage: worker.py IN OUT MAX Q", file=sys.stderr)
        return 1
    src, dst, longest, quality = argv[1], argv[2], int(argv[3]), int(argv[4])

    from PIL import Image, ImageOps
    from realesrgan_ncnn_py import Realesrgan

    Image.MAX_IMAGE_PIXELS = None  # Pillow's own bomb guard would turn an oversized image into exit 1
    img = Image.open(src)
    if img.width * img.height > MAX_INPUT_MEGAPIXELS * 1_000_000:
        print("image is larger than %d megapixels" % MAX_INPUT_MEGAPIXELS, file=sys.stderr)
        return 3
    img = ImageOps.exif_transpose(img).convert("RGB")

    out = Realesrgan(gpuid=0, model=4).process_pil(img)

    scale = longest / max(out.size)
    if scale < 1:
        out = out.resize((max(1, round(out.width * scale)), max(1, round(out.height * scale))),
                         Image.LANCZOS)
    out.save(dst, "JPEG", quality=quality)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception as exc:  # report once, let the server decide whether to retry
        print("%s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        sys.exit(1)
