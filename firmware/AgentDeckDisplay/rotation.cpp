#include "rotation.h"

namespace deck {

namespace {

// Index of the turn showing at `nowMs`, counted from `since`. Unsigned
// arithmetic, so the millisecond counter can wrap without notice.
uint8_t turn(const uint32_t since, uint16_t turns, uint16_t intervalSecs, uint32_t nowMs) {
  // The parser keeps the interval in 2..3600; a state built by hand may not.
  const uint32_t seconds = intervalSecs != 0 ? intervalSecs : 5;
  const uint32_t dwell = seconds * 1000;
  return static_cast<uint8_t>(((nowMs - since) / dwell) % turns);
}

}  // namespace

uint8_t chunkCount(const DeckState& state, Page page) {
  uint16_t items = 0;
  uint8_t perPage = 1;
  switch (page) {
    case Page::Progress:
    case Page::Tasks:
      items = state.agentCount;
      perPage = kListRows;
      break;
    case Page::Balance:
      items = state.quotaCount;
      perPage = kListRows;
      break;
    case Page::Approvals:
      items = state.approvalCount;
      perPage = kApprovalCards;
      break;
    case Page::Overview:
    case Page::Clock:
      return 1;
  }
  const uint16_t chunks = static_cast<uint16_t>((items + perPage - 1) / perPage);
  return chunks > 0 ? static_cast<uint8_t>(chunks) : 1;
}

bool pageEmpty(const DeckState& state, Page page) {
  switch (page) {
    case Page::Progress:
    case Page::Tasks:
      return state.agentCount == 0;
    case Page::Balance:
      return state.quotaCount == 0;
    case Page::Approvals:
      return state.approvalCount == 0;
    case Page::Overview:
    case Page::Clock:
      return false;
  }
  return false;
}

uint8_t visiblePages(const DeckState& state, uint8_t* out, uint8_t max) {
  uint8_t count = 0;
  for (uint8_t i = 0; i < state.pageCount && count < max; ++i) {
    if (state.skipEmpty && pageEmpty(state, state.pages[i])) continue;
    out[count++] = i;
  }
  if (count == 0 && state.pageCount > 0 && max > 0) out[count++] = 0;
  return count;
}

Rotation::View Rotation::view(const DeckState& state, uint32_t nowMs) {
  View view;
  if (!started_ || state.rev != rev_) {
    // The first call and every new layout start on the first view, without
    // skipping ahead by the time that already went by.
    started_ = true;
    rev_ = state.rev;
    since_ = nowMs;
  }

  uint8_t visible[kMaxPages];
  const uint8_t visibleCount = visiblePages(state, visible, kMaxPages);

  // The parser puts a pinned page into the rotation, at the end if need be; it
  // alone makes up the schedule and turns through its own chunks. If the filter
  // removed an empty pinned page, fall through to the rotation instead.
  if (state.pinned >= 0 && state.pinned < state.pageCount &&
      (!state.skipEmpty || !pageEmpty(state, state.pages[state.pinned]))) {
    view.page = static_cast<uint8_t>(state.pinned);
    view.chunks = chunkCount(state, state.pages[view.page]);
    view.chunk = turn(since_, view.chunks, state.intervalSecs, nowMs);
    return view;
  }
  if (visibleCount == 0) return view;

  // Flatten the schedule: each visible page contributes as many turns as it
  // has chunks, in page order.
  uint16_t total = 0;
  for (uint8_t i = 0; i < visibleCount; ++i) {
    total = static_cast<uint16_t>(total + chunkCount(state, state.pages[visible[i]]));
  }
  const uint8_t step = turn(since_, total, state.intervalSecs, nowMs);
  uint16_t start = 0;
  for (uint8_t i = 0; i < visibleCount; ++i) {
    const uint8_t page = visible[i];
    const uint8_t chunks = chunkCount(state, state.pages[page]);
    if (step < start + chunks) {
      view.page = page;
      view.chunks = chunks;
      view.chunk = static_cast<uint8_t>(step - start);
      return view;
    }
    start = static_cast<uint16_t>(start + chunks);
  }
  return view;  // every step lands in the loop above
}

}  // namespace deck
