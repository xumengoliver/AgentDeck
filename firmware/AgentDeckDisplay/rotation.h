// Which page and chunk the screen shows as frames arrive and time passes.
// Pure C++ with no clock of its own, so the host harness can drive it.
#pragma once

#include <stdint.h>

#include "deckmodel.h"

namespace deck {

// How many items a list page shows at once. Longer lists are shown in chunks
// of this size, each taking its own turn of the rotation.
constexpr uint8_t kListRows = 3;
constexpr uint8_t kApprovalCards = 2;

// Turns a page needs to show all of its items, at least one even when it has
// none: a chunk is a screenful, and an empty page still needs its turn.
uint8_t chunkCount(const DeckState& state, Page page);

// True when a page has nothing to show. Overview and clock always have
// something (the summary and the time), so they are never empty.
bool pageEmpty(const DeckState& state, Page page);

// Indices into `state.pages` of the pages that take part in the rotation, in
// order and at most `max` of them. With `skipEmpty` off this is every page.
// When every page is empty the first page is kept, so a frame still has a page
// to draw instead of a blank screen.
uint8_t visiblePages(const DeckState& state, uint8_t* out, uint8_t max);

class Rotation {
 public:
  struct View {
    // Index into `state.pages` of the page to show.
    uint8_t page = 0;
    // Which screenful of that page: 0 for its first rows or cards.
    uint8_t chunk = 0;
    // How many screenfuls the page has; 1 for pages that never page.
    uint8_t chunks = 1;
  };

  // What to show at `nowMs`, in milliseconds. The schedule is the pages in
  // order, each repeated as often as it has chunks; a pinned page takes the
  // whole schedule as its own chunks. A frame with a new layout starts again
  // from the first view. The cursor moves one turn at a time, so a list that
  // grows or shrinks between polls cannot remap elapsed time onto other pages.
  View view(const DeckState& state, uint32_t nowMs);

 private:
  uint32_t rev_ = 0;
  // When the current turn took over.
  uint32_t since_ = 0;
  // The page and chunk on screen. This is a cursor, not an index derived from
  // elapsed time: data changes alter the number of turns and must not make a
  // previous page appear again.
  uint8_t page_ = 0;
  uint8_t chunk_ = 0;
  bool started_ = false;
};

}  // namespace deck
