#!/usr/bin/env python3
"""Convert Fusion Pixel Font (12px, proportional, zh_hans) into a C header.

The firmware draws its own text, so it ships a bitmap font with the project.
Fusion Pixel Font is licensed under the SIL Open Font License 1.1, which
allows redistribution; the license texts live in firmware/licenses/.

Only what a status screen can plausibly show is kept: every GB2312 hanzi,
Latin, punctuation, common symbols and the fullwidth forms. That keeps the
font small enough for the ESP8266's 1 MB application slot. Hanzi all sit in
the same 11x11 cell, so they are stored without per-glyph headers.

Usage:
    python tools/build_font.py <fusion-pixel-12px-proportional-zh_hans.bdf> <output.h>

Download the BDF from the project's releases:
    https://github.com/TakWolf/fusion-pixel-font/releases
"""

from __future__ import annotations

import sys
from pathlib import Path

# The cell every full-width glyph of this font occupies: width, height,
# x offset, y offset and advance, as given in the font's BBX and DWIDTH.
CELL = (11, 11, 0, -1, 12)
CELL_BYTES = CELL[1] * 2  # 11 pixels per row fit one padded byte pair


def gb2312_hanzi() -> set[int]:
    """Every code point GB2312 encodes in its two hanzi ranges."""
    out: set[int] = set()
    for lead in range(0xB0, 0xF8):
        for trail in range(0xA1, 0xFF):
            try:
                out.add(ord(bytes([lead, trail]).decode("gb2312")))
            except UnicodeDecodeError:
                continue
    return out


def wanted(cp: int, hanzi: set[int]) -> bool:
    if cp < 0x20:
        return False
    if 0x3000 <= cp <= 0x30FF:  # CJK punctuation, hiragana, katakana
        return True
    if 0x3200 <= cp <= 0x321F:  # circled numbers
        return True
    if 0x4E00 <= cp <= 0x9FFF:  # hanzi, but only those GB2312 defines
        return cp in hanzi
    if cp >= 0xAC00:
        return 0xFF00 <= cp <= 0xFFEF  # fullwidth and halfwidth forms
    if 0x0300 <= cp <= 0x036F:  # combining marks cannot stand alone
        return False
    return not 0x2800 <= cp <= 0x28FF  # braille


def parse_bdf(path: Path) -> list[dict]:
    glyphs: list[dict] = []
    current: dict | None = None
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("STARTCHAR"):
            current = {"name": line[10:].strip(), "rows": []}
        elif current is None:
            continue
        elif line.startswith("ENCODING"):
            current["cp"] = int(line.split()[1])
        elif line.startswith("DWIDTH"):
            current["advance"] = int(line.split()[1])
        elif line.startswith("BBX"):
            _, w, h, xoff, yoff = line.split()
            current.update(w=int(w), h=int(h), xoff=int(xoff), yoff=int(yoff))
        elif line.startswith("BITMAP"):
            current["bitmap"] = True
        elif line.startswith("ENDCHAR"):
            if "bitmap" in current and current.get("cp", -1) >= 0:
                glyphs.append(current)
            current = None
        elif current.get("bitmap"):
            current["rows"].append(line.strip())
    return glyphs


def pick_one(records: list[dict]) -> dict:
    """BDF files may list regional variants under one code point; the plain
    name is this locale's form, otherwise the first entry wins."""
    for record in records:
        if "." not in record["name"]:
            return record
    return records[0]


def pack_rows(glyph: dict) -> bytes:
    """Bitmap rows, each padded to whole bytes."""
    row_bytes = (glyph["w"] + 7) // 8
    rows = glyph["rows"]
    if len(rows) != glyph["h"]:
        raise ValueError(f"{glyph['name']}: expected {glyph['h']} rows, found {len(rows)}")
    out = bytearray()
    for row in rows:
        packed = bytes.fromhex(row.rjust(row_bytes * 2, "0"))
        if len(packed) != row_bytes:
            raise ValueError(f"{glyph['name']}: row wider than BBX")
        out += packed
    return bytes(out)


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    source, output = Path(sys.argv[1]), Path(sys.argv[2])
    hanzi = gb2312_hanzi()

    by_cp: dict[int, list[dict]] = {}
    for record in parse_bdf(source):
        by_cp.setdefault(record["cp"], []).append(record)
    chosen = [pick_one(records) for cp, records in sorted(by_cp.items()) if wanted(cp, hanzi)]

    cell_cps: list[int] = []
    cell_bits = bytearray()
    cps: list[int] = []
    offsets: list[int] = []
    data = bytearray()
    for glyph in chosen:
        shape = (glyph["w"], glyph["h"], glyph["xoff"], glyph["yoff"], glyph["advance"])
        for key in ("w", "h", "advance"):
            if not 0 <= glyph[key] <= 255:
                raise ValueError(f"{glyph['name']}: {key} out of range")
        for key in ("xoff", "yoff"):
            if not -128 <= glyph[key] <= 127:
                raise ValueError(f"{glyph['name']}: {key} out of range")
        bitmap = pack_rows(glyph)
        if shape == CELL:
            cell_cps.append(glyph["cp"])
            cell_bits += bitmap
            continue
        cps.append(glyph["cp"])
        offsets.append(len(data))
        # Glyph record: width, height, x offset, y offset, advance, then rows.
        data += bytes([*shape[:2], shape[2] & 0xFF, shape[3] & 0xFF, shape[4]])
        data += bitmap

    header = f"""// Generated by firmware/tools/build_font.py from Fusion Pixel Font 12px
// (proportional, zh_hans). Do not edit by hand.
//
// Fusion Pixel Font is licensed under the SIL Open Font License 1.1; the
// license texts live in firmware/licenses/.
#pragma once

#include <stdint.h>

namespace pixelfont {{

// Distance in pixels from the baseline to the top and bottom of a line.
constexpr uint8_t kAscent = 13;
constexpr uint8_t kDescent = 3;

// Full-width glyphs share one cell and are stored as bare bitmaps, two bytes
// per row: 11x11 pixels at x offset 0 and y offset -1, advancing 12.
constexpr uint8_t kCellWidth = {CELL[0]};
constexpr uint8_t kCellHeight = {CELL[1]};
constexpr int8_t kCellX = {CELL[2]};
constexpr int8_t kCellY = {CELL[3]};
constexpr uint8_t kCellAdvance = {CELL[4]};
constexpr uint16_t kCellBytes = {CELL_BYTES};
// Where the tables are kept. On the board they are far too large for its RAM
// and sit in flash; on the host they are ordinary memory. The ESP8266 reads
// flash a whole 32-bit word at a time, so the tables are only ever read
// through the reads in pixelfont.h, never by indexing them.
#if defined(ARDUINO_ARCH_ESP8266)
#define PIXELFONT_TABLE __attribute__((section(".irom.text"), aligned(4)))
#else
#define PIXELFONT_TABLE
#endif

constexpr uint16_t kCellCount = {len(cell_cps)};
extern const uint16_t kCellCodePoint[kCellCount] PIXELFONT_TABLE;
extern const uint8_t kCellBitmap[kCellCount * kCellBytes] PIXELFONT_TABLE;

// Everything else keeps its own metrics. Code points are in ascending order;
// glyph i starts at kData[kOffset[i]] with width, height, x offset, y offset
// and advance, followed by its rows.
constexpr uint16_t kGlyphCount = {len(cps)};
extern const uint16_t kCodePoint[kGlyphCount] PIXELFONT_TABLE;
extern const uint32_t kOffset[kGlyphCount] PIXELFONT_TABLE;
extern const uint8_t kData[{len(data)}] PIXELFONT_TABLE;

}}  // namespace pixelfont
"""
    body = ["// Generated by firmware/tools/build_font.py. Do not edit by hand.",
            '#include "pixelfont_data.h"', "", "namespace pixelfont {", ""]

    def emit(name: str, typ: str, values: list[int], size: str, per_line: int) -> None:
        body.append(f"const {typ} {name}[{size}] PIXELFONT_TABLE = {{")
        for start in range(0, len(values), per_line):
            chunk = ", ".join(f"0x{v:x}" for v in values[start:start + per_line])
            body.append(f"  {chunk},")
        body.append("};")
        body.append("")

    emit("kCellCodePoint", "uint16_t", cell_cps, "kCellCount", 16)
    emit("kCellBitmap", "uint8_t", list(cell_bits), "kCellCount * kCellBytes", 22)
    emit("kCodePoint", "uint16_t", cps, "kGlyphCount", 16)
    emit("kOffset", "uint32_t", offsets, "kGlyphCount", 12)
    emit("kData", "uint8_t", list(data), f"{len(data)}", 20)
    body.append("}  // namespace pixelfont")
    body.append("")

    output.with_suffix(".cpp").write_text("\n".join(body), encoding="utf-8", newline="\n")
    output.write_text(header, encoding="utf-8", newline="\n")
    cell_index = 2 * len(cell_cps)
    index_bytes = 6 * len(cps)
    total = len(cell_bits) + cell_index + len(data) + index_bytes
    print(f"source : {source.name}")
    print(f"glyphs : {len(chosen)} of {len(by_cp)} "
          f"(hanzi {sum(1 for cp in cell_cps + cps if 0x4E00 <= cp <= 0x9FFF)})")
    print(f"cells  : {len(cell_cps)} full-width, {len(cell_bits)} bytes + {cell_index} bytes index")
    print(f"others : {len(cps)} glyphs, {len(data)} bytes + {index_bytes} bytes index")
    print(f"total  : {total} bytes ({total / 1024:.1f} KiB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
