// AgentDeck status screen for an ESP8266 board with an ST7789 panel.
//
// The sketch asks the AgentDeck desktop app what to show every few seconds
// and draws it: the pages chosen in the app's settings, turning on their own,
// or a notice about what is keeping them off the screen. It needs nothing
// beyond the ESP8266 core, and has no libraries to install.
//
// On first boot the device opens an access point named AgentDeck-XXXX, which
// is on the screen; its page takes the WiFi and the AgentDeck address and
// token. README.md next to this folder has the steps, and board.h is where
// the pins and the panel settings live.

#include "device.h"

void setup() { device::setup(); }

void loop() { device::loop(); }
