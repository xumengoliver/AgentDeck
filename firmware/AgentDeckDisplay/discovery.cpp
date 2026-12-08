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

// `AGD1 OFFER <address> <port> <token>`, with the token AgentDeck generated.
bool parseOffer(const char* line, DeviceConfig* config) {
  char host[sizeof(config->host)] = {0};
  char token[sizeof(config->token)] = {0};
  unsigned port = 0;
  if (sscanf(line, "AGD1 OFFER %63s %u %32s", host, &port, token) != 3) return false;
  if (!isIPv4(host) || port == 0 || port > 65535 || token[0] == '\0') return false;
  strncpy(config->host, host, sizeof(config->host) - 1);
  config->host[sizeof(config->host) - 1] = '\0';
  config->port = static_cast<uint16_t>(port);
  strncpy(config->token, token, sizeof(config->token) - 1);
  config->token[sizeof(config->token) - 1] = '\0';
  return true;
}

}  // namespace

bool discoverAgentDeck(const char* deviceName, DeviceConfig* config, uint32_t timeoutMs) {
  WiFiUDP udp;
  if (!udp.begin(kLocalPort)) return false;

  const uint32_t started = millis();
  uint32_t probedAt = 0;
  bool found = false;
  while (millis() - started < timeoutMs) {
    if (probedAt == 0 || millis() - probedAt >= kProbeIntervalMs) {
      sendProbe(udp, deviceName);
      probedAt = millis();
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
    if (parseOffer(reply, config)) {
      found = true;
      break;
    }
  }
  udp.stop();
  return found;
}

}  // namespace deck
