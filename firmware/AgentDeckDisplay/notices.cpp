#include "notices.h"

#include <stdio.h>

#include "pages.h"

namespace notices {

namespace {

using pages::palette::kAccent;
using pages::palette::kApproval;
using pages::palette::kSoft;

}  // namespace

void drawJoining(deck::Canvas& canvas, const char* ssid) {
  const char* const lines[] = {ssid, nullptr};
  pages::drawNotice(canvas, "连接 WiFi", lines, kSoft);
}

void drawSetup(deck::Canvas& canvas, const char* apSsid) {
  char line[64];
  snprintf(line, sizeof(line), "1 手机连热点 %s", apSsid);
  const char* const lines[] = {line, "2 打开 192.168.4.1", "3 选 WiFi 并输入密码",
                               "4 保存后自动连接", nullptr};
  pages::drawNotice(canvas, "配置监视屏", lines, kAccent);
}

void drawWifiLost(deck::Canvas& canvas, const char* ssid) {
  const char* const lines[] = {ssid, "正在自动重连", nullptr};
  pages::drawNotice(canvas, "WiFi 已断开", lines, kApproval);
}

void drawWaiting(deck::Canvas& canvas) {
  const char* const lines[] = {nullptr};
  pages::drawNotice(canvas, "正在连接 AgentDeck", lines, kSoft);
}

void drawSearching(deck::Canvas& canvas) {
  const char* const lines[] = {"请确认电脑上的 AgentDeck 已启动", "并与本屏幕在同一局域网", nullptr};
  pages::drawNotice(canvas, "正在查找 AgentDeck", lines, kSoft);
}

void drawChoose(deck::Canvas& canvas, uint8_t count, const char* settingsUrl) {
  char found[64];
  snprintf(found, sizeof(found), "发现 %u 台电脑装有 AgentDeck", static_cast<unsigned>(count));
  const char* const lines[] = {found, "用手机打开下面的地址", settingsUrl, "选一台连接", nullptr};
  pages::drawNotice(canvas, "请选择连接的电脑", lines, kAccent);
}

void drawSaved(deck::Canvas& canvas) {
  const char* const lines[] = {"正在重新连接", nullptr};
  pages::drawNotice(canvas, "设置已保存", lines, kAccent);
}

void drawUnreachable(deck::Canvas& canvas, const char* settingsUrl) {
  char line[80];
  snprintf(line, sizeof(line), "修改设置：%s", settingsUrl);
  const char* const lines[] = {"请确认电脑上的 AgentDeck 已启动", "并检查地址、端口与防火墙", line, nullptr};
  pages::drawNotice(canvas, "无法连接 AgentDeck", lines, kAccent);
}

void drawUnauthorized(deck::Canvas& canvas, const char* settingsUrl) {
  char line[80];
  snprintf(line, sizeof(line), "修改设置：%s", settingsUrl);
  const char* const lines[] = {"这台屏幕可能已被解除配对", "在 AgentDeck 设置里重新配对", line, nullptr};
  pages::drawNotice(canvas, "令牌无效", lines, kAccent);
}

void drawNoPages(deck::Canvas& canvas, const char* settingsUrl) {
  char line[80];
  snprintf(line, sizeof(line), "修改设置：%s", settingsUrl);
  const char* const lines[] = {"打开 AgentDeck 的设置", "在「外接监视屏」里勾选页面", line, nullptr};
  pages::drawNotice(canvas, "没有可显示的页面", lines, kAccent);
}

}  // namespace notices
