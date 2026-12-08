// The device's own settings: which network to join and where AgentDeck is.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace deck {

struct DeviceConfig {
  char ssid[33];
  char password[65];  // empty for an open network
  char host[64];      // address of the computer running AgentDeck
  uint16_t port;
  char token[33];
};

// Bytes a stored record takes: the marker, the settings and the checksum.
constexpr size_t kConfigBytes = sizeof(DeviceConfig) + 8;

// Write `config` to `out`, which must hold kConfigBytes bytes.
void encodeConfig(const DeviceConfig& config, uint8_t* out);

// Read a record of `size` bytes back into `config`. False, with `config`
// emptied, when the bytes are blank, were written by another layout or no
// longer match their checksum.
bool decodeConfig(const uint8_t* in, size_t size, DeviceConfig* config);

// Whether the device knows a network to join.
bool hasNetwork(const DeviceConfig& config);

// Whether there is enough in `config` to try to reach AgentDeck.
bool isConfigured(const DeviceConfig& config);

// Read the address of the computer running AgentDeck from `text`: a host,
// `host:port`, or either with `http://` in front, which is how the AgentDeck
// settings show it. A text without a port leaves the port as it is. False,
// leaving `config` alone, when there is no host to read or the port will not
// do.
bool setAddress(DeviceConfig* config, const char* text);

}  // namespace deck
