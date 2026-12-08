#include "st7789.h"

#include <Arduino.h>
#include <TFT_eSPI.h>

#include "board.h"

namespace deck {

namespace {

// The reference firmware drives this panel with TFT_eSPI, and only that
// library's ST7789_2 initialisation works on this 240x240 board; a hand-rolled
// driver left it dark. Keep the panel behind the same library.
TFT_eSPI tft;

}  // namespace

void St7789Panel::begin() {
  pinMode(board::kPinBacklight, OUTPUT);
  // The backlight is wired active low: the reference firmware dims it with
  // analogWrite(1023 - brightness), which is high for dark.
  digitalWrite(board::kPinBacklight, LOW);

  tft.init();
  tft.setRotation(board::kRotation);
  tft.invertDisplay(board::kPanelInvert ? 1 : 0);
  tft.fillScreen(0);
}

void St7789Panel::clear() { tft.fillScreen(0); }

void St7789Panel::presentBand(int top, int rows, const Color* pixels) {
  tft.pushImage(0, top, board::kPanelWidth, rows,
                reinterpret_cast<uint16_t*>(const_cast<Color*>(pixels)));
  // The radio needs its turn between bands, or it drops off the network.
  yield();
}

}  // namespace deck
