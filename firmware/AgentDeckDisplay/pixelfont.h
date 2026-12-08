// Glyph access for the bundled Fusion Pixel 12px font. See pixelfont_data.h
// for the generated tables.
#pragma once

#include <stdint.h>

namespace pixelfont {

struct Glyph {
  // Packed rows, (w + 7) / 8 bytes each, in a table: read with tableByte.
  const uint8_t* rows;
  uint8_t w;
  uint8_t h;
  uint8_t advance;
  int8_t x;  // bearing from the pen position to the glyph's left edge
  int8_t y;  // offset of the glyph's bottom edge below the baseline
};

// Look a code point up. A miss leaves `glyph` untouched.
bool lookup(uint32_t cp, Glyph* glyph);

// A byte and a 16-bit entry of a table, wherever the board keeps it: the
// ESP8266 reads flash a whole 32-bit word at a time, so nothing indexes into
// a table directly.
uint8_t tableByte(const uint8_t* at);
uint16_t tableHalf(const uint16_t* at);

}  // namespace pixelfont
