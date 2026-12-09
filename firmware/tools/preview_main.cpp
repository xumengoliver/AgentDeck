// Host preview and smoke test for the firmware's drawing code.
//
// Renders the pages of firmware/AgentDeckDisplay into PPM images so layout
// can be checked without a display attached, and checks the parts that need
// no display at all: the calendar, UTF-8 text, the feed parser, the stored
// settings, which page is on screen, and band rendering. Build and run it
// with tools/preview.py.
//
//   preview <output dir> [saved /device/state payload]
//
// With a payload the pages are drawn from it instead of the built-in sample.

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <string>

#include "config_store.h"
#include "offers.h"
#include "deckjson.h"
#include "notices.h"
#include "pages.h"
#include "render.h"
#include "rotation.h"
#include "text.h"

namespace {

constexpr int kSize = 240;

// A Canvas that keeps the pixels in memory.
class Framebuffer : public deck::Canvas {
 public:
  deck::Color pixels[kSize * kSize];

  Framebuffer() = default;
  explicit Framebuffer(int side) : side_(side) {}

  int width() const override { return side_; }
  int height() const override { return side_; }
  bool coversRows(int y, int h) const override { return y + h > 0 && y < side_; }

  void fillRect(int x, int y, int w, int h, deck::Color color) override {
    for (int row = y; row < y + h; ++row) {
      for (int col = x; col < x + w; ++col) set(col, row, color);
    }
  }

  void pushRows(int x, int y, int w, int h, const deck::Color* row) override {
    for (int line = y; line < y + h; ++line) {
      for (int col = x; col < x + w; ++col) set(col, line, row[col - x]);
    }
  }

  bool writePpm(const char* path) const {
    FILE* file = fopen(path, "wb");
    if (file == nullptr) return false;
    fprintf(file, "P6\n%d %d\n255\n", side_, side_);
    for (int i = 0; i < side_ * side_; ++i) {
      const deck::Color c = pixels[i];
      const unsigned char rgb[3] = {
          static_cast<unsigned char>(((c >> 11) & 0x1F) * 255 / 31),
          static_cast<unsigned char>(((c >> 5) & 0x3F) * 255 / 63),
          static_cast<unsigned char>((c & 0x1F) * 255 / 31),
      };
      fwrite(rgb, 1, 3, file);
    }
    fclose(file);
    return true;
  }

 private:
  void set(int x, int y, deck::Color color) {
    if (x < 0 || y < 0 || x >= side_ || y >= side_) return;
    pixels[y * side_ + x] = color;
  }

  int side_ = kSize;
};

// Keeps the bands of a frame as the panel would.
class BandTarget : public deck::BandSink {
 public:
  explicit BandTarget(Framebuffer& frame) : frame_(frame) {}

  void presentBand(int top, int rows, const deck::Color* pixels) override {
    for (int line = 0; line < rows; ++line) {
      memcpy(frame_.pixels + (top + line) * kSize, pixels + line * kSize,
             kSize * sizeof(deck::Color));
    }
  }

 private:
  Framebuffer& frame_;
};

void setText(char* dst, size_t size, const char* text) {
  strncpy(dst, text, size - 1);
  dst[size - 1] = '\0';
}

// A busy evening: every status, long Chinese names and one overflowing list.
deck::DeckState sampleState() {
  deck::DeckState state;
  state.valid = true;
  state.rev = 11;
  state.serverTime = 1795408000;  // 2026-11-23 04:26:40 UTC
  state.tzMinutes = 480;
  state.pageCount = 6;
  state.pages[0] = deck::Page::Overview;
  state.pages[1] = deck::Page::Progress;
  state.pages[2] = deck::Page::Balance;
  state.pages[3] = deck::Page::Tasks;
  state.pages[4] = deck::Page::Approvals;
  state.pages[5] = deck::Page::Clock;
  state.intervalSecs = 5;
  state.pinned = -1;
  state.working = 5;
  state.approval = 3;
  state.waiting = 1;
  state.errorCount = 1;
  state.paused = 1;
  state.progress = 58;
  setText(state.tokens, sizeof(state.tokens), "2.3M");
  setText(state.cost, sizeof(state.cost), "$5.29");

  const char* names[] = {"多语言文档站", "风控规则回归", "AgentDeck 采集内核", "API 契约测试",
                         "支付网关重构", "并发边界审查"};
  const char* tasks[] = {"等待审批：执行构建与缓存清理", "写入 12 条风控规则",
                         "修复 Hook 事件解析与统一状态机", "补齐 OpenAPI 契约用例",
                         "改造 Stripe Webhooks 签名校验", "审查读写锁的并发边界并补测试"};
  const deck::Status statuses[] = {deck::Status::Approval, deck::Status::Waiting,
                                   deck::Status::Working,    deck::Status::Working,
                                   deck::Status::Error,       deck::Status::Paused};
  const uint8_t progress[] = {60, 43, 40, 50, 15, 80};
  state.agentCount = 8;
  for (uint8_t i = 0; i < 8; ++i) {
    deck::AgentView& agent = state.agents[i];
    setText(agent.name, sizeof(agent.name), names[i % 6]);
    setText(agent.project, sizeof(agent.project), "agentdeck");
    setText(agent.task, sizeof(agent.task), tasks[i % 6]);
    agent.status = statuses[i % 6];
    agent.progress = progress[i % 6];
    agent.subagent = i >= 6;
  }

  const char* labels[] = {"Claude Code · 本周", "DeepSeek · 主账号", "Kimi / Moonshot · Kimi 主号",
                          "DeepSeek Harness · 账户余额", "ZCode Max 主号 · 5 小时",
                          "ZCode Max 主号 · 本周", "Claude Code · 5 小时"};
  const char* values[] = {"96%", "¥12.50", "¥88.00", "¥12.34 · 赠金 ¥5.00", "62%", "40%", "38%"};
  const uint8_t levels[] = {2, 1, 0, 0, 0, 0, 0};
  const uint8_t used[] = {96, 0, 0, 0, 62, 40, 38};
  state.quotaCount = 9;
  for (uint8_t i = 0; i < 9; ++i) {
    deck::QuotaView& quota = state.quota[i];
    setText(quota.label, sizeof(quota.label), labels[i % 7]);
    setText(quota.value, sizeof(quota.value), values[i % 7]);
    quota.level = levels[i % 7];
    quota.hasBar = used[i % 7] > 0;
    quota.used = used[i % 7];
    // Milliseconds since the epoch as the feed carries them; only the low 32
    // bits are kept, on both ends of the countdown.
    quota.resetsAt = quota.hasBar ? static_cast<uint32_t>((state.serverTime + 130 * 60 + i * 3600) *
                                                          1000)
                                  : 0;
  }

  state.approvalCount = 2;
  setText(state.approvals[0].tool, sizeof(state.approvals[0].tool), "Bash");
  setText(state.approvals[0].project, sizeof(state.approvals[0].project), "docs-site");
  setText(state.approvals[0].command, sizeof(state.approvals[0].command),
          "rm -rf .next/cache && pnpm build && pnpm test -- --coverage");
  state.approvals[0].createdAt = state.serverTime - 180;
  state.approvals[0].risk = 2;
  setText(state.approvals[1].tool, sizeof(state.approvals[1].tool), "Write");
  setText(state.approvals[1].project, sizeof(state.approvals[1].project), "config/limits.yaml");
  setText(state.approvals[1].command, sizeof(state.approvals[1].command),
          "删除临时目录并更新 TwelveFactor 风格的配置文件");
  state.approvals[1].createdAt = state.serverTime - 5 * 3600 - 1200;
  state.approvals[1].risk = 1;
  return state;
}

int failures = 0;

void expect(bool condition, const char* what) {
  if (!condition) {
    fprintf(stderr, "FAIL: %s\n", what);
    ++failures;
  }
}

// Checks that need no display: the calendar, UTF-8 walking and truncation.
void textTests() {
  const pages::Clock noon = pages::clockFromEpoch(1795408000 + 8 * 3600);
  expect(noon.year == 2026 && noon.month == 11 && noon.day == 23, "1970 days to 2026-11-23");
  expect(noon.weekday == 0, "2026-11-23 is a Monday");
  expect(noon.hour == 12 && noon.minute == 26 && noon.second == 40, "noon in UTC+8");

  const pages::Clock epoch = pages::clockFromEpoch(0);
  expect(epoch.year == 1970 && epoch.month == 1 && epoch.day == 1, "epoch is 1970-01-01");
  expect(epoch.weekday == 3, "epoch is a Thursday");
  const pages::Clock leap = pages::clockFromEpoch(951782400);  // 2000-02-29
  expect(leap.year == 2000 && leap.month == 2 && leap.day == 29, "leap day 2000-02-29");

  expect(decktext::measure("中") == 12, "a hanzi advances 12 pixels");
  expect(decktext::measure("a") == 6, "an 'a' advances 6 pixels");
  expect(decktext::measure("0") == 6, "a digit advances 6 pixels");

  Framebuffer tiny(64);
  tiny.fillRect(0, 0, 64, 64, 0);
  // Nothing may be drawn outside a zero budget, so the screen stays blank.
  decktext::drawFitted(tiny, 0, 10, "多语言文档站", 1, 0, 0xFFFF, 0);
  bool blank = true;
  for (int i = 0; i < 64 * 64; ++i) blank = blank && tiny.pixels[i] == 0;
  expect(blank, "zero width draws nothing");

  // Walking a string must land on the same characters it was built from.
  const char* text = "中a文b";
  const uint32_t expected[] = {0x4E2D, 'a', 0x6587, 'b'};
  for (uint32_t cp : expected) expect(decktext::nextChar(&text) == cp, "UTF-8 decoding");
  expect(*text == '\0', "UTF-8 walk ends at the terminator");
}

// A frame as AgentDeck sends it, with one of everything: escapes, nulls,
// numbers out of range, lists past their limit and a key from the future.
const char* kFeed =
    "{\"rev\":7,\"now\":1795408000,\"tz\":480,"
    "\"cfg\":{\"pages\":[\"overview\",\"tasks\",\"balance\"],\"interval\":10,\"pinned\":\"clock\"},"
    "\"summary\":{\"working\":2,\"approval\":1,\"waiting\":0,\"error\":1,\"paused\":0,"
    "\"progress\":58,\"tokensText\":\"2.3M\",\"costText\":\"$5.29\"},"
    "\"agents\":[{\"n\":\"多语言文档站\",\"p\":\"agentdeck\",\"s\":\"working\","
    "\"t\":\"写入 12 条 \\\"风控\\\" 规则\\n第二行\",\"g\":60,\"sub\":false},"
    "{\"n\":\"sub\",\"p\":\"p\",\"s\":\"approval\",\"t\":null,\"g\":100,\"sub\":true},"
    "{\"n\":\"over\",\"p\":\"p\",\"s\":\"error\",\"t\":\"x\",\"g\":140,\"sub\":false}],"
    "\"quota\":[{\"l\":\"Claude Code · 本周\",\"v\":\"96%\",\"u\":96.2,\"r\":1795408780000,"
    "\"level\":2},{\"l\":\"DeepSeek · 主账号\",\"v\":\"¥12.50\",\"u\":null,\"r\":null,\"level\":0}],"
    "\"approvals\":[{\"t\":\"Bash\",\"p\":\"docs-site\","
    "\"c\":\"rm -rf .next/cache && pnpm build\",\"a\":1795407820,\"r\":\"high\"}],"
    "\"future\":{\"nested\":[1,{\"deep\":[true,false,null]},\"\\uD83D\\uDE00\"]}}";

void feedTests() {
  deck::DeckState state;
  state.rev = 0xDEADBEEF;
  const bool parsed = deck::parseFeed(kFeed, strlen(kFeed), &state);
  expect(parsed, "a full feed parses");
  if (!parsed) return;

  expect(state.valid && state.rev == 7, "revision");
  expect(state.serverTime == 1795408000 && state.tzMinutes == 480, "server clock");
  expect(state.pageCount == 4 && state.pages[3] == deck::Page::Clock && state.pinned == 3,
         "a pinned page outside the rotation is added");
  expect(state.intervalSecs == 10, "page interval");
  expect(state.working == 2 && state.approval == 1 && state.waiting == 0 && state.errorCount == 1,
         "summary counts");
  expect(state.progress == 58, "summary progress");
  expect(strcmp(state.tokens, "2.3M") == 0 && strcmp(state.cost, "$5.29") == 0, "summary texts");

  expect(state.agentCount == 3, "agents");
  const deck::AgentView& first = state.agents[0];
  expect(strcmp(first.name, "多语言文档站") == 0, "agent name");
  expect(strcmp(first.task, "写入 12 条 \"风控\" 规则 第二行") == 0, "escaped and null strings");
  expect(first.status == deck::Status::Working && first.progress == 60 && !first.subagent,
         "agent status");
  expect(state.agents[1].status == deck::Status::Approval && state.agents[1].subagent,
         "second agent");
  expect(state.agents[1].task[0] == '\0', "a null task reads as empty");
  expect(state.agents[2].progress == 100, "progress over 100 stops at 100");

  expect(state.quotaCount == 2, "quota items");
  expect(state.quota[0].hasBar && state.quota[0].used == 96 && state.quota[0].level == 2,
         "quota bar");
  expect(state.quota[0].resetsAt == static_cast<uint32_t>(1795408780000LL),
         "reset time keeps the low 32 bits of epoch milliseconds");
  expect(!state.quota[1].hasBar && state.quota[1].resetsAt == 0, "quota without a bar");

  expect(state.approvalCount == 1 && state.approvals[0].risk == 2 &&
             state.approvals[0].createdAt == 1795407820 && strcmp(state.approvals[0].tool, "Bash") == 0,
         "approvals");

  // Feeds that must be refused, leaving the state as it was.
  const char* refused[] = {
      "",
      "{}",
      "null",
      "[]",
      "{\"summary\":{}}",
      "{\"cfg\":{}}",
      "{\"cfg\":{},\"summary\":{},}",
      "{\"cfg\":{},\"summary\":{},\"rev\":1e}",
      "{\"cfg\":{},\"summary\":{},\"tz\":+8}",
      "{\"cfg\":{},\"summary\":{},\"rev\":01}",
      "{\"cfg\":{\"pages\":[1]},\"summary\":{}}",
      "{\"cfg\":{},\"summary\":{},\"x\":\"\\q\"}",
      "{\"cfg\":{},\"summary\":{},\"x\":\"\\u12g4\"}",
      "{\"cfg\":{},\"summary\":{},\"x\":\"a\nb\"}",
      "{\"cfg\":{},\"summary\":{},\"x\":[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]}",
      "{\"cfg\":{},\"summary\":{},\"x\":",
  };
  for (const char* feed : refused) {
    state.rev = 0xDEADBEEF;
    expect(!deck::parseFeed(feed, strlen(feed), &state), "a malformed feed is refused");
    expect(state.rev == 0xDEADBEEF, "a refused feed leaves the state alone");
  }

  // Every prefix of the full feed is an incomplete frame.
  const size_t length = strlen(kFeed);
  bool allRefused = true;
  for (size_t cut = 0; cut < length; ++cut) {
    state.rev = 0xDEADBEEF;
    allRefused = allRefused && !deck::parseFeed(kFeed, cut, &state) && state.rev == 0xDEADBEEF;
  }
  expect(allRefused, "a truncated feed is refused at every length");

  // Limits: the lists stop filling, and numbers settle at the nearest end.
  const char* crowded =
      "{\"cfg\":{\"pages\":[\"clock\",\"clock\",\"clock\",\"clock\",\"clock\",\"clock\",\"clock\","
      "\"clock\"],\"interval\":-9},\"summary\":{\"progress\":250,\"tokensText\":\"\"},"
      "\"agents\":[{\"n\":\"a\"},{\"n\":\"b\"},{\"n\":\"c\"},{\"n\":\"d\"},{\"n\":\"e\"},{\"n\":\"f\"},"
      "{\"n\":\"g\"},{\"n\":\"h\"},{\"n\":\"i\"},{\"n\":\"j\"}],\"quota\":[],\"approvals\":[]}";
  expect(deck::parseFeed(crowded, strlen(crowded), &state), "a crowded feed parses");
  expect(state.pageCount == deck::kMaxPages && state.agentCount == deck::kMaxAgents,
         "lists stop at their limits");
  expect(state.intervalSecs == 2 && state.progress == 100, "numbers settle at their ends");
  expect(strcmp(state.tokens, "0") == 0, "missing tokens read as zero");

  // Text past the buffer is cut between characters, and escapes decode.
  std::string longName;
  for (int i = 0; i < 60; ++i) longName += "汉";
  const std::string escaped = "{\"cfg\":{},\"summary\":{},\"agents\":[{\"n\":\"" + longName +
                              "\",\"p\":\"\\u4e2d\\uD83D\\uDE00\\uD83Dx\",\"t\":\"\\t\\b\"}]}";
  expect(deck::parseFeed(escaped.c_str(), escaped.size(), &state), "a feed with long text parses");
  const deck::AgentView& agent = state.agents[0];
  expect(strlen(agent.name) == 75, "a long name is cut after 25 whole characters");
  expect(strcmp(agent.project, "中\xF0\x9F\x98\x80\xEF\xBF\xBDx") == 0,
         "surrogate pairs decode and a lone one becomes U+FFFD");
  expect(strcmp(agent.task, "  ") == 0, "control escapes read as spaces");

  // The minimum: a feed with nothing selected is valid and shows no pages.
  const char* const empty = "{\"cfg\":{},\"summary\":{}}";
  expect(deck::parseFeed(empty, strlen(empty), &state), "an empty feed parses");
  expect(state.pageCount == 0 && state.pinned == -1 && state.agentCount == 0, "empty feed state");

  // The client spells "no page is pinned" as an explicit null, which is most
  // frames; it has to read the same as leaving the key out.
  const char* const unpinned = "{\"cfg\":{\"pages\":[\"tasks\"],\"pinned\":null},\"summary\":{}}";
  expect(deck::parseFeed(unpinned, strlen(unpinned), &state), "a null pinned page parses");
  expect(state.pageCount == 1 && state.pinned == -1, "a null pinned page pins nothing");
}

void configTests() {
  deck::DeviceConfig config{};
  strcpy(config.ssid, "home");
  strcpy(config.password, "hunter2");
  strcpy(config.host, "192.168.1.10");
  config.port = 47824;
  strcpy(config.token, "abc123");

  uint8_t bytes[deck::kConfigBytes];
  deck::encodeConfig(config, bytes);
  deck::DeviceConfig back{};
  expect(deck::decodeConfig(bytes, sizeof(bytes), &back), "stored settings read back");
  expect(memcmp(&config, &back, sizeof(config)) == 0, "stored settings round trip");
  expect(deck::isConfigured(back), "complete settings count as configured");

  memset(bytes, 0, sizeof(bytes));
  expect(!deck::decodeConfig(bytes, sizeof(bytes), &back), "blank storage is not settings");
  expect(!deck::isConfigured(back), "a failed read empties the settings");
  expect(!deck::decodeConfig(bytes, 16, &back), "a short record is refused");

  deck::encodeConfig(config, bytes);
  for (size_t i = 0; i < sizeof(bytes); ++i) {
    bytes[i] ^= 0x01;
    expect(!deck::decodeConfig(bytes, sizeof(bytes), &back), "a flipped byte breaks the checksum");
    bytes[i] ^= 0x01;
  }
  expect(deck::decodeConfig(bytes, sizeof(bytes), &back), "the original still reads");

  deck::encodeConfig(config, bytes);
  bytes[0] = 'X';
  expect(!deck::decodeConfig(bytes, sizeof(bytes), &back), "other data in storage is refused");

  strcpy(config.host, "");
  deck::encodeConfig(config, bytes);
  expect(deck::decodeConfig(bytes, sizeof(bytes), &back) && !deck::isConfigured(back),
         "settings without a host are incomplete");

  // The address is pasted in as the AgentDeck settings show it.
  deck::DeviceConfig address{};
  const auto reads = [&](const char* text, const char* host, uint16_t port) {
    expect(deck::setAddress(&address, text) && strcmp(address.host, host) == 0 && address.port == port,
           "an address reads into host and port");
  };
  reads("192.168.1.20:47824", "192.168.1.20", 47824);
  reads("HTTP://192.168.1.20:47824", "192.168.1.20", 47824);
  reads("http://192.168.1.20:47824/", "192.168.1.20", 47824);
  reads(" 192.168.1.20 ", "192.168.1.20", 47824);
  reads("deck.local", "deck.local", 47824);
  deck::DeviceConfig fresh{};
  expect(deck::setAddress(&fresh, "192.168.1.20") && fresh.port == 47824,
         "an address without a port takes the default");
  const char* const refused[] = {
      "",           "http://",          ":47824",           "192.168.1.20:0", "192.168.1.20:70000",
      "192.168.1.20:abc", "192.168.1.20:47824x", "https://192.168.1.20:47824",
      "0123456789012345678901234567890123456789012345678901234567890123:47824"};
  for (const char* text : refused) {
    strcpy(address.host, "before");
    address.port = 1;
    expect(!deck::setAddress(&address, text), "an address that will not do is refused");
    expect(strcmp(address.host, "before") == 0 && address.port == 1,
           "a refused address leaves the settings alone");
  }
}

// A screen on a LAN with several copies of AgentDeck keeps every answer and
// lets the user pick one.
void offerTests() {
  deck::Offer offer{};
  expect(deck::parseOffer("AGD1 OFFER 192.168.1.20 47824 k3Jd9QzXm0PqLwVe\n", &offer),
         "an offer parses");
  expect(strcmp(offer.host, "192.168.1.20") == 0 && offer.port == 47824 &&
             strcmp(offer.token, "k3Jd9QzXm0PqLwVe") == 0 && offer.label[0] == '\0',
         "an offer carries host, port and token");

  expect(deck::parseOffer("AGD1 OFFER 192.168.1.20 47824 k3Jd9QzXm0PqLwVe olivers-mac", &offer) &&
             strcmp(offer.label, "olivers-mac") == 0,
         "an offer carries the computer name when sent");

  deck::Offer bad{};
  const char* const refused[] = {
      "AGD1 DISCOVER AgentDeck-1A2B",
      "AGD1 OFFER",
      "AGD1 OFFER 192.168.1.20 47824",
      "AGD1 OFFER 192.168.1 47824 token",
      "AGD1 OFFER 192.168.1.20 0 token",
      "AGD1 OFFER 192.168.1.20 70000 token",
      "GET /device/state HTTP/1.1"};
  for (const char* line : refused) {
    expect(!deck::parseOffer(line, &bad), "a malformed offer is refused");
  }

  // Two computers answering the same round become two entries; a repeat from
  // one of them updates it instead of adding another.
  deck::Offer offers[deck::kMaxOffers]{};
  size_t count = 0;
  expect(deck::parseOffer("AGD1 OFFER 192.168.1.20 47824 tok-a mac-a", &offer), "offer a");
  count = deck::rememberOffer(offers, count, deck::kMaxOffers, offer);
  expect(deck::parseOffer("AGD1 OFFER 192.168.1.21 47824 tok-b mac-b", &offer), "offer b");
  count = deck::rememberOffer(offers, count, deck::kMaxOffers, offer);
  expect(count == 2 && strcmp(offers[1].host, "192.168.1.21") == 0, "two computers are kept");
  expect(deck::parseOffer("AGD1 OFFER 192.168.1.20 47825 tok-c mac-c", &offer), "offer a again");
  count = deck::rememberOffer(offers, count, deck::kMaxOffers, offer);
  expect(count == 2 && offers[0].port == 47825 && strcmp(offers[0].token, "tok-c") == 0,
         "a repeat from the same computer refreshes its entry");

  deck::DeviceConfig config{};
  strcpy(config.ssid, "home");
  strcpy(config.password, "hunter2");
  deck::applyOffer(offers[1], &config);
  expect(strcmp(config.host, "192.168.1.21") == 0 && config.port == 47824 &&
             strcmp(config.token, "tok-b") == 0,
         "a picked offer becomes the stored address");
  expect(strcmp(config.ssid, "home") == 0 && strcmp(config.password, "hunter2") == 0,
         "picking a computer leaves the WiFi settings alone");
}

// The page on screen follows the layout, the dwell time and nothing else.
void rotationTests() {
  deck::DeckState state;
  state.rev = 3;
  state.intervalSecs = 5;
  state.pageCount = 3;
  state.pages[0] = deck::Page::Overview;
  state.pages[1] = deck::Page::Tasks;
  state.pages[2] = deck::Page::Clock;

  deck::Rotation rotation;
  // Late calls do not skip ahead: the first page gets its whole interval.
  expect(rotation.page(state, 90000) == 0, "rotation starts on the first page");
  expect(rotation.page(state, 90000 + 4999) == 0, "a page stays for its interval");
  expect(rotation.page(state, 90000 + 5000) == 1, "the next page takes over when its interval is up");
  expect(rotation.page(state, 90000 + 9999) == 1, "the second page keeps the rest of its interval");
  expect(rotation.page(state, 90000 + 10000) == 2, "rotation reaches the last page");
  expect(rotation.page(state, 90000 + 15000) == 0, "rotation wraps around");
  // Two intervals in one call step through two pages.
  expect(rotation.page(state, 90000 + 25000) == 2, "two intervals in one call step through two pages");
  // A long stall lands where the rotation would have got to by itself.
  expect(rotation.page(state, 90000 + 52000) == 1, "a long stall lands where the rotation would be");
  expect(rotation.page(state, 90000 + 52000 + 2999) == 1, "the page keeps the rest of its interval after a stall");
  expect(rotation.page(state, 90000 + 52000 + 3000) == 2, "rotation goes on after a stall");

  state.pinned = 1;
  state.rev = 4;
  expect(rotation.page(state, 900000) == 1, "a pinned page shows at once");
  expect(rotation.page(state, 900000 + 60000) == 1, "a pinned page does not rotate");

  state.pinned = -1;
  state.rev = 5;
  expect(rotation.page(state, 900000 + 61000) == 0, "a new layout starts on the first page");

  state.pageCount = 0;
  state.rev = 6;
  expect(rotation.page(state, 900000 + 62000) == 0, "no pages reads as index zero");

  // The millisecond counter wraps every 49.7 days, in the middle of a dwell.
  state.pageCount = 3;
  state.rev = 7;
  deck::Rotation wrapping;
  const uint32_t beforeWrap = 0xFFFFF000u;
  expect(wrapping.page(state, beforeWrap) == 0, "rotation starts before the counter wraps");
  expect(wrapping.page(state, beforeWrap + 5000u) == 1, "rotation crosses the wrap of the counter");
  expect(wrapping.page(state, 904 + 10000) == 0, "rotation goes on after the wrap");
}

// Band rendering must give exactly the pixels a whole frame would.
void bandTests(const deck::DeckState& state) {
  deck::DeckState quiet = sampleState();
  quiet.agentCount = 0;
  quiet.quotaCount = 0;
  quiet.approvalCount = 0;
  const deck::Page order[] = {deck::Page::Overview, deck::Page::Progress, deck::Page::Balance,
                              deck::Page::Tasks,     deck::Page::Approvals, deck::Page::Clock};

  Framebuffer whole;
  Framebuffer banded;
  BandTarget target(banded);
  int checks = 0;
  for (int rows : {1, 7, 10, 40, 240}) {
    static deck::Color buffer[kSize * 240];
    const deck::BandRenderer renderer(target, kSize, rows, buffer);
    const auto same = [&](const char* what) {
      ++checks;
      for (int pixel = 0; pixel < kSize * kSize; ++pixel) {
        if (whole.pixels[pixel] == banded.pixels[pixel]) continue;
        fprintf(stderr, "  first difference at (%d, %d): %04x whole, %04x in bands of %d\n",
                pixel % kSize, pixel / kSize, whole.pixels[pixel], banded.pixels[pixel], rows);
        break;
      }
      expect(memcmp(whole.pixels, banded.pixels, sizeof(whole.pixels)) == 0, what);
    };
    for (uint32_t stale : {0u, 14u}) {
      for (deck::Page page : order) {
        const deck::DeckState* const sources[] = {&state, &quiet};
        for (const deck::DeckState* source : sources) {
          whole.fillRect(0, 0, kSize, kSize, 0x1234);
          banded.fillRect(0, 0, kSize, kSize, 0x5678);
          pages::drawFrame(whole, *source, page, state.serverTime + 90, stale);
          renderer.render(kSize, [&](deck::Canvas& canvas) {
            pages::drawFrame(canvas, *source, page, state.serverTime + 90, stale);
          });
          same("band rendering matches a whole frame");
        }
      }
    }
    whole.fillRect(0, 0, kSize, kSize, 0x1234);
    banded.fillRect(0, 0, kSize, kSize, 0x5678);
    notices::drawSetup(whole, "AgentDeck-1A2B");
    renderer.render(kSize, [&](deck::Canvas& canvas) {
      notices::drawSetup(canvas, "AgentDeck-1A2B");
    });
    same("band rendering matches a whole notice");
  }
  printf("band checks: %d\n", checks);
}

}  // namespace

int main(int argc, char** argv) {
  const char* outDir = argc > 1 ? argv[1] : ".";
  textTests();
  feedTests();
  configTests();
  offerTests();
  rotationTests();
  printf("sizeof DeckState: %u, DeviceConfig: %u, config record: %u\n",
         static_cast<unsigned>(sizeof(deck::DeckState)),
         static_cast<unsigned>(sizeof(deck::DeviceConfig)),
         static_cast<unsigned>(deck::kConfigBytes));

  deck::DeckState state = sampleState();
  if (argc > 2) {
    FILE* file = fopen(argv[2], "rb");
    if (file == nullptr) {
      fprintf(stderr, "cannot open %s\n", argv[2]);
      return 2;
    }
    std::string json;
    char chunk[4096];
    size_t read = 0;
    while ((read = fread(chunk, 1, sizeof(chunk), file)) > 0) json.append(chunk, read);
    fclose(file);
    deck::DeckState parsed;
    if (!deck::parseFeed(json.data(), json.size(), &parsed)) {
      fprintf(stderr, "FAIL: the feed in %s did not parse\n", argv[2]);
      return 1;
    }
    state = parsed;
    printf("feed: %u pages, %u agents, %u quota items, %u approvals\n", state.pageCount,
           state.agentCount, state.quotaCount, state.approvalCount);
  }
  bandTests(state);

  Framebuffer screen;
  const char* names[] = {"overview", "progress", "balance", "tasks", "approvals", "clock"};
  char path[512];
  for (int i = 0; i < 6; ++i) {
    pages::drawFrame(screen, state, static_cast<deck::Page>(i), state.serverTime + 90, 0);
    snprintf(path, sizeof(path), "%s/page_%s.ppm", outDir, names[i]);
    expect(screen.writePpm(path), path);
  }

  // A stalled feed keeps the frame and says so.
  pages::drawFrame(screen, state, deck::Page::Tasks, state.serverTime + 90, 14);
  snprintf(path, sizeof(path), "%s/state_stale.ppm", outDir);
  expect(screen.writePpm(path), path);

  // Quiet moments.
  deck::DeckState quiet = sampleState();
  quiet.agentCount = 0;
  quiet.quotaCount = 0;
  quiet.approvalCount = 0;
  quiet.approval = 0;
  quiet.working = quiet.waiting = quiet.errorCount = quiet.paused = 0;
  quiet.progress = 0;
  const deck::Page empties[] = {deck::Page::Progress, deck::Page::Tasks, deck::Page::Balance,
                                deck::Page::Approvals, deck::Page::Overview, deck::Page::Clock};
  for (int i = 0; i < 6; ++i) {
    pages::drawFrame(screen, quiet, empties[i], state.serverTime + 90, 0);
    snprintf(path, sizeof(path), "%s/empty_%d.ppm", outDir, i);
    expect(screen.writePpm(path), path);
  }

  // One page only: no position dots, and the footer stays clear.
  deck::DeckState pinned = sampleState();
  pinned.pageCount = 1;
  pinned.pages[0] = deck::Page::Balance;
  pages::drawFrame(screen, pinned, deck::Page::Balance, state.serverTime + 90, 0);
  snprintf(path, sizeof(path), "%s/state_pinned.ppm", outDir);
  expect(screen.writePpm(path), path);

  // The screens around the pages, in the order a screen meets them.
  notices::drawJoining(screen, "Home-5G");
  snprintf(path, sizeof(path), "%s/state_joining.ppm", outDir);
  expect(screen.writePpm(path), path);

  notices::drawWaiting(screen);
  snprintf(path, sizeof(path), "%s/state_waiting.ppm", outDir);
  expect(screen.writePpm(path), path);

  notices::drawSetup(screen, "AgentDeck-1A2B");
  snprintf(path, sizeof(path), "%s/state_setup.ppm", outDir);
  expect(screen.writePpm(path), path);

  notices::drawChoose(screen, 2, "http://192.168.1.23");
  snprintf(path, sizeof(path), "%s/state_choose.ppm", outDir);
  expect(screen.writePpm(path), path);

  notices::drawUnreachable(screen, "http://192.168.1.23");
  snprintf(path, sizeof(path), "%s/state_unreachable.ppm", outDir);
  expect(screen.writePpm(path), path);

  notices::drawUnauthorized(screen, "http://192.168.1.23");
  snprintf(path, sizeof(path), "%s/state_unauthorized.ppm", outDir);
  expect(screen.writePpm(path), path);

  // A frame with nothing selected in the settings.
  notices::drawNoPages(screen, "http://192.168.1.23");
  snprintf(path, sizeof(path), "%s/state_no_pages.ppm", outDir);
  expect(screen.writePpm(path), path);

  notices::drawWifiLost(screen, "Home-5G");
  snprintf(path, sizeof(path), "%s/state_wifi_lost.ppm", outDir);
  expect(screen.writePpm(path), path);

  notices::drawSaved(screen);
  snprintf(path, sizeof(path), "%s/state_saved.ppm", outDir);
  expect(screen.writePpm(path), path);

  printf("%s\n", failures == 0 ? "preview: all checks passed" : "preview: FAILURES");
  return failures == 0 ? 0 : 1;
}
