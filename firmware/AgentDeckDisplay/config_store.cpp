#include "config_store.h"

#include <string.h>

namespace deck {

namespace {

// Marks bytes this firmware wrote, so anything else stored in the same place
// is not mistaken for settings.
const uint8_t kMagic[4] = {'A', 'G', 'D', 'C'};
constexpr size_t kBodyBytes = sizeof(DeviceConfig);
constexpr size_t kChecksumAt = sizeof(kMagic) + kBodyBytes;
constexpr uint16_t kDefaultPort = 47824;

static_assert(kConfigBytes >= kChecksumAt + sizeof(uint32_t), "record does not fit");

// CRC-32, the polynomial zip files and Ethernet use.
uint32_t checksum(const uint8_t* data, size_t length) {
  uint32_t crc = 0xFFFFFFFFu;
  for (size_t i = 0; i < length; ++i) {
    crc ^= data[i];
    for (int bit = 0; bit < 8; ++bit) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
  }
  return ~crc;
}

// Every string ends where it should even when the bytes came out wrong.
void terminate(DeviceConfig* config) {
  config->ssid[sizeof(config->ssid) - 1] = '\0';
  config->password[sizeof(config->password) - 1] = '\0';
  config->host[sizeof(config->host) - 1] = '\0';
  config->token[sizeof(config->token) - 1] = '\0';
  if (config->port == 0) config->port = kDefaultPort;
}

}  // namespace

void encodeConfig(const DeviceConfig& config, uint8_t* out) {
  memset(out, 0, kConfigBytes);
  memcpy(out, kMagic, sizeof(kMagic));
  memcpy(out + sizeof(kMagic), &config, kBodyBytes);
  const uint32_t crc = checksum(out, kChecksumAt);
  for (size_t i = 0; i < sizeof(crc); ++i) out[kChecksumAt + i] = static_cast<uint8_t>(crc >> (8 * i));
}

bool decodeConfig(const uint8_t* in, size_t size, DeviceConfig* config) {
  *config = DeviceConfig{};
  if (size < kChecksumAt + sizeof(uint32_t)) return false;
  if (memcmp(in, kMagic, sizeof(kMagic)) != 0) return false;
  const uint32_t crc = checksum(in, kChecksumAt);
  for (size_t i = 0; i < sizeof(crc); ++i) {
    if (in[kChecksumAt + i] != static_cast<uint8_t>(crc >> (8 * i))) return false;
  }
  memcpy(config, in + sizeof(kMagic), kBodyBytes);
  terminate(config);
  return true;
}

bool hasNetwork(const DeviceConfig& config) {
  return config.ssid[0] != '\0';
}

bool isConfigured(const DeviceConfig& config) {
  return config.ssid[0] != '\0' && config.host[0] != '\0' && config.token[0] != '\0';
}

// Whether `text` starts with the ASCII `prefix`, either case.
bool startsWith(const char* text, const char* prefix) {
  while (*prefix != '\0') {
    const char left = *text >= 'a' && *text <= 'z' ? static_cast<char>(*text - 'a' + 'A') : *text;
    if (left != *prefix) return false;
    ++text;
    ++prefix;
  }
  return true;
}

bool setAddress(DeviceConfig* config, const char* text) {
  const char* host = text;
  while (*host == ' ' || *host == '\t') ++host;
  // The feed is plain HTTP; an https address would never answer.
  if (startsWith(host, "HTTPS://")) return false;
  if (startsWith(host, "HTTP://")) host += 7;
  const char* end = host;
  while (*end != '\0' && *end != ':' && *end != '/') ++end;
  const char* colon = *end == ':' ? end : nullptr;
  size_t length = (colon != nullptr ? colon : end) - host;
  while (length > 0 && (host[length - 1] == ' ' || host[length - 1] == '\t')) --length;
  if (length == 0 || length >= sizeof(config->host)) return false;

  // A port left out keeps the one in `config`, which is the default to begin with.
  uint16_t port = config->port == 0 ? kDefaultPort : config->port;
  if (colon != nullptr) {
    uint32_t value = 0;
    const char* digit = colon + 1;
    for (; *digit >= '0' && *digit <= '9'; ++digit) {
      // Past 65535 it only has to stay too large to be taken.
      value = value > 65535 ? 100000 : value * 10 + static_cast<uint32_t>(*digit - '0');
    }
    // Anything else on from the port is a typo, not a path.
    if (*digit != '\0' && *digit != '/' && *digit != ' ') return false;
    if (value == 0 || value > 65535) return false;
    port = static_cast<uint16_t>(value);
  }

  memcpy(config->host, host, length);
  config->host[length] = '\0';
  config->port = port;
  return true;
}

}  // namespace deck
