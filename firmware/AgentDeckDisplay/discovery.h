// Finding the computer that runs AgentDeck on the same network.
//
// A screen starts knowing only its WiFi; the address, port and token of the
// feed are learned from AgentDeck itself. The screen broadcasts a probe and
// every copy of the app on the LAN answers the one screen that asked. One
// answer pairs straight away; several are handed back so the user can pick,
// which matters on a network with more than one computer running AgentDeck.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "offers.h"

namespace deck {

// Broadcast for AgentDeck and collect every answer within `timeoutMs`,
// de-duplicated by host. Returns how many offers were stored (0..maxOffers).
// `deviceName` tells the app which screen is asking.
size_t discoverAgentDecks(const char* deviceName, Offer* offers, size_t maxOffers,
                          uint32_t timeoutMs);

}  // namespace deck
