#include "discovery.h"

#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <WiFiUdp.h>

#include <stdio.h>
#include <string.h>

namespace deck {

namespace {

// Where AgentDeck answers discovery probes. Fixed, so a feed port changed in
// the settings does not leave an unpaired screen with nowhere to ask. The
// screen asks from a port of its own; the answer comes back to it.
constexpr uint16_t kDiscoveryPort = 47824;
constexpr uint16_t kLocalPort = 47825;
constexpr size_t kProbeMax = 64;
constexpr size_t kReplyMax = 128;
constexpr uint32_t kProbeIntervalMs = 900;
// Once something answered, wait this long for the other copies of AgentDeck on
// the network before deciding whether the user has a choice to make.
constexpr uint32_t kSettleMs = 800;

void sendProbe(WiFiUDP& udp, const char* deviceName) {
  char probe[kProbeMax];
  snprintf(probe, sizeof(probe), "AGD1 DISCOVER %s\n", deviceName);
  const size_t length = strlen(probe);

  const IPAddress local = WiFi.localIP();
  const IPAddress mask = WiFi.subnetMask();
  const IPAddress subnet(local[0] | static_cast<uint8_t>(~mask[0]),
                         local[1] | static_cast<uint8_t>(~mask[1]),
                         local[2] | static_cast<uint8_t>(~mask[2]),
                         local[3] | static_cast<uint8_t>(~mask[3]));
  const IPAddress targets[] = {IPAddress(255, 255, 255, 255), subnet};
  for (const IPAddress& target : targets) {
    udp.beginPacket(target, kDiscoveryPort);
    udp.write(reinterpret_cast<const uint8_t*>(probe), length);
    udp.endPacket();
  }
}

}  // namespace

size_t discoverAgentDecks(const char* deviceName, Offer* offers, size_t maxOffers,
                          uint32_t timeoutMs) {
  if (offers == nullptr || maxOffers == 0) return 0;
  WiFiUDP udp;
  if (!udp.begin(kLocalPort)) return 0;

  size_t count = 0;
  const uint32_t started = millis();
  uint32_t probedAt = 0;
  uint32_t firstAnswerAt = 0;
  while (millis() - started < timeoutMs) {
    const uint32_t now = millis();
    // After the first answer, give the rest of the LAN a moment to reply, so a
    // second AgentDeck is not missed and silently ignored.
    if (firstAnswerAt != 0 && now - firstAnswerAt >= kSettleMs) break;
    if (probedAt == 0 || now - probedAt >= kProbeIntervalMs) {
      sendProbe(udp, deviceName);
      probedAt = now;
    }
    const int size = udp.parsePacket();
    if (size <= 0) {
      delay(10);
      continue;
    }
    char reply[kReplyMax];
    const int length = udp.read(reply, sizeof(reply) - 1);
    if (length <= 0) continue;
    reply[length] = '\0';
    Offer offer{};
    if (!parseOffer(reply, &offer)) continue;
    const size_t before = count;
    count = rememberOffer(offers, count, maxOffers, offer);
    if (count != before && firstAnswerAt == 0) firstAnswerAt = now;
    if (count >= maxOffers) break;
  }
  udp.stop();
  return count;
}

}  // namespace deck
