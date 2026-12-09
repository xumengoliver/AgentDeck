// The device's own setup page. Before it is configured it opens an access
// point and answers every name with the page, so a phone's sign-in sheet lands
// on it; on the network the same page is served from the device's own address
// to change the WiFi. It asks only for the network: the feed address and token
// are learned from AgentDeck by broadcast. The stored password is never shown.
#pragma once

#include <DNSServer.h>
#include <ESP8266WebServer.h>

#include "config_store.h"
#include "offers.h"

namespace deck {

class SetupPortal {
 public:
  // Open the access point `apSsid`, which needs no password, at 192.168.4.1.
  // The form starts from `current`. Cheap: no scan here, so the screen can
  // show the setup steps before the radio spends seconds looking for networks.
  // Call `scanNow` once that is drawn.
  void beginAccessPoint(const char* apSsid, const DeviceConfig& current);

  // Look for the networks nearby to offer in the form. Blocks for a few
  // seconds while the radio listens on every channel.
  void scanNow();

  // Serve the page where the device is on the network.
  void beginLan(const DeviceConfig& current);

  void end();

  // Answer whatever is waiting.
  void step();

  // Move a complete setup that came in into `config`. False when none did.
  bool takeSetup(DeviceConfig* config);

  // Offers collected from the LAN. The page then lists them, so a screen that
  // heard several copies of AgentDeck can be pointed at the right one.
  void setOffers(const Offer* offers, size_t count);

  // A choice made on the page, copied into `config` over its WiFi settings.
  // False when nothing was picked.
  bool takeChoice(DeviceConfig* config);

 private:
  void startServer();
  void showForm(const char* error);
  void scanNetworks();
  void handleScan();
  void handleSave();
  void handlePick();
  void handleNotFound();

  ESP8266WebServer server_{80};
  DNSServer dns_;
  DeviceConfig current_{};
  DeviceConfig submitted_{};
  // Networks nearby, strongest first.
  String networks_[12];
  uint8_t networkCount_ = 0;
  bool registered_ = false;
  bool running_ = false;
  bool captive_ = false;
  bool hasSetup_ = false;
  Offer offers_[kMaxOffers]{};
  uint8_t offerCount_ = 0;
  int8_t choice_ = -1;
  bool hasChoice_ = false;
};

}  // namespace deck
