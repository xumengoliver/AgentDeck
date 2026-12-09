#include "setup_portal.h"

#include <Arduino.h>
#include <ESP8266WiFi.h>

#include <string.h>

namespace deck {

namespace {

// The page is in the screen's colours, laid out for a phone.
const char kStyle[] =
    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>AgentDeck 监视屏</title><style>"
    "body{font-family:system-ui,sans-serif;max-width:26rem;margin:1.5rem auto;padding:0 1rem;"
    "background:#05070a;color:#e6edf3}"
    "h1{font-size:1.2rem;margin:0 0 .5rem}"
    "label{display:block;margin:1.1rem 0 .4rem;font-size:.9rem;color:#9aa7b8}"
    "input{width:100%;box-sizing:border-box;padding:.6rem .7rem;font-size:1rem;"
    "background:#0f1620;color:#e6edf3;border:1px solid #263244;border-radius:6px}"
    "button{width:100%;margin:1.5rem 0 0;padding:.8rem;font-size:1rem;border:0;border-radius:6px;"
    "background:#c8f56a;color:#05070a}"
    "p{font-size:.85rem;line-height:1.5;color:#9aa7b8}"
    "a{font-size:.85rem}"
    ".error{color:#fb7185}"
    "</style></head><body><h1>AgentDeck 监视屏</h1>";

// What the browser is left with after a save; the device restarts and the
// access point goes away, so there is nothing to link on to.
const char kSaved[] =
    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>AgentDeck 监视屏</title></head>"
    "<body style=\"font-family:system-ui,sans-serif;margin:3rem 1rem;background:#05070a;"
    "color:#e6edf3\"><h1 style=\"font-size:1.2rem\">设置已保存</h1>"
    "<p style=\"font-size:.9rem;line-height:1.5;color:#9aa7b8\">"
    "监视屏正在重新连接。连上网络后，它会自动开始显示。</p></body></html>";

// `text` as HTML attribute text, whatever the network is called.
String escaped(const String& text) {
  String out;
  out.reserve(text.length());
  for (unsigned int i = 0; i < text.length(); ++i) {
    switch (text[i]) {
      case '&':
        out += "&amp;";
        break;
      case '<':
        out += "&lt;";
        break;
      case '>':
        out += "&gt;";
        break;
      case '"':
        out += "&quot;";
        break;
      case '\'':
        out += "&#39;";
        break;
      default:
        out += text[i];
    }
  }
  return out;
}

// A form field into a fixed field, cut at its end and always terminated.
void copyText(char* out, size_t size, const String& text) {
  const size_t length = text.length() < size - 1 ? text.length() : size - 1;
  memcpy(out, text.c_str(), length);
  out[length] = '\0';
}

}  // namespace

void SetupPortal::startServer() {
  if (!registered_) {
    // Once: the routes are the same on the access point and on the LAN.
    server_.on("/", [this]() { showForm(nullptr); });
    server_.on("/rescan", [this]() { handleScan(); });
    server_.on("/save", HTTP_POST, [this]() { handleSave(); });
    server_.on("/pick", HTTP_POST, [this]() { handlePick(); });
    server_.onNotFound([this]() { handleNotFound(); });
    registered_ = true;
  }
  server_.begin();
  running_ = true;
}

void SetupPortal::beginAccessPoint(const char* apSsid, const DeviceConfig& current) {
  end();
  current_ = current;
  WiFi.mode(WIFI_AP);
  // The address phones expect a setup page on.
  WiFi.softAPConfig(IPAddress(192, 168, 4, 1), IPAddress(192, 168, 4, 1),
                    IPAddress(255, 255, 255, 0));
  WiFi.softAP(apSsid);
  // Every name resolving to this address is what turns a phone's check for
  // the internet into the page.
  dns_.start(53, "*", WiFi.softAPIP());
  captive_ = true;
  startServer();
}

void SetupPortal::scanNow() { scanNetworks(); }

void SetupPortal::beginLan(const DeviceConfig& current) {
  end();
  current_ = current;
  captive_ = false;
  startServer();
}

void SetupPortal::end() {
  if (!running_) return;
  dns_.stop();
  server_.stop();
  running_ = false;
}

void SetupPortal::step() {
  if (!running_) return;
  if (captive_) dns_.processNextRequest();
  server_.handleClient();
}

void SetupPortal::setOffers(const Offer* offers, size_t count) {
  if (offers == nullptr) count = 0;
  if (count > kMaxOffers) count = kMaxOffers;
  offerCount_ = static_cast<uint8_t>(count);
  for (size_t i = 0; i < count; ++i) offers_[i] = offers[i];
  choice_ = -1;
  hasChoice_ = false;
}

bool SetupPortal::takeChoice(DeviceConfig* config) {
  if (!hasChoice_ || choice_ < 0 || choice_ >= static_cast<int8_t>(offerCount_)) return false;
  DeviceConfig next = current_;
  applyOffer(offers_[choice_], &next);
  *config = next;
  hasChoice_ = false;
  choice_ = -1;
  return true;
}

void SetupPortal::handlePick() {
  const String& index = server_.arg("index");
  if (index.length() == 0) {
    showForm("请选择一台电脑。");
    return;
  }
  const long picked = index.toInt();
  if (picked < 0 || picked >= static_cast<long>(offerCount_)) {
    showForm("选中的电脑已经不在列表里，请重新扫描。");
    return;
  }
  choice_ = static_cast<int8_t>(picked);
  hasChoice_ = true;
  server_.send(200, "text/html; charset=utf-8", kSaved);
}

bool SetupPortal::takeSetup(DeviceConfig* config) {
  if (!hasSetup_) return false;
  *config = submitted_;
  hasSetup_ = false;
  return true;
}

void SetupPortal::scanNetworks() {
  networkCount_ = 0;
  int32_t signals[12] = {0};
  // Blocks for a few seconds while the radio listens on every channel.
  const int found = WiFi.scanNetworks();
  for (int i = 0; i < found; ++i) {
    const String ssid = WiFi.SSID(i);
    // A hidden network cannot be picked from a list anyway.
    if (ssid.length() == 0) continue;
    bool listed = false;
    for (uint8_t j = 0; j < networkCount_; ++j) listed = listed || networks_[j] == ssid;
    if (listed) continue;

    // In at its signal strength, pushing what is weaker down.
    const int32_t signal = WiFi.RSSI(i);
    uint8_t at = 0;
    while (at < networkCount_ && signals[at] >= signal) ++at;
    if (at == 12) continue;
    if (networkCount_ < 12) ++networkCount_;
    for (uint8_t j = 11; j > at; --j) {
      networks_[j] = networks_[j - 1];
      signals[j] = signals[j - 1];
    }
    networks_[at] = ssid;
    signals[at] = signal;
  }
  WiFi.scanDelete();
}

void SetupPortal::showForm(const char* error) {
  String page;
  page.reserve(1500 + 48 * networkCount_);
  page += kStyle;
  if (error != nullptr) {
    page += "<p class=\"error\">";
    page += error;
    page += "</p>";
  }
  page += "<form method=\"post\" action=\"/save\">";
  page += "<label for=\"ssid\">WiFi 名称</label><input id=\"ssid\" name=\"ssid\" "
          "list=\"networks\" required maxlength=\"32\" value=\"";
  page += escaped(String(current_.ssid));
  page += "\"><datalist id=\"networks\">";
  for (uint8_t i = 0; i < networkCount_; ++i) {
    page += "<option value=\"";
    page += escaped(networks_[i]);
    page += "\">";
  }
  page += "</datalist><a href=\"/rescan\">重新扫描附近的 WiFi</a>";

  page += "<label for=\"password\">WiFi 密码</label><input id=\"password\" name=\"password\" "
          "type=\"password\" autocomplete=\"off\" maxlength=\"64\"";
  if (current_.password[0] != '\0') page += " placeholder=\"已保存，留空则不修改\"";
  page += ">";

  page += "<p>保存后，屏幕会自动在局域网里找到电脑上的 AgentDeck，"
          "不需要填写地址或令牌。</p>";
  page += "<button type=\"submit\">保存并连接</button></form>";

  // More than one AgentDeck answered: let the user say which computer this
  // screen belongs to instead of binding to whoever replied first.
  if (offerCount_ > 0) {
    page += "<h2 style=\"font-size:1rem;margin:2rem 0 .4rem\">发现 ";
    page += String(static_cast<unsigned>(offerCount_));
    page += " 台电脑</h2><p>选择要连接的 AgentDeck：</p>";
    page += "<form method=\"post\" action=\"/pick\">";
    for (uint8_t i = 0; i < offerCount_; ++i) {
      const Offer& offer = offers_[i];
      String name = offer.label[0] != '\0' ? String(offer.label) : String("AgentDeck");
      page += "<label style=\"display:flex;gap:.5rem;align-items:center;margin:.5rem 0;"
              "font-size:.95rem;color:#e6edf3\"><input type=\"radio\" name=\"index\" "
              "value=\"";
      page += String(static_cast<unsigned>(i));
      page += "\" style=\"width:auto;margin:0\" required>";
      page += escaped(name);
      page += " · ";
      page += escaped(String(offer.host));
      page += "</label>";
    }
    page += "<button type=\"submit\">连接到这台</button></form>";
  }
  page += "</body></html>";
  server_.send(200, "text/html; charset=utf-8", page);
}

void SetupPortal::handleScan() {
  scanNetworks();
  // Back to the form, which now offers what was found.
  server_.sendHeader("Location", "/");
  server_.send(303, "text/plain", "");
}

void SetupPortal::handleSave() {
  // The form starts from what is stored, so a field left alone keeps its value.
  DeviceConfig next = current_;
  const String& ssid = server_.arg("ssid");
  const String& password = server_.arg("password");
  const bool sameNetwork = ssid == current_.ssid;

  const char* error = nullptr;
  if (ssid.length() == 0 || ssid.length() >= sizeof(next.ssid)) {
    error = "WiFi 名称不能为空，也不能超过 32 个字节。";
  } else if (password.length() >= sizeof(next.password)) {
    error = "WiFi 密码不能超过 64 个字节。";
  } else {
    copyText(next.ssid, sizeof(next.ssid), ssid);
    // The stored password goes with the stored network: it is kept for that
    // one, and another network starts with what was typed.
    if (!sameNetwork) {
      next.password[0] = '\0';
      // A different network may not reach the same computer; discover again.
      next.host[0] = '\0';
      next.token[0] = '\0';
    }
    if (password.length() > 0) copyText(next.password, sizeof(next.password), password);
  }

  if (error != nullptr) {
    showForm(error);
    return;
  }
  submitted_ = next;
  hasSetup_ = true;
  server_.send(200, "text/html; charset=utf-8", kSaved);
}

void SetupPortal::handleNotFound() {
  if (!captive_) {
    server_.send(404, "text/plain", "Not found");
    return;
  }
  // A phone checking for its internet asks for some other site by name.
  // Telling it where this page is makes it open the page by itself.
  const String portal = WiFi.softAPIP().toString();
  if (server_.hostHeader() != portal) {
    server_.sendHeader("Location", "http://" + portal + "/", true);
    server_.send(302, "text/plain", "");
    return;
  }
  server_.send(404, "text/plain", "Not found");
}

}  // namespace deck
