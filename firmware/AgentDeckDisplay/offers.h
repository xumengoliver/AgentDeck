// Offers from AgentDeck copies that answered a screen's discovery probe.
//
// On a desk with one computer the first answer is the only one. On a LAN with
// several copies of AgentDeck every one of them answers, so the screen keeps
// what it heard and lets the user pick instead of binding to whoever replied
// first. Pure C++, so the host harness can exercise the parsing too.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "config_store.h"

namespace deck {

// How many computers a single discovery round remembers.
constexpr size_t kMaxOffers = 4;

struct Offer {
  // Address of the computer running AgentDeck.
  char host[64];
  uint16_t port;
  // Token that copy of AgentDeck handed this screen.
  char token[33];
  // The computer's name, when the reply carried one.
  char label[41];
};

// Read `AGD1 OFFER <host> <port> <token> [<label>]` into `offer`. False for
// anything else: another protocol, a host that is not a dotted quad, a port
// outside 1-65535, or a reply without a token.
bool parseOffer(const char* line, Offer* offer);

// Add `offer` unless one from the same host is already listed. Returns the
// resulting count, never more than `maxOffers`.
size_t rememberOffer(Offer* offers, size_t count, size_t maxOffers, const Offer& offer);

// Copy `offer`'s address, port and token into `config`, leaving the WiFi
// settings alone.
void applyOffer(const Offer& offer, DeviceConfig* config);

}  // namespace deck
