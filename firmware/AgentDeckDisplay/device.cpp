// The device's day: join the network, ask AgentDeck for a frame every few
// seconds, and keep whatever should be on the screen on it.
#include "device.h"

#include <Arduino.h>
#include <EEPROM.h>
#include <ESP8266WiFi.h>

#include <stdio.h>
#include <string.h>

#include "board.h"
#include "discovery.h"
#include "feed.h"
#include "notices.h"
#include "pages.h"
#include "render.h"
#include "rotation.h"
#include "setup_portal.h"
#include "st7789.h"

namespace {

using deck::Canvas;
using deck::DeckState;
using deck::DeviceConfig;
using deck::Page;
using deck::SetupPortal;
using deck::St7789Panel;

// Where in the emulated EEPROM the settings record is kept.
constexpr int kConfigAddress = 0;

// How often AgentDeck is asked for a frame.
constexpr uint32_t kPollIntervalMs = 5000;

// Joining takes a few seconds. This long without a connection means the
// stored network or its password is wrong.
constexpr uint32_t kJoinTimeoutMs = 30000;

// How long a frame stays on screen, saying it is out of date, once polls stop
// getting through.
constexpr uint32_t kStaleLimitMs = 60000;

// How long the first frame may take before the screen says AgentDeck cannot
// be reached.
constexpr uint32_t kWaitingLimitMs = 10000;

// A network that stays lost this long may have been replaced. The access
// point opens then, so the settings can be changed without a power cycle.
constexpr uint32_t kLostLimitMs = 10 * 60 * 1000;

// With settings in store, the access point stays open this long at most; then
// joining is tried again, in case the network was only down.
constexpr uint32_t kSetupLimitMs = 10 * 60 * 1000;

// How often a screen with no feed address broadcasts for AgentDeck, and how
// long each broadcast waits for the answer.
constexpr uint32_t kDiscoveryRetryMs = 5000;
constexpr uint32_t kDiscoveryTimeoutMs = 4000;
// A feed that has not answered this long may have moved to another address;
// ask the LAN again, at most this often.
constexpr uint32_t kRediscoveryAfterMs = 60000;
constexpr uint32_t kRediscoveryRetryMs = 30000;
// How often the animated pages are repainted. One frame is 115 KB of SPI, so
// this trades smoothness against the radio and the CPU.
constexpr uint32_t kAnimationMs = 250;
// Searching this long without an answer opens the setup page again, so the
// WiFi can be put right without a power cycle.
constexpr uint32_t kSearchLimitMs = 5 * 60 * 1000;
// A screen that heard several AgentDeck copies leaves the choice page open
// this long; after that it searches again.
constexpr uint32_t kChoosingLimitMs = 5 * 60 * 1000;

// Scanlines per band. Thirty bands make the panel, and one takes 3.75 KB,
// which is RAM the radio is happier with than this is.
constexpr int kBandRows = 8;

// Joining the stored network; serving the setup page on an access point; on
// the network with several AgentDeck copies to choose from; or on the network
// and polling.
enum class Mode { Joining, Setup, Choosing, Live };

// What the screen shows while it is on the network.
enum class View { WifiLost, Unauthorized, Waiting, Unreachable, NoPages, Pages };

St7789Panel panel;
// Four-byte aligned because the panel's SPI writes read whole words.
alignas(4) deck::Color band[board::kPanelWidth * kBandRows];
const deck::BandRenderer renderer(panel, board::kPanelWidth, kBandRows, band);
SetupPortal portal;

DeviceConfig config;
char apSsid[20] = {0};
DeckState state;
deck::Rotation rotation;

Mode mode = Mode::Joining;
// When the mode began.
uint32_t modeSinceMs = 0;
uint32_t lastPollMs = 0;
// Set by a poll that got nothing, cleared by one that got a frame.
bool failing = false;
// Set by a poll AgentDeck refused: the stored token is no longer its token.
bool refused = false;
// When the network was last seen gone; zero while it is up.
uint32_t lostSinceMs = 0;
// When discovery last broadcast, and whether the searching notice is already
// on screen.
uint32_t lastDiscoveryMs = 0;
bool searchingShown = false;
// How many computers answered the last discovery round entered.
uint8_t choosingCount = 0;

// What is on screen, to tell whether it needs drawing again.
bool shown = false;
View shownView = View::Waiting;
uint8_t shownPage = 0;
uint32_t shownFrame = 0;
uint32_t shownTick = 0;
uint32_t shownAnimTick = 0;
uint32_t shownAddress = 0;

// Draw a whole screen, a band at a time.
template <typename Draw>
void show(Draw draw) {
  renderer.render(board::kPanelHeight, [&](Canvas& canvas) { draw(canvas); });
}

// Draw a notice that names the device's own page, where the address and the
// token can be corrected.
void showWithSettingsUrl(void (*draw)(Canvas&, const char*)) {
  char url[48];
  snprintf(url, sizeof(url), "http://%s", WiFi.localIP().toString().c_str());
  show([&](Canvas& canvas) { draw(canvas, url); });
}

void enterJoining() {
  mode = Mode::Joining;
  modeSinceMs = millis();
  // Ask for an address on the first pass through the loop.
  lastDiscoveryMs = millis() - kDiscoveryRetryMs;
  searchingShown = false;
  portal.end();
  WiFi.mode(WIFI_STA);
  // Rejoining after a drop is left to the SDK; only a network that never
  // joins at all is given up on here.
  WiFi.setAutoReconnect(true);
  WiFi.begin(config.ssid, config.password);
  show([](Canvas& canvas) { notices::drawJoining(canvas, config.ssid); });
}

void enterSetup() {
  mode = Mode::Setup;
  modeSinceMs = millis();
  portal.beginAccessPoint(apSsid, config);
  show([](Canvas& canvas) { notices::drawSetup(canvas, apSsid); });
  // The list of networks can wait until the screen has told the user what to
  // do; scanning here delays the form, not the instructions.
  portal.scanNow();
}

// Several copies of AgentDeck answered: keep them on the device's own page so
// the user picks one instead of the screen binding to whichever replied first.
void enterChoosing(const deck::Offer* offers, size_t count) {
  mode = Mode::Choosing;
  modeSinceMs = millis();
  choosingCount = static_cast<uint8_t>(count > deck::kMaxOffers ? deck::kMaxOffers : count);
  portal.beginLan(config);
  portal.setOffers(offers, choosingCount);
  char url[48];
  snprintf(url, sizeof(url), "http://%s", WiFi.localIP().toString().c_str());
  show([&](Canvas& canvas) { notices::drawChoose(canvas, choosingCount, url); });
}

void enterLive() {
  mode = Mode::Live;
  modeSinceMs = millis();
  searchingShown = false;
  lastDiscoveryMs = millis();
  state = DeckState{};
  rotation = deck::Rotation{};
  failing = false;
  refused = false;
  lostSinceMs = 0;
  shown = false;
  // Ask for the first frame right away.
  lastPollMs = modeSinceMs - kPollIntervalMs;
  portal.beginLan(config);
}

void saveConfig(const DeviceConfig& next) {
  config = next;
  uint8_t bytes[deck::kConfigBytes];
  deck::encodeConfig(config, bytes);
  for (size_t i = 0; i < sizeof(bytes); ++i) EEPROM.write(kConfigAddress + i, bytes[i]);
  EEPROM.commit();
}

// Restart into the settings that were just saved.
void restartSaved() {
  show([](Canvas& canvas) { notices::drawSaved(canvas); });
  // The page that says so has to reach the browser before the radio goes away.
  for (int i = 0; i < 40; ++i) {
    portal.step();
    delay(50);
  }
  ESP.restart();
}

// Put what should be on screen on screen; a frame is only drawn when
// something on it would be different.
void refreshLive(bool online) {
  const uint32_t now = millis();
  // How long ago the feed last answered. Zero while every poll gets through,
  // however long ago the frame on screen arrived.
  const uint32_t staleMs = failing ? now - state.fetchedAtMs : 0;

  View view;
  if (!online) {
    view = View::WifiLost;
  } else if (refused) {
    view = View::Unauthorized;
  } else if (!state.valid) {
    view = now - modeSinceMs < kWaitingLimitMs ? View::Waiting : View::Unreachable;
  } else if (staleMs >= kStaleLimitMs) {
    view = View::Unreachable;
  } else {
    view = state.pageCount == 0 ? View::NoPages : View::Pages;
  }

  uint8_t page = 0;
  uint32_t frame = 0;
  uint32_t tick = 0;
  uint32_t utc = 0;
  if (view == View::Pages) {
    page = rotation.page(state, now);
    // The feed's clock was right when it arrived, and has run on since.
    utc = state.serverTime + (now - state.fetchedAtMs) / 1000;
    // Seconds show on the clock page and in the out-of-date footer; elsewhere
    // it is the minute that moves.
    const bool seconds = staleMs > 0 || state.pages[page] == Page::Clock;
    tick = seconds ? utc : utc / 60;
    frame = state.fetchedAtMs;
  }

  // The address goes into the notices that name the settings page, so a new
  // one after rejoining redraws them.
  const uint32_t address = static_cast<uint32_t>(WiFi.localIP());
  // Pages carry animated HUD elements; repaint them on a fixed cadence even
  // while the feed's data has not changed.
  const bool animating = view == View::Pages;
  const uint32_t animTick = animating ? now / kAnimationMs : 0;
  if (shown && view == shownView && page == shownPage && frame == shownFrame && tick == shownTick &&
      address == shownAddress && (!animating || animTick == shownAnimTick)) {
    return;
  }

  switch (view) {
    case View::WifiLost:
      show([](Canvas& canvas) { notices::drawWifiLost(canvas, config.ssid); });
      break;
    case View::Unauthorized:
      showWithSettingsUrl(notices::drawUnauthorized);
      break;
    case View::Waiting:
      show([](Canvas& canvas) { notices::drawWaiting(canvas); });
      break;
    case View::Unreachable:
      showWithSettingsUrl(notices::drawUnreachable);
      break;
    case View::NoPages:
      showWithSettingsUrl(notices::drawNoPages);
      break;
    case View::Pages:
      show([&](Canvas& canvas) {
        pages::drawFrame(canvas, state, state.pages[page], utc, staleMs / 1000,
                         animating ? now : 0);
      });
      break;
  }

  shown = true;
  shownView = view;
  shownPage = page;
  shownFrame = frame;
  shownTick = tick;
  shownAnimTick = animTick;
  shownAddress = address;
}

void stepChoosing() {
  portal.step();

  DeviceConfig chosen;
  if (portal.takeChoice(&chosen)) {
    saveConfig(chosen);
    portal.end();
    enterLive();
    return;
  }
  if (millis() - modeSinceMs >= kChoosingLimitMs) {
    portal.end();
    enterJoining();
    return;
  }
  delay(10);
}

void stepJoining() {
  if (WiFi.status() == WL_CONNECTED) {
    if (deck::isConfigured(config)) {
      enterLive();
      return;
    }
    // The network is joined but no feed address is stored yet: ask for one.
    if (millis() - lastDiscoveryMs >= kDiscoveryRetryMs) {
      lastDiscoveryMs = millis();
      deck::Offer offers[deck::kMaxOffers];
      const size_t count =
          deck::discoverAgentDecks(apSsid, offers, deck::kMaxOffers, kDiscoveryTimeoutMs);
      if (count == 1) {
        DeviceConfig found = config;
        deck::applyOffer(offers[0], &found);
        saveConfig(found);
        enterLive();
        return;
      }
      if (count > 1) {
        enterChoosing(offers, count);
        return;
      }
    }
    if (!searchingShown) {
      show([](Canvas& canvas) { notices::drawSearching(canvas); });
      searchingShown = true;
    }
    if (millis() - modeSinceMs >= kSearchLimitMs) {
      // Nothing answered for a long time; let the WiFi be put right again.
      enterSetup();
      return;
    }
    delay(10);
    return;
  }
  if (millis() - modeSinceMs < kJoinTimeoutMs) {
    delay(20);
    return;
  }
  // The stored network did not join in time; let the settings be put right.
  WiFi.disconnect();
  enterSetup();
}

void stepSetup() {
  portal.step();

  DeviceConfig next;
  if (portal.takeSetup(&next)) {
    saveConfig(next);
    restartSaved();
    return;
  }

  // With settings in store, the access point is not left open for good: the
  // network may only have been down. Trying it again is what starting over
  // does.
  if (deck::hasNetwork(config) && millis() - modeSinceMs >= kSetupLimitMs) {
    ESP.restart();
  }
  delay(10);
}

void stepLive() {
  portal.step();

  const bool online = WiFi.status() == WL_CONNECTED;
  if (!online && lostSinceMs == 0) lostSinceMs = millis();
  // Back on the network: ask at once rather than when the next interval
  // comes round.
  if (online && lostSinceMs != 0) {
    lostSinceMs = 0;
    lastPollMs = millis() - kPollIntervalMs;
  }
  // The SDK rejoins on its own; a network that stays gone may have been
  // replaced, and the settings should be reachable without a power cycle.
  if (lostSinceMs != 0 && millis() - lostSinceMs >= kLostLimitMs) {
    enterSetup();
    return;
  }

  // A token reset, or a feed that moved to another address, is repaired by
  // asking the LAN again rather than by setting the screen up from scratch.
  const bool moved = failing && state.fetchedAtMs != 0 &&
                     millis() - state.fetchedAtMs >= kRediscoveryAfterMs;
  if (online && (refused || moved)) {
    const uint32_t retry = refused ? kDiscoveryRetryMs : kRediscoveryRetryMs;
    if (millis() - lastDiscoveryMs >= retry) {
      lastDiscoveryMs = millis();
      portal.end();
      deck::Offer offers[deck::kMaxOffers];
      const size_t count =
          deck::discoverAgentDecks(apSsid, offers, deck::kMaxOffers, kDiscoveryTimeoutMs);
      if (count == 1) {
        DeviceConfig found = config;
        deck::applyOffer(offers[0], &found);
        saveConfig(found);
        enterLive();
        return;
      }
      if (count > 1) {
        enterChoosing(offers, count);
        return;
      }
      portal.beginLan(config);
    }
  }

  if (online && millis() - lastPollMs >= kPollIntervalMs) {
    lastPollMs = millis();
    const deck::Poll poll = deck::pollFeed(config, &state);
    if (poll == deck::Poll::Ok) {
      state.fetchedAtMs = millis();
      failing = false;
      refused = false;
    } else if (poll == deck::Poll::Refused) {
      refused = true;
    } else {
      failing = true;
    }
  }

  refreshLive(online);
  delay(5);
}

}  // namespace

namespace device {

void setup() {
  Serial.begin(115200);
  Serial.println();
  Serial.println("AgentDeck display");

  // Blank or damaged storage reads as no settings, which opens the access
  // point.
  EEPROM.begin(deck::kConfigBytes);
  uint8_t bytes[deck::kConfigBytes];
  for (size_t i = 0; i < sizeof(bytes); ++i) bytes[i] = EEPROM.read(kConfigAddress + i);
  deck::decodeConfig(bytes, sizeof(bytes), &config);

  panel.begin();

  // The SDK would otherwise write the network settings to flash every time
  // they change.
  WiFi.persistent(false);
  WiFi.hostname("agentdeck-display");
  // The name is on the screen, and in the list of networks on a phone.
  snprintf(apSsid, sizeof(apSsid), "AgentDeck-%04X",
           static_cast<unsigned>(ESP.getChipId() & 0xFFFFu));

  if (deck::hasNetwork(config)) {
    enterJoining();
  } else {
    enterSetup();
  }
}

void loop() {
  switch (mode) {
    case Mode::Joining:
      stepJoining();
      break;
    case Mode::Setup:
      stepSetup();
      break;
    case Mode::Choosing:
      stepChoosing();
      break;
    case Mode::Live:
      stepLive();
      break;
  }
}

}  // namespace device
