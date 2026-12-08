// One poll of AgentDeck's status feed. It blocks, for up to a couple of
// seconds when nothing answers.
#pragma once

#include "config_store.h"
#include "deckmodel.h"

namespace deck {

enum class Poll {
  // `state` now holds the frame.
  Ok,
  // AgentDeck answered, but not to the stored token.
  Refused,
  // Nothing answered, or what came was not a whole frame; `state` is untouched.
  Failed,
};

Poll pollFeed(const DeviceConfig& config, DeckState* state);

}  // namespace deck
