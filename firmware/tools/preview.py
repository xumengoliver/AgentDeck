#!/usr/bin/env python3
"""Render the firmware's screens on this machine.

Builds tools/preview_main.cpp together with the sketch's portable code, runs
its checks (text, feed parsing, stored settings, band rendering) and writes
every screen as a PNG plus one contact sheet, so layout can be reviewed
without a display attached.

    python firmware/tools/preview.py <output dir> [--feed <file>]

Options:
    --cxx <command>        C++ compiler to use (default: $CXX, then c++)
    --feed <file>          A saved /device/state payload to render instead of
                           the built-in sample
"""

from __future__ import annotations

import argparse
import os
import struct
import subprocess
import sys
import zlib
from pathlib import Path

SIDE = 240
PAGES = ["overview", "progress", "balance", "tasks", "approvals", "clock"]
EXTRAS = ["stale", "pinned", "paged", "joining", "waiting", "setup", "choose", "unreachable",
          "unauthorized", "no_pages", "wifi_lost", "saved"]


def build(cxx: list[str], sources: list[Path], includes: list[Path], defines: list[str],
          output: Path) -> None:
    if os.path.basename(cxx[0]).lower() in ("cl", "cl.exe"):
        # MSVC spells its options differently, reads source files in the system
        # code page unless told otherwise, and scatters its object files.
        command = [*cxx, "-std:c++17", "-EHsc", "-W4", "-O1", "-utf-8", "-DNOMINMAX",
                   "-D_CRT_SECURE_NO_WARNINGS", f"-Fo{output.parent}{os.sep}"]
        command += [f"-I{include}" for include in includes]
        command += [f"-D{define}" for define in defines]
        command += [str(source) for source in sources] + [f"-Fe{output}"]
        subprocess.run(command, check=True)
        for source in sources:
            Path(output.parent, source.stem + ".obj").unlink(missing_ok=True)
        return
    command = [*cxx, "-std=c++17", "-Wall", "-Wextra", "-O1"]
    for define in defines:
        command.append(f"-D{define}")
    for include in includes:
        command += ["-I", str(include)]
    command += [str(source) for source in sources] + ["-o", str(output)]
    subprocess.run(command, check=True)


def write_png(path: Path, width: int, height: int, rgb: bytes) -> None:
    rows = b"".join(b"\x00" + rgb[y * width * 3:(y + 1) * width * 3] for y in range(height))

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(rows, 9))
           + chunk(b"IEND", b""))
    path.write_bytes(png)


def read_ppm(path: Path) -> bytes:
    data = path.read_bytes()
    # Header: magic, size, max value, then the pixels.
    fields = data.split(b"\n", 3)
    return fields[3]


def upscale(rgb: bytes, width: int, height: int, factor: int) -> tuple[bytes, int, int]:
    out = bytearray()
    for y in range(height):
        row = rgb[y * width * 3:(y + 1) * width * 3]
        line = bytearray()
        for x in range(width):
            line += row[x * 3:x * 3 + 3] * factor
        out += bytes(line) * factor
    return bytes(out), width * factor, height * factor


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    parser.add_argument("output", type=Path)
    parser.add_argument("--cxx", default=os.environ.get("CXX", "c++"))
    parser.add_argument("--feed", type=Path)
    args = parser.parse_args()

    here = Path(__file__).resolve().parent
    sketch = here.parent / "AgentDeckDisplay"
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)

    sources = [here / "preview_main.cpp", sketch / "text.cpp", sketch / "pixelfont.cpp",
               sketch / "pixelfont_data.cpp", sketch / "pages.cpp", sketch / "notices.cpp",
               sketch / "deckjson.cpp", sketch / "rotation.cpp", sketch / "config_store.cpp",
               sketch / "offers.cpp"]

    cxx = args.cxx.split()
    executable = output / ("preview.exe" if os.name == "nt" else "preview")
    build(cxx, sources, [sketch], [], executable)
    run = [str(executable), str(output)]
    if args.feed:
        run.append(str(args.feed.resolve()))
    subprocess.run(run, check=True)

    order = [f"page_{name}" for name in PAGES] + [f"empty_{index}" for index in range(6)] \
        + [f"state_{name}" for name in EXTRAS]
    images = []
    for name in order:
        ppm = output / f"{name}.ppm"
        rgb = read_ppm(ppm)
        write_png(output / f"{name}.png", SIDE, SIDE, rgb)
        images.append(upscale(rgb, SIDE, SIDE, 3))
        ppm.unlink()

    # Two rows: the six pages, then the quiet screens and the states around them.
    columns = 6
    cell = SIDE * 3
    gap = 12
    rows = (len(images) + columns - 1) // columns
    sheet_w = columns * cell + (columns + 1) * gap
    sheet_h = rows * cell + (rows + 1) * gap
    sheet = bytearray(b"\x16\x16\x16" * (sheet_w * sheet_h))
    for index, (rgb, _, _) in enumerate(images):
        left = gap + (index % columns) * (cell + gap)
        top = gap + (index // columns) * (cell + gap)
        for y in range(cell):
            start = ((top + y) * sheet_w + left) * 3
            sheet[start:start + cell * 3] = rgb[y * cell * 3:(y + 1) * cell * 3]
    write_png(output / "sheet.png", sheet_w, sheet_h, bytes(sheet))
    executable.unlink()
    print(f"wrote {len(order)} screens and sheet.png to {output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
