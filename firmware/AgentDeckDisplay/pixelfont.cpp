#include "pixelfont.h"

#include "pixelfont_data.h"

namespace pixelfont {

#if defined(ARDUINO_ARCH_ESP8266)
// The ESP8266 can load whole 32-bit words out of flash and nothing smaller,
// so a byte or a half is taken from the word that holds it.
uint32_t wordAround(const void* at) {
  const uintptr_t address = reinterpret_cast<uintptr_t>(at) & ~static_cast<uintptr_t>(3);
  return *reinterpret_cast<const uint32_t*>(address);
}

uint8_t tableByte(const uint8_t* at) {
  return static_cast<uint8_t>(wordAround(at) >> (8 * (reinterpret_cast<uintptr_t>(at) & 3)));
}

uint16_t tableHalf(const uint16_t* at) {
  return static_cast<uint16_t>(wordAround(at) >> (8 * (reinterpret_cast<uintptr_t>(at) & 2)));
}
#else
// Ordinary memory, where every size loads.
uint8_t tableByte(const uint8_t* at) { return *at; }

uint16_t tableHalf(const uint16_t* at) { return *at; }
#endif

namespace {

// Index of `cp` in an ascending table of 16-bit entries, or -1.
int find(const uint16_t* table, uint16_t count, uint32_t cp) {
  int lo = 0;
  int hi = static_cast<int>(count) - 1;
  while (lo <= hi) {
    const int mid = (lo + hi) / 2;
    const uint32_t value = tableHalf(table + mid);
    if (value == cp) return mid;
    if (value < cp) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return -1;
}

}  // namespace

bool lookup(uint32_t cp, Glyph* glyph) {
  if (cp > 0xFFFF) return false;
  const int cell = find(kCellCodePoint, kCellCount, cp);
  if (cell >= 0) {
    glyph->rows = kCellBitmap + cell * kCellBytes;
    glyph->w = kCellWidth;
    glyph->h = kCellHeight;
    glyph->advance = kCellAdvance;
    glyph->x = kCellX;
    glyph->y = kCellY;
    return true;
  }
  const int index = find(kCodePoint, kGlyphCount, cp);
  if (index < 0) return false;
  // Offsets are 32-bit entries of an aligned table, so this one loads whole.
  const uint8_t* record = kData + kOffset[index];
  glyph->w = tableByte(record);
  glyph->h = tableByte(record + 1);
  glyph->x = static_cast<int8_t>(tableByte(record + 2));
  glyph->y = static_cast<int8_t>(tableByte(record + 3));
  glyph->advance = tableByte(record + 4);
  glyph->rows = record + 5;
  return true;
}

}  // namespace pixelfont
