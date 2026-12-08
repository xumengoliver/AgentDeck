// Which page the screen shows as frames arrive and time passes. Pure C++
// with no clock of its own, so the host harness can drive it.
#pragma once

#include <stdint.h>

#include "deckmodel.h"

namespace deck {

class Rotation {
 public:
  // Index into `state.pages` of the page to show at `nowMs`, in
  // milliseconds. A frame with a new layout starts again from the first page.
  uint8_t page(const DeckState& state, uint32_t nowMs);

 private:
  uint32_t rev_ = 0;
  // When the page on screen took over.
  uint32_t since_ = 0;
  uint8_t index_ = 0;
  bool started_ = false;
};

}  // namespace deck
