// Drawing surface the pages draw on. The ST7789 driver implements it over
// SPI; the host preview harness implements it into a framebuffer, so page
// layout can be checked without hardware.
#pragma once

#include <stdint.h>

namespace deck {

using Color = uint16_t;

constexpr Color rgb(uint8_t r, uint8_t g, uint8_t b) {
  return static_cast<Color>(((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3));
}

class Canvas {
 public:
  virtual ~Canvas() = default;
  virtual int width() const = 0;
  virtual int height() const = 0;
  // Whether any of the `h` scanlines from y can be drawn on, so work that
  // would be clipped entirely can be skipped up front.
  virtual bool coversRows(int y, int h) const = 0;
  // Fill an axis-aligned rectangle. Part or all of it may lie outside the
  // screen; only the visible part is drawn.
  virtual void fillRect(int x, int y, int w, int h, Color color) = 0;
  // Draw `h` identical rows of `w` pixels starting at (x, y). `row` holds
  // exactly `w` pixels and stays owned by the caller.
  virtual void pushRows(int x, int y, int w, int h, const Color* row) = 0;
};

inline void outline(Canvas& canvas, int x, int y, int w, int h, Color color) {
  canvas.fillRect(x, y, w, 1, color);
  canvas.fillRect(x, y + h - 1, w, 1, color);
  canvas.fillRect(x, y, 1, h, color);
  canvas.fillRect(x + w - 1, y, 1, h, color);
}

}  // namespace deck
