// The screens the hardware shows. Pure C++ over a Canvas so a host harness
// can render and inspect them without a display attached.
#pragma once

#include <stdint.h>

#include "canvas.h"
#include "deckmodel.h"

namespace pages {

// A quiet, high-contrast palette: black background, outlined cards instead of a
// lifted surface, and a bright text ramp, so small 12px labels stay readable on
// the panel's dim gamma. The status hues are only where they mean something: a
// 3px bar, a number or a status word. There is no second accent colour.
namespace palette {
constexpr deck::Color kBackground = deck::rgb(0, 0, 0);
// Cells and cards are outlined, not filled: on the panel any lift above the
// background reads as a light grey, which un-does the high-contrast look.
constexpr deck::Color kSurface = deck::rgb(0, 0, 0);
constexpr deck::Color kBorder = deck::rgb(64, 66, 74);
// The panel runs a little green; a touch more red and blue in the white ramp
// pulls it back towards neutral without tinting the status hues.
constexpr deck::Color kText = deck::rgb(255, 249, 253);
constexpr deck::Color kSoft = deck::rgb(214, 209, 217);
constexpr deck::Color kFaint = deck::rgb(166, 160, 169);
constexpr deck::Color kAccent = deck::rgb(226, 255, 138);
constexpr deck::Color kWorking = deck::rgb(125, 240, 163);
constexpr deck::Color kApproval = deck::rgb(255, 209, 102);
constexpr deck::Color kWaiting = deck::rgb(143, 211, 255);
constexpr deck::Color kError = deck::rgb(255, 143, 163);
constexpr deck::Color kPaused = kSoft;
}  // namespace palette

// Colour of a percentage quota by how much of the window is left. Half or more
// is healthy, a fifth or more is worth noticing, five per cent or more is a
// warning and under that it is effectively gone.
deck::Color quotaColor(uint8_t remaining);

// Local wall-clock time for a frame.
struct Clock {
  uint16_t year;
  uint8_t month;
  uint8_t day;
  uint8_t weekday;  // 0 = Monday
  uint8_t hour;
  uint8_t minute;
  uint8_t second;
};

Clock clockFromEpoch(uint32_t localSeconds);

// Draw a full frame of `page` and `chunk`, the screenful the rotation picked
// for a list longer than one chunk. `utcSeconds` is the server clock now, so
// countdowns and ages keep running between polls; `staleSeconds` is how long
// ago the feed last answered, 0 while the data is current. The layout is
// static: the caller repaints when the data, the page, the chunk or the
// minute changes.
void drawFrame(deck::Canvas& canvas, const deck::DeckState& state, deck::Page page,
               uint8_t chunk, uint32_t utcSeconds, uint32_t staleSeconds);

// A centered 24px title with up to four quiet 12px lines under it. The address
// the user has to open (or the last line when there is none) is drawn in
// `tone`; a null ends the list early. Used before the first frame arrives and
// while the device is waiting to be set up.
void drawNotice(deck::Canvas& canvas, const char* title, const char* const* lines,
                deck::Color tone);

}  // namespace pages
