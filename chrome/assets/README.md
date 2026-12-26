# Service icon assets

`soft-service-icons.webp` is a transparent, two-cell sprite used by the popup. The left half is NetEase Music; the right half is Feishu. CSS displays each cell independently.

The full-size source is in `docs/assets/soft-service-icons.png`. To rebuild the 3× web asset, run `cwebp -lossless -z 9 -resize 432 216 docs/assets/soft-service-icons.png -o chrome/assets/soft-service-icons.webp`.

Created with the built-in image generation tool, using the existing application icon as reference. Generation brief: two optically balanced, front-facing service icons on a transparent 2:1 sheet; a softly beveled red NetEase Music medallion and a pearl-white Feishu speech bubble with the blue/cyan folded-bird mark; rounded satin 3D forms, gentle upper-left lighting, generous transparent padding, no text, plants, paper, lamp or external drop shadows.
