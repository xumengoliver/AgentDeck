// The screens the hardware shows. Pure C++ over a Canvas so a host harness
// can render and inspect them without a display attached.
#pragma once

#include <stdint.h>

#include "canvas.h"
#include "deckmodel.h"

namespace pages {

// A quiet, high-contrast palette: near-black background, one surface tone and
// a three-step text ramp. The status hues are only where they mean something:
// a 3px bar, a number or a status word. There is no second accent colour.
namespace palette {
constexpr deck::Color kBackground = deck::rgb(5, 7, 10);
constexpr deck::Color kSurface = deck::rgb(13, 20, 29);
constexpr deck::Color kBorder = deck::rgb(30, 41, 56);
constexpr deck::Color kTrack = deck::rgb(24, 33, 45);
constexpr deck::Color kText = deck::rgb(238, 243, 249);
constexpr deck::Color kSoft = deck::rgb(159, 176, 195);
constexpr deck::Color kFaint = deck::rgb(107, 124, 144);
constexpr deck::Color kAccent = deck::rgb(190, 242, 100);
constexpr deck::Color kWorking = deck::rgb(74, 222, 128);
constexpr deck::Color kApproval = deck::rgb(251, 191, 36);
constexpr deck::Color kWaiting = deck::rgb(96, 165, 250);
constexpr deck::Color kError = deck::rgb(251, 113, 133);
constexpr deck::Color kPaused = kSoft;
}  // namespace palette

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

// Draw a full frame of `page`. `utcSeconds` is the server clock now, so
// countdowns and ages keep running between polls; `staleSeconds` is how long
// ago the feed last answered, 0 while the data is current. The layout is
// static: the caller repaints when the data, the page or the minute changes.
void drawFrame(deck::Canvas& canvas, const deck::DeckState& state, deck::Page page,
               uint32_t utcSeconds, uint32_t staleSeconds);

// A centered 24px title with up to four quiet 12px lines under it. The address
// the user has to open (or the last line when there is none) is drawn in
// `tone`; a null ends the list early. Used before the first frame arrives and
// while the device is waiting to be set up.
void drawNotice(deck::Canvas& canvas, const char* title, const char* const* lines,
                deck::Color tone);

}  // namespace pages
