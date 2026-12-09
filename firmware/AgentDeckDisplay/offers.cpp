#include "offers.h"

#include <stdio.h>
#include <string.h>

namespace deck {

namespace {

constexpr const char* kOfferPrefix = "AGD1 OFFER";

// A dotted quad, four decimal parts of 0-255.
bool isIPv4(const char* text) {
  int parts = 0;
  for (;;) {
    if (*text < '0' || *text > '9') return false;
    unsigned value = 0;
    while (*text >= '0' && *text <= '9') {
      value = value * 10 + static_cast<unsigned>(*text - '0');
      if (value > 255) return false;
      ++text;
    }
    ++parts;
    if (*text == '.') {
      if (parts == 4) return false;
      ++text;
      continue;
    }
    return *text == '\0' && parts == 4;
  }
}

void copyField(char* target, size_t size, const char* text) {
  if (size == 0) return;
  strncpy(target, text, size - 1);
  target[size - 1] = '\0';
}

}  // namespace

bool parseOffer(const char* line, Offer* offer) {
  if (line == nullptr || offer == nullptr) return false;
  while (*line == ' ' || *line == '\t') ++line;
  if (strncmp(line, kOfferPrefix, strlen(kOfferPrefix)) != 0) return false;
  const char* rest = line + strlen(kOfferPrefix);
  if (*rest != ' ' && *rest != '\t') return false;

  char host[sizeof(offer->host)] = {0};
  char token[sizeof(offer->token)] = {0};
  char label[sizeof(offer->label)] = {0};
  unsigned port = 0;
  const int fields = sscanf(rest, " %63s %u %32s %40s", host, &port, token, label);
  if (fields < 3) return false;
  if (!isIPv4(host) || port == 0 || port > 65535 || token[0] == '\0') return false;

  copyField(offer->host, sizeof(offer->host), host);
  offer->port = static_cast<uint16_t>(port);
  copyField(offer->token, sizeof(offer->token), token);
  copyField(offer->label, sizeof(offer->label), label);
  return true;
}

size_t rememberOffer(Offer* offers, size_t count, size_t maxOffers, const Offer& offer) {
  if (offers == nullptr || count >= maxOffers) return count;
  for (size_t i = 0; i < count; ++i) {
    if (strcmp(offers[i].host, offer.host) == 0) {
      // The same computer answered twice; keep the latest token and name.
      offers[i] = offer;
      return count;
    }
  }
  offers[count] = offer;
  return count + 1;
}

void applyOffer(const Offer& offer, DeviceConfig* config) {
  if (config == nullptr) return;
  copyField(config->host, sizeof(config->host), offer.host);
  config->port = offer.port;
  copyField(config->token, sizeof(config->token), offer.token);
}

}  // namespace deck
