// Finding the computer that runs AgentDeck on the same network.
//
// A screen starts knowing only its WiFi; the address, port and token of the
// feed are learned from AgentDeck itself. The screen broadcasts a probe, the
// app answers the one screen that asked, and the answer is what gets stored.
#pragma once

#include <stdint.h>

#include "config_store.h"

namespace deck {

// Broadcast for AgentDeck and take the first offer, filling in `config`'s
// host, port and token. `deviceName` tells the app which screen is asking.
// Blocks for up to `timeoutMs`; false when nothing answered.
bool discoverAgentDeck(const char* deviceName, DeviceConfig* config, uint32_t timeoutMs);

}  // namespace deck
