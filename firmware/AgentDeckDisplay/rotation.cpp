#include "rotation.h"

namespace deck {

uint8_t Rotation::page(const DeckState& state, uint32_t nowMs) {
  if (!started_ || state.rev != rev_) {
    // The first call and every new layout start on the first page, without
    // skipping ahead by the time that already went by.
    started_ = true;
    rev_ = state.rev;
    since_ = nowMs;
    index_ = 0;
  }
  // The parser puts a pinned page into the rotation, at the end if need be.
  if (state.pinned >= 0 && state.pinned < state.pageCount) {
    return static_cast<uint8_t>(state.pinned);
  }
  if (state.pageCount > 1) {
    // Unsigned sums, so the millisecond counter can wrap without notice.
    const uint32_t dwell = static_cast<uint32_t>(state.intervalSecs) * 1000;
    const uint32_t steps = (nowMs - since_) / dwell;
    index_ = static_cast<uint8_t>((index_ + steps) % state.pageCount);
    since_ += steps * dwell;
  }
  return index_;
}

}  // namespace deck
