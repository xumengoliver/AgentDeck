// The board this sketch is built for: an ESP8266 in NodeMCU dress driving an
// ST7789 panel over hardware SPI, wired the way the SD² desktop display is.
//
// The panel is driven by the TFT_eSPI copy in firmware/libraries/TFT_eSPI, so
// its User_Setup.h holds the pins and the SPI speed. The values here mirror
// that wiring (so the sketch has one place to look) and hold the rotation and
// inversion the sketch applies at start-up.
#pragma once

#include <stdint.h>

namespace board {

constexpr int kPanelWidth = 240;
constexpr int kPanelHeight = 240;

// Keep these in sync with firmware/libraries/TFT_eSPI/User_Setup.h: D8 chip
// select, D3 data or command, D4 reset, D1 backlight. The clock and data lines
// are the ESP8266's own hardware SPI pair, D5 and D7.
constexpr uint8_t kPinChipSelect = 15;
constexpr uint8_t kPinDataCommand = 0;
constexpr uint8_t kPinReset = 2;
constexpr uint8_t kPinBacklight = 5;

// TFT_eSPI rotation: 0 is the orientation the reference firmware uses; 1–3
// turn the picture a quarter, half or three quarters round.
constexpr uint8_t kRotation = 0;

// IPS panels show inverted unless told otherwise. A screen that comes up light
// where it should be dark wants this off.
constexpr bool kPanelInvert = true;

}  // namespace board
