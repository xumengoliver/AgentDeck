// An ST7789 panel on hardware SPI, as the last stop of the band renderer: it
// takes each band of a frame and writes it straight to the panel, so no frame
// is ever held in memory.
#pragma once

#include "render.h"

namespace deck {

class St7789Panel : public BandSink {
 public:
  // Wake the panel, clear it to black and light the backlight.
  void begin();

  // Fill the panel with black.
  void clear();

  // Hand one band to TFT_eSPI; the library sets the window and writes it.
  void presentBand(int top, int rows, const Color* pixels) override;
};

}  // namespace deck
