// The screens shown around the pages: while joining WiFi, while waiting to
// be set up, and for each reason AgentDeck's frames are not on screen. Pure
// C++ like the pages, so the host harness can render them too.
#pragma once

#include "canvas.h"

namespace notices {

// Joining the network the settings name.
void drawJoining(deck::Canvas& canvas, const char* ssid);

// The access point is open; `apSsid` is the one to join.
void drawSetup(deck::Canvas& canvas, const char* apSsid);

// The network was joined and then lost; the device rejoins it on its own.
void drawWifiLost(deck::Canvas& canvas, const char* ssid);

// On the network, waiting for the first frame.
void drawWaiting(deck::Canvas& canvas);

// On the network, broadcasting for AgentDeck before the address is known.
void drawSearching(deck::Canvas& canvas);

// Several computers answered the probe; `settingsUrl` is the page where one of
// them is picked.
void drawChoose(deck::Canvas& canvas, uint8_t count, const char* settingsUrl);

// The settings just changed and are about to be used.
void drawSaved(deck::Canvas& canvas);

// AgentDeck stopped answering. `settingsUrl` is the device's own page, where
// the address and the token can be corrected.
void drawUnreachable(deck::Canvas& canvas, const char* settingsUrl);

// AgentDeck is answering, but not to the stored token.
void drawUnauthorized(deck::Canvas& canvas, const char* settingsUrl);

// The frames arrive, but no page is selected in the settings.
void drawNoPages(deck::Canvas& canvas, const char* settingsUrl);

}  // namespace notices
