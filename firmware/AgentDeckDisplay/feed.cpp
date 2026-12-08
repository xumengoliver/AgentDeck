#include "feed.h"

#include <Arduino.h>
#include <ESP8266HTTPClient.h>
#include <ESP8266WiFi.h>

#include "deckjson.h"

namespace deck {

namespace {

// Nothing on a LAN should take longer than this to answer, and the screen is
// not redrawn while a poll waits.
constexpr uint16_t kTimeoutMs = 1500;

const char* kPath = "/device/state";

}  // namespace

Poll pollFeed(const DeviceConfig& config, DeckState* state) {
  WiFiClient client;
  HTTPClient http;
  http.setTimeout(kTimeoutMs);
  http.setReuse(false);
  if (!http.begin(client, config.host, config.port, kPath)) return Poll::Failed;
  http.addHeader("Authorization", String("Bearer ") + config.token);

  Poll poll = Poll::Failed;
  const int code = http.GET();
  if (code == 200) {
    // A frame that does not parse counts as no answer, so the screen keeps
    // what it had rather than half of what came.
    const String& body = http.getString();
    poll = parseFeed(body.c_str(), body.length(), state) ? Poll::Ok : Poll::Failed;
  } else if (code == 401) {
    // The token was replaced in AgentDeck's settings since it was stored here.
    poll = Poll::Refused;
  }
  http.end();
  return poll;
}

}  // namespace deck
