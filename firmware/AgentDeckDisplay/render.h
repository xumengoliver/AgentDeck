// Whole frames for a panel that has no room for one.
//
// The ST7789 keeps whatever was last drawn, but an ESP8266 cannot hold a
// 240x240x16-bit frame to compose in. So a frame is drawn in horizontal bands:
// each band is rendered into a small raster through a canvas that shows only
// that band, then handed to the panel before the next one is drawn. Nothing is
// ever cleared ahead of the pixels that replace it, so pages change without a
// flash of blank panel. Pure C++, like the pages, so the host harness can
// check it against a full frame buffer.
#pragma once

#include <string.h>

#include "canvas.h"

namespace deck {

// A few scanlines of true-colour pixels in memory.
class Raster : public Canvas {
 public:
  Raster(Color* pixels, int width, int height)
      : pixels_(pixels), width_(width), height_(height) {}

  int width() const override { return width_; }
  int height() const override { return height_; }
  bool coversRows(int y, int h) const override { return y + h > 0 && y < height_; }

  void fillRect(int x, int y, int w, int h, Color color) override {
    clip(&x, &y, &w, &h);
    for (int row = y; row < y + h; ++row) {
      Color* out = pixels_ + row * width_ + x;
      for (int i = 0; i < w; ++i) *out++ = color;
    }
  }

  void pushRows(int x, int y, int w, int h, const Color* row) override {
    // Columns cut off on the left are skipped in the row as well.
    const int skip = x < 0 ? -x : 0;
    clip(&x, &y, &w, &h);
    if (h <= 0 || w <= 0) return;
    for (int line = y; line < y + h; ++line) {
      memcpy(pixels_ + line * width_ + x, row + skip, static_cast<size_t>(w) * sizeof(Color));
    }
  }

  const Color* pixels() const { return pixels_; }

 private:
  // Keep the part of a rectangle that lies inside the raster.
  void clip(int* x, int* y, int* w, int* h) const {
    const int right = *x + *w;
    const int bottom = *y + *h;
    if (*x < 0) *x = 0;
    if (*y < 0) *y = 0;
    const int r = right > width_ ? width_ : right;
    const int b = bottom > height_ ? height_ : bottom;
    *w = r - *x;
    *h = b - *y;
  }

  Color* const pixels_;
  const int width_;
  const int height_;
};

// The rows of a frame between `top` and `top + rows`, moved up to start at
// zero. Whatever falls outside them is dropped.
class Band : public Canvas {
 public:
  Band(Canvas& canvas, int top, int rows) : canvas_(canvas), top_(top), rows_(rows) {}

  int width() const override { return canvas_.width(); }
  int height() const override { return rows_; }
  bool coversRows(int y, int h) const override { return y + h > top_ && y < top_ + rows_; }

  void fillRect(int x, int y, int w, int h, Color color) override {
    y -= top_;
    if (y < 0) {
      h += y;
      y = 0;
    }
    if (y + h > rows_) h = rows_ - y;
    if (h > 0) canvas_.fillRect(x, y, w, h, color);
  }

  void pushRows(int x, int y, int w, int h, const Color* row) override {
    // All rows are the same, so trimming them only moves where they land.
    if (y + h <= top_ || y >= top_ + rows_) return;
    canvas_.pushRows(x, y - top_, w, h, row);
  }

 private:
  Canvas& canvas_;
  const int top_;
  const int rows_;
};

// Receives the bands of a frame, top one first.
class BandSink {
 public:
  virtual ~BandSink() = default;
  // Show `rows` scanlines, `width` pixels each, as the band at screen row `top`.
  virtual void presentBand(int top, int rows, const Color* pixels) = 0;
};

class BandRenderer {
 public:
  // `pixels` holds `width` * `rows` colors and stays owned by the caller.
  BandRenderer(BandSink& sink, int width, int rows, Color* pixels)
      : sink_(sink), width_(width), bandRows_(rows), pixels_(pixels) {}

  // Draw one frame of `height` rows. `draw` is called once per band with a
  // canvas limited to that band.
  template <typename Draw>
  void render(int height, Draw draw) const {
    for (int top = 0; top < height; top += bandRows_) {
      const int rest = height - top;
      const int rows = rest < bandRows_ ? rest : bandRows_;
      Raster raster(pixels_, width_, rows);
      // Pages paint their own background; this only makes sure a page that
      // leaves rows out cannot show the previous frame there.
      raster.fillRect(0, 0, width_, rows, 0);
      Band band(raster, top, rows);
      draw(band);
      sink_.presentBand(top, rows, raster.pixels());
    }
  }

 private:
  BandSink& sink_;
  const int width_;
  const int bandRows_;
  Color* const pixels_;
};

}  // namespace deck
