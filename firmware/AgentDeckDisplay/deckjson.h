// Parser for one frame of AgentDeck's /device/state payload.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "deckmodel.h"

namespace deck {

// Replace `state` with the frame in the first `length` bytes of `json`. A
// frame that is malformed, truncated or missing its config or summary leaves
// `state` untouched and returns false, so the screen keeps showing the last
// good data. Reads nothing past `length` and allocates nothing.
bool parseFeed(const char* json, size_t length, DeckState* state);

}  // namespace deck
