#include <string.h>

#include "text.h"

#include "pixelfont.h"

namespace decktext {

namespace {

// The font's widest glyph at the largest scale anyone draws with.
constexpr int kMaxScale = 6;
constexpr int kMaxGlyphWidth = 16;
constexpr int kRowPixels = kMaxGlyphWidth * kMaxScale;

deck::Color gRow[kRowPixels];

// Hollow 5x7 box standing in for code points the font lacks.
const uint8_t kMissingRows[] = {0xF8, 0x88, 0x88, 0x88, 0x88, 0x88, 0xF8};

// Resolve a code point, falling back to the box so nothing ever silently
// vanishes.
void glyphFor(uint32_t cp, pixelfont::Glyph* glyph) {
  if (pixelfont::lookup(cp, glyph)) return;
  glyph->rows = kMissingRows;
  glyph->w = 5;
  glyph->h = 7;
  glyph->advance = 6;
  glyph->x = 0;
  glyph->y = 0;
}

void drawGlyph(deck::Canvas& canvas, int x, int baseline, const pixelfont::Glyph& glyph,
               uint8_t scale, deck::Color fg, deck::Color bg) {
  if (glyph.w == 0 || glyph.h == 0 || glyph.w * scale > kRowPixels) return;
  const int left = x + glyph.x * scale;
  const int top = baseline - (glyph.y + glyph.h) * scale;
  const int stride = (glyph.w + 7) / 8;
  for (int row = 0; row < glyph.h; ++row) {
    if (!canvas.coversRows(top + row * scale, scale)) continue;
    const uint8_t* bits = glyph.rows + row * stride;
    bool blank = true;
    for (int byte = 0; byte < stride && blank; ++byte) blank = pixelfont::tableByte(bits + byte) == 0;
    // Rows without a lit pixel would only repaint the background.
    if (blank) continue;
    deck::Color* out = gRow;
    for (int col = 0; col < glyph.w; ++col) {
      const uint8_t bitsByte = pixelfont::tableByte(bits + (col >> 3));
      const deck::Color color = (bitsByte & (0x80 >> (col & 7))) ? fg : bg;
      for (int s = 0; s < scale; ++s) *out++ = color;
    }
    canvas.pushRows(left, top + row * scale, glyph.w * scale, scale, gRow);
  }
}

// Decide what of `text` fits in `maxWidth`. `cut` is the first byte left out
// and `ellipsis` says whether the ellipsis has to replace the rest.
void fitText(const char* text, uint8_t scale, int maxWidth, const char** cut, int* used,
             bool* ellipsis) {
  pixelfont::Glyph glyph;
  glyphFor(0x2026, &glyph);  // …
  const int dots = glyph.advance * scale;
  const char* cursor = text;
  int width = 0;
  while (*cursor) {
    const char* next = cursor;
    glyphFor(nextChar(&next), &glyph);
    if (width + glyph.advance * scale > maxWidth) break;
    width += glyph.advance * scale;
    cursor = next;
  }
  *ellipsis = *cursor != '\0' && dots <= maxWidth;
  if (*ellipsis) {
    // Take characters off the end until the ellipsis fits too.
    while (width + dots > maxWidth) {
      // Step back over one UTF-8 sequence: continuation bytes start with 10.
      const char* back = cursor - 1;
      while (back > text && (static_cast<uint8_t>(*back) & 0xC0) == 0x80) --back;
      const char* start = back;
      width = 0;
      for (const char* scan = text; scan < back;) {
        glyphFor(nextChar(&scan), &glyph);
        width += glyph.advance * scale;
      }
      cursor = start;
    }
  }
  *cut = cursor;
  *used = width;
}

}  // namespace

uint32_t nextChar(const char** text) {
  const unsigned char* s = reinterpret_cast<const unsigned char*>(*text);
  const uint8_t first = *s;
  if (first == 0) return 0;
  ++s;
  if (first < 0x80) {
    *text = reinterpret_cast<const char*>(s);
    return first;
  }
  int extra;
  uint32_t cp;
  if ((first & 0xE0) == 0xC0) {
    extra = 1;
    cp = first & 0x1F;
  } else if ((first & 0xF0) == 0xE0) {
    extra = 2;
    cp = first & 0x0F;
  } else if ((first & 0xF8) == 0xF0) {
    extra = 3;
    cp = first & 0x07;
  } else {
    *text = reinterpret_cast<const char*>(s);
    return 0xFFFD;
  }
  for (int i = 0; i < extra; ++i) {
    const uint8_t next = *s;
    if ((next & 0xC0) != 0x80) break;
    cp = (cp << 6) | (next & 0x3F);
    ++s;
  }
  *text = reinterpret_cast<const char*>(s);
  return cp;
}

int measure(const char* text) {
  pixelfont::Glyph glyph;
  int width = 0;
  while (*text) {
    glyphFor(nextChar(&text), &glyph);
    width += glyph.advance;
  }
  return width;
}

namespace {

int drawRange(deck::Canvas& canvas, int x, int y, const char* begin, const char* end,
              uint8_t scale, deck::Color fg, deck::Color bg) {
  pixelfont::Glyph glyph;
  const char* cursor = begin;
  while (cursor < end && *cursor) {
    glyphFor(nextChar(&cursor), &glyph);
    drawGlyph(canvas, x, y, glyph, scale, fg, bg);
    x += glyph.advance * scale;
  }
  return x;
}

}  // namespace

int draw(deck::Canvas& canvas, int x, int y, const char* text, uint8_t scale, deck::Color fg,
         deck::Color bg) {
  return drawSpan(canvas, x, y, text, text + strlen(text), scale, fg, bg);
}

int drawSpan(deck::Canvas& canvas, int x, int y, const char* begin, const char* end,
             uint8_t scale, deck::Color fg, deck::Color bg) {
  return drawRange(canvas, x, y, begin, end, scale, fg, bg);
}

const char* wrapLine(const char* text, uint8_t scale, int maxWidth) {
  pixelfont::Glyph glyph;
  const char* cursor = text;
  const char* lastSpace = nullptr;
  int width = 0;
  while (*cursor) {
    const char* next = cursor;
    const uint32_t cp = nextChar(&next);
    glyphFor(cp, &glyph);
    if (width + glyph.advance * scale > maxWidth) {
      // Keep Latin words whole when a space marks a reasonable break.
      if (lastSpace && cp != ' ') return lastSpace;
      return cursor;
    }
    width += glyph.advance * scale;
    cursor = next;
    if (cp == ' ') lastSpace = cursor;
  }
  return cursor;
}

int drawFitted(deck::Canvas& canvas, int x, int y, const char* text, uint8_t scale, int maxWidth,
               deck::Color fg, deck::Color bg) {
  if (maxWidth <= 0) return x;
  const char* cut = text;
  int used = 0;
  bool ellipsis = false;
  fitText(text, scale, maxWidth, &cut, &used, &ellipsis);
  int pen = drawRange(canvas, x, y, text, cut, scale, fg, bg);
  if (ellipsis) {
    pixelfont::Glyph dots;
    glyphFor(0x2026, &dots);
    drawGlyph(canvas, pen, y, dots, scale, fg, bg);
    pen += dots.advance * scale;
  }
  return pen;
}

int drawFittedRight(deck::Canvas& canvas, int right, int y, const char* text, uint8_t scale,
                    int maxWidth, deck::Color fg, deck::Color bg) {
  if (maxWidth <= 0) return right;
  const char* cut = text;
  int used = 0;
  bool ellipsis = false;
  fitText(text, scale, maxWidth, &cut, &used, &ellipsis);
  pixelfont::Glyph dots;
  glyphFor(0x2026, &dots);
  const int width = used + (ellipsis ? dots.advance * scale : 0);
  return drawFitted(canvas, right - width, y, text, scale, maxWidth, fg, bg);
}

int drawCentered(deck::Canvas& canvas, int centerX, int y, const char* text, uint8_t scale,
                 deck::Color fg, deck::Color bg) {
  return draw(canvas, centerX - measure(text) * scale / 2, y, text, scale, fg, bg);
}

}  // namespace decktext
