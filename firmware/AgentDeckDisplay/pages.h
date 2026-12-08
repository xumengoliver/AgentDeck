// The screens the hardware shows. Pure C++ over a Canvas so a host harness
// can render and inspect them without a display attached.
#pragma once

#include <stdint.h>

#include "canvas.h"
#include "deckmodel.h"

namespace pages {

// Colors shared by every screen; kept close to the console's palette.
namespace palette {
constexpr deck::Color kBackground = deck::rgb(5, 7, 10);
constexpr deck::Color kPanel = deck::rgb(15, 22, 32);
constexpr deck::Color kBorder = deck::rgb(38, 50, 68);
constexpr deck::Color kText = deck::rgb(230, 237, 243);
constexpr deck::Color kSoft = deck::rgb(154, 167, 184);
constexpr deck::Color kFaint = deck::rgb(102, 116, 138);
constexpr deck::Color kAccent = deck::rgb(200, 245, 106);
constexpr deck::Color kWorking = deck::rgb(74, 222, 128);
constexpr deck::Color kApproval = deck::rgb(251, 191, 36);
constexpr deck::Color kWaiting = deck::rgb(96, 165, 250);
constexpr deck::Color kError = deck::rgb(251, 113, 133);
constexpr deck::Color kPaused = deck::rgb(148, 163, 184);
constexpr deck::Color kTrack = deck::rgb(30, 41, 59);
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
// ago the feed last answered, 0 while the data is current.
void drawFrame(deck::Canvas& canvas, const deck::DeckState& state, deck::Page page,
               uint32_t utcSeconds, uint32_t staleSeconds);

// A centered title with up to three lines under it, the last in `tone`; a
// null ends the list early. Used before the first frame arrives and while the
// device is waiting to be set up.
void drawNotice(deck::Canvas& canvas, const char* title, const char* const* lines,
                deck::Color tone);

}  // namespace pages
