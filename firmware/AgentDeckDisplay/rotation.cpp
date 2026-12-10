#include "rotation.h"

namespace deck {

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

namespace {

bool listed(const uint8_t* pages, uint8_t count, uint8_t page) {
  for (uint8_t i = 0; i < count; ++i) {
    if (pages[i] == page) return true;
  }
  return false;
}

uint8_t nextListed(const uint8_t* pages, uint8_t count, uint8_t page) {
  for (uint8_t i = 0; i < count; ++i) {
    if (pages[i] == page) return pages[(i + 1) % count];
  }
  return pages[0];
}

}  // namespace

Rotation::View Rotation::view(const DeckState& state, uint32_t nowMs) {
  View view;
  uint8_t visible[kMaxPages];
  const uint8_t visibleCount = visiblePages(state, visible, kMaxPages);
  if (visibleCount == 0) return view;

  // A pinned page takes the whole schedule as its own chunks. If the filter
  // removed an empty pinned page, fall back to the normal rotation.
  const bool pinnedMode =
      state.pinned >= 0 && state.pinned < state.pageCount &&
      (!state.skipEmpty || !pageEmpty(state, state.pages[state.pinned]));

  if (!started_ || state.rev != rev_) {
    // The first call and every new layout start on the first view, without
    // skipping ahead by the time that already went by.
    started_ = true;
    rev_ = state.rev;
    since_ = nowMs;
    page_ = pinnedMode ? static_cast<uint8_t>(state.pinned) : visible[0];
    chunk_ = 0;
  } else if (pinnedMode) {
    if (page_ != state.pinned) {
      // Pinning changed: start at its first chunk and give it a full dwell.
      page_ = static_cast<uint8_t>(state.pinned);
      chunk_ = 0;
      since_ = nowMs;
    }
  } else if (!listed(visible, visibleCount, page_)) {
    // The page was turned off, or the empty-page filter removed it. Move to
    // the first visible page instead of leaving a stale page on screen.
    page_ = visible[0];
    chunk_ = 0;
    since_ = nowMs;
  }

  const uint32_t seconds = state.intervalSecs != 0 ? state.intervalSecs : 5;
  const uint32_t dwell = seconds * 1000;
  uint32_t steps = (nowMs - since_) / dwell;
  if (steps > 0) {
    uint16_t total = 0;
    if (pinnedMode) {
      total = chunkCount(state, state.pages[page_]);
    } else {
      for (uint8_t i = 0; i < visibleCount; ++i) {
        total = static_cast<uint16_t>(total + chunkCount(state, state.pages[visible[i]]));
      }
    }
    since_ += steps * dwell;
    uint32_t turns = total > 0 ? steps % total : 0;
    while (turns-- > 0) {
      const uint8_t chunks = chunkCount(state, state.pages[page_]);
      if (chunk_ + 1 < chunks) {
        ++chunk_;
      } else {
        chunk_ = 0;
        if (!pinnedMode) page_ = nextListed(visible, visibleCount, page_);
      }
    }
  }

  // Data can shrink between polls. If the chunk on screen no longer exists,
  // move on to the next page instead of showing the first chunk of the same
  // page again; a pinned page has nowhere else to go, so it clamps.
  const uint8_t chunks = chunkCount(state, state.pages[page_]);
  if (chunk_ >= chunks) {
    if (pinnedMode) {
      chunk_ = static_cast<uint8_t>(chunks - 1);
    } else {
      page_ = nextListed(visible, visibleCount, page_);
      chunk_ = 0;
      since_ = nowMs;
    }
  }
  view.page = page_;
  view.chunk = chunk_;
  view.chunks = chunkCount(state, state.pages[page_]);
  return view;
}

}  // namespace deck
