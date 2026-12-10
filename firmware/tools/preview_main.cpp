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

  // The balance sample shows every kind of quota row: one account that sends
  // both windows and is drawn merged, one money balance that keeps the level
  // colour, and one lone percentage that only has the 5-hour window.
  memset(state.quota, 0, sizeof(state.quota));
  state.quotaCount = 3;
  deck::QuotaView& merged = state.quota[0];
  setText(merged.label, sizeof(merged.label), "ZCode Max 主号");
  setText(merged.value, sizeof(merged.value), "62%");
  merged.level = 0;
  merged.remaining = 62;
  merged.hasBar = true;
  // Milliseconds since the epoch as the feed carries them; only the low 32
  // bits are kept, on both ends of the countdown.
  merged.resetsAt = static_cast<uint32_t>((static_cast<uint64_t>(state.serverTime) + 2 * 3600) * 1000);
  merged.paired = true;
  setText(merged.value2, sizeof(merged.value2), "40%");
  merged.remaining2 = 40;
  merged.hasBar2 = true;
  merged.level2 = 0;
  merged.resetsAt2 =
      static_cast<uint32_t>((static_cast<uint64_t>(state.serverTime) + 4 * 86400) * 1000);

  deck::QuotaView& balance = state.quota[1];
  setText(balance.label, sizeof(balance.label), "DeepSeek · 主账号");
  setText(balance.value, sizeof(balance.value), "¥12.50");
  balance.level = 1;

  deck::QuotaView& percent = state.quota[2];
  setText(percent.label, sizeof(percent.label), "Claude Code · 本周");
  setText(percent.value, sizeof(percent.value), "4%");
  percent.level = 2;
  percent.remaining = 4;
  percent.hasBar = true;
  percent.resetsAt =
      static_cast<uint32_t>((static_cast<uint64_t>(state.serverTime) + 130 * 60) * 1000);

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

  // The optional forecast the clock page shows under the date.
  state.weather.valid = true;
  setText(state.weather.city, sizeof(state.weather.city), "上海");
  state.weather.tempC = 24;
  state.weather.code = 3;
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

// The colour of a percentage quota is its whole message, so the bands are
// checked on their own rather than through a rendered row.
void quotaTests() {
  struct Band {
    uint8_t remaining;
    deck::Color color;
    const char* what;
  };
  const Band bands[] = {
      {100, pages::palette::kWorking, "100% left is green"},
      {50, pages::palette::kWorking, "half left is green"},
      {49, pages::palette::kWaiting, "just under half left is blue"},
      {20, pages::palette::kWaiting, "a fifth left is blue"},
      {19, pages::palette::kApproval, "just under a fifth left is amber"},
      {5, pages::palette::kApproval, "five per cent left is amber"},
      {4, pages::palette::kError, "under five per cent left is red"},
      {0, pages::palette::kError, "nothing left is red"},
  };
  for (const Band& band : bands) expect(pages::quotaColor(band.remaining) == band.color, band.what);
}

// A frame as AgentDeck sends it, with one of everything: escapes, nulls,
// numbers out of range, lists past their limit and a key from the future.
const char* kFeed =
    "{\"rev\":7,\"now\":1795408000,\"tz\":480,"
    "\"cfg\":{\"pages\":[\"overview\",\"tasks\",\"balance\"],\"interval\":10,"
    "\"pinned\":\"clock\",\"skipEmpty\":true},"
    "\"summary\":{\"working\":2,\"approval\":1,\"waiting\":0,\"error\":1,\"paused\":0,"
    "\"progress\":58,\"tokensText\":\"2.3M\",\"costText\":\"$5.29\"},"
    "\"agents\":[{\"n\":\"多语言文档站\",\"p\":\"agentdeck\",\"s\":\"working\","
    "\"t\":\"写入 12 条 \\\"风控\\\" 规则\\n第二行\",\"g\":60,\"sub\":false},"
    "{\"n\":\"sub\",\"p\":\"p\",\"s\":\"approval\",\"t\":null,\"g\":100,\"sub\":true},"
    "{\"n\":\"over\",\"p\":\"p\",\"s\":\"error\",\"t\":\"x\",\"g\":140,\"sub\":false}],"
    "\"quota\":[{\"l\":\"Claude Code · 本周\",\"v\":\"4%\",\"u\":4.0,\"r\":1795408780000,"
    "\"level\":2},{\"l\":\"DeepSeek · 主账号\",\"v\":\"¥12.50\",\"u\":null,\"r\":null,\"level\":0},"
    "{\"l\":\"ZCode Max 主号\",\"v\":\"62%\",\"u\":62.0,\"r\":1795410000000,\"level\":0,"
    "\"v2\":\"40%\",\"u2\":40.0,\"r2\":1795450000000,\"level2\":1}],"
    "\"approvals\":[{\"t\":\"Bash\",\"p\":\"docs-site\","
    "\"c\":\"rm -rf .next/cache && pnpm build\",\"a\":1795407820,\"r\":\"high\"}],"
    "\"weather\":{\"c\":\"上海\",\"t\":24,\"w\":3},"
    "\"future\":{\"nested\":[1,{\"deep\":[true,false,null]},\"\\uD83D\\uDE00\"]}}";

void feedTests() {
  deck::DeckState state;
  state.rev = 0xDEADBEEF;
  const bool parsed = deck::parseFeed(kFeed, strlen(kFeed), &state);
  expect(parsed, "a full feed parses");
  if (!parsed) return;

  expect(state.valid && state.rev == 7, "revision");
  expect(state.serverTime == 1795408000 && state.tzMinutes == 480, "server clock");
  expect(state.pageCount == 3 && state.pinned == -1,
         "a pinned page outside the rotation is ignored");
  expect(state.skipEmpty, "the empty-page filter is parsed");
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

  expect(state.quotaCount == 3, "quota items");
  expect(state.quota[0].hasBar && state.quota[0].remaining == 4 && state.quota[0].level == 2,
         "quota bar");
  expect(state.quota[0].resetsAt == static_cast<uint32_t>(1795408780000LL),
         "reset time keeps the low 32 bits of epoch milliseconds");
  expect(!state.quota[0].paired && state.quota[0].value2[0] == '\0',
         "a lone window stays single");
  expect(!state.quota[1].hasBar && state.quota[1].resetsAt == 0, "quota without a bar");
  const deck::QuotaView& merged = state.quota[2];
  expect(merged.paired && strcmp(merged.value, "62%") == 0 && merged.remaining == 62,
         "a merged row keeps the five-hour window as its primary");
  expect(strcmp(merged.value2, "40%") == 0 && merged.remaining2 == 40 && merged.hasBar2 &&
             merged.level2 == 1,
         "a merged row carries the weekly window");
  expect(merged.resetsAt == static_cast<uint32_t>(1795410000000LL) &&
             merged.resetsAt2 == static_cast<uint32_t>(1795450000000LL),
         "both reset times keep the low 32 bits of epoch milliseconds");

  expect(state.approvalCount == 1 && state.approvals[0].risk == 2 &&
             state.approvals[0].createdAt == 1795407820 && strcmp(state.approvals[0].tool, "Bash") == 0,
         "approvals");

  expect(state.weather.valid && strcmp(state.weather.city, "上海") == 0 &&
             state.weather.tempC == 24 && state.weather.code == 3,
         "weather");

  // A second window is optional and can never take the frame down: a lone v2
  // or u2, a value of the wrong kind and a null one all leave the row single,
  // and a mistyped reset or level only loses that field.
  const char* const halfWindows =
      "{\"cfg\":{},\"summary\":{},\"quota\":["
      "{\"l\":\"a\",\"v\":\"4%\",\"u\":4},"
      "{\"l\":\"b\",\"v\":\"4%\",\"u\":4,\"v2\":\"40%\"},"
      "{\"l\":\"c\",\"v\":\"4%\",\"u\":4,\"u2\":40},"
      "{\"l\":\"d\",\"v\":\"4%\",\"u\":4,\"v2\":40,\"u2\":\"40%\"},"
      "{\"l\":\"e\",\"v\":\"4%\",\"u\":4,\"v2\":null,\"u2\":null},"
      "{\"l\":\"f\",\"v\":\"4%\",\"u\":4,\"v2\":\"40%\",\"u2\":40,"
      "\"r2\":\"late\",\"level2\":7}]}";
  expect(deck::parseFeed(halfWindows, strlen(halfWindows), &state),
         "quota rows with half a second window parse");
  expect(state.quotaCount == 6, "every half-paired quota row is kept");
  expect(!state.quota[0].paired && state.quota[0].value2[0] == '\0',
         "no second window stays single");
  expect(!state.quota[1].paired, "a second value without a second share stays single");
  expect(!state.quota[2].paired, "a second share without a second value stays single");
  expect(!state.quota[3].paired, "mistyped second-window fields leave the row single");
  expect(!state.quota[4].paired && state.quota[4].remaining2 == 0,
         "null second-window fields leave the row single");
  expect(state.quota[5].paired && state.quota[5].remaining2 == 40 &&
             state.quota[5].resetsAt2 == 0 && state.quota[5].level2 == 2,
         "a mistyped secondary reset and level only lose themselves");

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
  expect(!state.skipEmpty, "empty pages are shown by default");

  // The client spells "no page is pinned" as an explicit null, which is most
  // frames; it has to read the same as leaving the key out.
  const char* const unpinned = "{\"cfg\":{\"pages\":[\"tasks\"],\"pinned\":null},\"summary\":{}}";
  expect(deck::parseFeed(unpinned, strlen(unpinned), &state), "a null pinned page parses");
  expect(state.pageCount == 1 && state.pinned == -1, "a null pinned page pins nothing");

  // A pin only takes effect while its page is in the rotation.
  const char* const pinnedPage =
      "{\"cfg\":{\"pages\":[\"tasks\",\"clock\"],\"pinned\":\"clock\"},\"summary\":{}}";
  expect(deck::parseFeed(pinnedPage, strlen(pinnedPage), &state), "a pinned page parses");
  expect(state.pageCount == 2 && state.pinned == 1, "a pinned page keeps its index");

  // Weather is optional and can never take the frame down with it: absent,
  // null, a value of the wrong kind, or wrong kinds inside the block all leave
  // the clock without weather.
  expect(deck::parseFeed(empty, strlen(empty), &state), "a feed without weather parses");
  expect(!state.weather.valid && state.weather.city[0] == '\0',
         "a feed without weather has no weather");
  const char* const nullWeather = "{\"cfg\":{},\"summary\":{},\"weather\":null}";
  expect(deck::parseFeed(nullWeather, strlen(nullWeather), &state), "a null weather block parses");
  expect(!state.weather.valid, "a null weather block has no weather");
  const char* const wrongWeather = "{\"cfg\":{},\"summary\":{},\"weather\":\"rain\"}";
  expect(deck::parseFeed(wrongWeather, strlen(wrongWeather), &state),
         "a weather block of the wrong kind parses");
  expect(!state.weather.valid, "a weather block of the wrong kind has no weather");
  const char* const badFields =
      "{\"cfg\":{},\"summary\":{},\"weather\":{\"c\":123,\"t\":\"hot\",\"w\":null}}";
  expect(deck::parseFeed(badFields, strlen(badFields), &state),
         "weather fields of the wrong kind parse");
  expect(!state.weather.valid && state.weather.city[0] == '\0',
         "weather fields of the wrong kind have no weather");

  // Weather settles at its limits: the temperature is clamped, the city is cut
  // between characters, the code settles at the byte's end.
  std::string longCity;
  for (int i = 0; i < 12; ++i) longCity += "沪";
  const std::string outOfRange = "{\"cfg\":{},\"summary\":{},\"weather\":{\"c\":\"" + longCity +
                                 "\",\"t\":-150,\"w\":300}}";
  expect(deck::parseFeed(outOfRange.c_str(), outOfRange.size(), &state),
         "an out-of-range forecast parses");
  expect(state.weather.valid && state.weather.tempC == -99 && state.weather.code == 255,
         "the forecast settles at its ends");
  expect(strlen(state.weather.city) == 27, "a long city is cut after nine whole characters");

  // Both the city and the temperature are needed for a line; the condition
  // code alone can be left out.
  const char* const noTemp = "{\"cfg\":{},\"summary\":{},\"weather\":{\"c\":\"上海\"}}";
  expect(deck::parseFeed(noTemp, strlen(noTemp), &state), "weather without a temperature parses");
  expect(!state.weather.valid, "weather without a temperature is unavailable");
  const char* const noCity = "{\"cfg\":{},\"summary\":{},\"weather\":{\"t\":24}}";
  expect(deck::parseFeed(noCity, strlen(noCity), &state), "weather without a city parses");
  expect(!state.weather.valid, "weather without a city is unavailable");
  const char* const noCode = "{\"cfg\":{},\"summary\":{},\"weather\":{\"c\":\"上海\",\"t\":24}}";
  expect(deck::parseFeed(noCode, strlen(noCode), &state), "weather without a code parses");
  expect(state.weather.valid && state.weather.code == 0, "weather without a code reads as clear");
  expect(deck::parseFeed(noTemp, strlen(noTemp), &state), "the state starts over each frame");
  expect(!state.weather.valid, "a frame without a full forecast clears the weather");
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

// Which page and which chunk of it is on screen follows the layout, the item
// counts, the dwell time and nothing else.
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
  expect(rotation.view(state, 90000).page == 0, "rotation starts on the first page");
  expect(rotation.view(state, 90000).chunks == 1, "a page without a long list has one chunk");
  expect(rotation.view(state, 90000 + 4999).page == 0, "a page stays for its interval");
  expect(rotation.view(state, 90000 + 5000).page == 1,
         "the next page takes over when its interval is up");
  expect(rotation.view(state, 90000 + 9999).page == 1,
         "the second page keeps the rest of its interval");
  expect(rotation.view(state, 90000 + 10000).page == 2, "rotation reaches the last page");
  expect(rotation.view(state, 90000 + 15000).page == 0, "rotation wraps around");
  // Two intervals in one call step through two pages.
  expect(rotation.view(state, 90000 + 25000).page == 2,
         "two intervals in one call step through two pages");
  // A long stall lands where the rotation would have got to by itself.
  expect(rotation.view(state, 90000 + 52000).page == 1,
         "a long stall lands where the rotation would be");
  expect(rotation.view(state, 90000 + 52000 + 2999).page == 1,
         "the page keeps the rest of its interval after a stall");
  expect(rotation.view(state, 90000 + 52000 + 3000).page == 2, "rotation goes on after a stall");

  state.pinned = 1;
  state.rev = 4;
  expect(rotation.view(state, 900000).page == 1, "a pinned page shows at once");
  expect(rotation.view(state, 900000 + 60000).page == 1, "a pinned page does not rotate");

  state.pinned = -1;
  state.rev = 5;
  expect(rotation.view(state, 900000 + 61000).page == 0,
         "a new layout starts on the first page");

  state.pageCount = 0;
  state.rev = 6;
  const deck::Rotation::View nothing = rotation.view(state, 900000 + 62000);
  expect(nothing.page == 0 && nothing.chunk == 0 && nothing.chunks == 1,
         "no pages reads as the first view");

  // Data changes between polls must not remap elapsed time onto other pages.
  // Balance starts with two chunks, then grows to three while its second chunk
  // is on screen: the next turn is the new third chunk, not the clock page.
  deck::DeckState growing;
  growing.rev = 11;
  growing.intervalSecs = 5;
  growing.pageCount = 2;
  growing.pages[0] = deck::Page::Balance;
  growing.pages[1] = deck::Page::Clock;
  growing.quotaCount = 4;  // 2 chunks
  deck::Rotation grower;
  expect(grower.view(growing, 5000000).page == 0, "rotation starts on the balance page");
  expect(grower.view(growing, 5000000 + 5000).chunk == 1,
         "the balance page reaches its second chunk");
  growing.quotaCount = 7;  // 3 chunks, same layout revision
  const deck::Rotation::View taller = grower.view(growing, 5000000 + 10000);
  expect(taller.page == 0 && taller.chunk == 2 && taller.chunks == 3,
         "growing the list continues to its new chunk instead of repeating a page");
  const deck::Rotation::View afterTall = grower.view(growing, 5000000 + 15000);
  expect(afterTall.page == 1, "the clock follows the last chunk");

  // The reverse: while the third chunk is showing, the list shrinks to two.
  // Do not show the balance page's first chunk again; move on to the clock.
  deck::DeckState shrinking;
  shrinking.rev = 12;
  shrinking.intervalSecs = 5;
  shrinking.pageCount = 2;
  shrinking.pages[0] = deck::Page::Balance;
  shrinking.pages[1] = deck::Page::Clock;
  shrinking.quotaCount = 7;  // 3 chunks
  deck::Rotation shrinker;
  expect(shrinker.view(shrinking, 6000000).chunk == 0, "the shrinking test starts on chunk 0");
  expect(shrinker.view(shrinking, 6000000 + 5000).chunk == 1, "the second chunk shows");
  expect(shrinker.view(shrinking, 6000000 + 10000).chunk == 2, "the third chunk shows");
  shrinking.quotaCount = 4;  // 2 chunks
  const deck::Rotation::View afterShrink = shrinker.view(shrinking, 6000000 + 10000);
  expect(afterShrink.page == 1,
         "a disappeared chunk moves to the next page instead of repeating the balance page");

  // The millisecond counter wraps every 49.7 days, in the middle of a dwell.
  state.pageCount = 3;
  state.rev = 7;
  deck::Rotation wrapping;
  const uint32_t beforeWrap = 0xFFFFF000u;
  expect(wrapping.view(state, beforeWrap).page == 0, "rotation starts before the counter wraps");
  expect(wrapping.view(state, beforeWrap + 5000u).page == 1,
         "rotation crosses the wrap of the counter");
  expect(wrapping.view(state, 904 + 10000).page == 0, "rotation goes on after the wrap");

  // A busy deck needs more than one screenful: 8 agents are 3 turns, 12 quota
  // items 4 turns and 3 approval cards 2. The schedule flattens them in page
  // order, so the rotation reaches every item without a filter or a sort.
  deck::DeckState busy;
  busy.rev = 8;
  busy.intervalSecs = 5;
  busy.agentCount = 8;
  busy.quotaCount = 12;
  busy.approvalCount = 3;
  expect(deck::chunkCount(busy, deck::Page::Progress) == 3, "8 agents are 3 chunks");
  expect(deck::chunkCount(busy, deck::Page::Tasks) == 3, "the tasks page chunks the agents too");
  expect(deck::chunkCount(busy, deck::Page::Balance) == 4, "12 quota items are 4 chunks");
  expect(deck::chunkCount(busy, deck::Page::Approvals) == 2, "3 approvals are 2 cards");
  expect(deck::chunkCount(busy, deck::Page::Overview) == 1, "the overview never pages");
  expect(deck::chunkCount(busy, deck::Page::Clock) == 1, "the clock never pages");
  const deck::DeckState emptyDeck{};
  expect(deck::chunkCount(emptyDeck, deck::Page::Progress) == 1,
         "an empty list still has one chunk");

  // With skipEmpty on, pages without data leave the rotation and the dots.
  deck::DeckState filtered;
  filtered.rev = 81;
  filtered.intervalSecs = 5;
  filtered.skipEmpty = true;
  filtered.pageCount = 6;
  filtered.pages[0] = deck::Page::Overview;
  filtered.pages[1] = deck::Page::Progress;
  filtered.pages[2] = deck::Page::Balance;
  filtered.pages[3] = deck::Page::Tasks;
  filtered.pages[4] = deck::Page::Approvals;
  filtered.pages[5] = deck::Page::Clock;
  uint8_t visible[deck::kMaxPages];
  expect(deck::visiblePages(filtered, visible, deck::kMaxPages) == 2 &&
             visible[0] == 0 && visible[1] == 5,
         "empty list pages are not in the rotation");
  expect(!deck::pageEmpty(filtered, deck::Page::Overview) &&
             !deck::pageEmpty(filtered, deck::Page::Clock),
         "overview and clock are never empty");
  deck::Rotation filteredRotation;
  struct Expected {
    uint8_t page;
    uint8_t chunk;
    uint8_t chunks;
  };
  const Expected filteredViews[] = {{0, 0, 1}, {5, 0, 1}, {0, 0, 1}};
  for (int i = 0; i < 3; ++i) {
    const deck::Rotation::View got =
        filteredRotation.view(filtered, 4000000 + static_cast<uint32_t>(i) * 5000);
    expect(got.page == filteredViews[i].page && got.chunk == filteredViews[i].chunk,
           "an empty page is skipped between the overview and the clock");
  }
  // A pinned page that is empty falls back to the rotation instead of appearing.
  filtered.pinned = 2;
  filtered.rev = 82;
  const deck::Rotation::View pinnedEmpty = filteredRotation.view(filtered, 4100000);
  expect(pinnedEmpty.page != 2, "a pinned empty page does not show");
  // If everything is empty, keep one page so the screen is not blank.
  filtered.pinned = -1;
  filtered.pageCount = 2;
  filtered.pages[0] = deck::Page::Progress;
  filtered.pages[1] = deck::Page::Approvals;
  filtered.rev = 83;
  expect(deck::visiblePages(filtered, visible, deck::kMaxPages) == 1 && visible[0] == 0,
         "an all-empty rotation keeps the first page");

  busy.pageCount = 3;
  busy.pages[0] = deck::Page::Progress;  // 3 turns
  busy.pages[1] = deck::Page::Balance;   // 4 turns
  busy.pages[2] = deck::Page::Clock;     // 1 turn
  deck::Rotation pager;
  const Expected flattened[] = {
      {0, 0, 3}, {0, 1, 3}, {0, 2, 3}, {1, 0, 4}, {1, 1, 4},
      {1, 2, 4}, {1, 3, 4}, {2, 0, 1}, {0, 0, 3},
  };
  for (int i = 0; i < 9; ++i) {
    const deck::Rotation::View got = pager.view(busy, 1000000 + static_cast<uint32_t>(i) * 5000);
    expect(got.page == flattened[i].page && got.chunk == flattened[i].chunk &&
               got.chunks == flattened[i].chunks,
           "the flattened schedule steps page by page and chunk by chunk");
  }
  // A long stall lands on the turn it would have reached by itself.
  const deck::Rotation::View stalled = pager.view(busy, 1000000 + 8 * 5000 + 2000);
  expect(stalled.page == 0 && stalled.chunk == 0, "a long stall lands on the first view");

  // A pinned page only turns through its own chunks, then wraps.
  busy.pinned = 1;
  busy.rev = 9;
  const Expected pinned[] = {{1, 0, 4}, {1, 1, 4}, {1, 2, 4}, {1, 3, 4}, {1, 0, 4}};
  for (int i = 0; i < 5; ++i) {
    const deck::Rotation::View got = pager.view(busy, 2000000 + static_cast<uint32_t>(i) * 5000);
    expect(got.page == pinned[i].page && got.chunk == pinned[i].chunk &&
               got.chunks == pinned[i].chunks,
           "a pinned page rotates through its own chunks");
  }

  // Counts are read from the frame on every call, so data that shrank without
  // a new layout goes back to the first turn instead of off the end.
  busy.pinned = -1;
  busy.rev = 10;
  busy.quotaCount = 2;
  const deck::Rotation::View shrunk = pager.view(busy, 3000000);
  expect(shrunk.page == 0 && shrunk.chunk == 0 && shrunk.chunks == 3,
         "a shrunken list starts over from its first turn");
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
          pages::drawFrame(whole, *source, page, 0, state.serverTime + 90, stale);
          renderer.render(kSize, [&](deck::Canvas& canvas) {
            pages::drawFrame(canvas, *source, page, 0, state.serverTime + 90, stale);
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

  // A clock frame with the forecast on it: the weather line is part of the
  // frame the bands must reproduce, including an ellipsized long city.
  deck::DeckState forecast = sampleState();
  setText(forecast.weather.city, sizeof(forecast.weather.city), "内蒙古自治区呼和浩特市");
  static deck::Color clockBuffer[kSize * 40];
  const deck::BandRenderer clockRenderer(target, kSize, 40, clockBuffer);
  for (uint32_t stale : {0u, 14u}) {
    whole.fillRect(0, 0, kSize, kSize, 0x1234);
    banded.fillRect(0, 0, kSize, kSize, 0x5678);
    pages::drawFrame(whole, forecast, deck::Page::Clock, 0, state.serverTime + 90, stale);
    clockRenderer.render(kSize, [&](deck::Canvas& canvas) {
      pages::drawFrame(canvas, forecast, deck::Page::Clock, 0, state.serverTime + 90, stale);
    });
    bool same = true;
    for (int pixel = 0; pixel < kSize * kSize && same; ++pixel) {
      same = whole.pixels[pixel] == banded.pixels[pixel];
    }
    expect(same, "band rendering matches a clock frame with weather");
  }

  printf("band checks: %d\n", checks);
}

}  // namespace

int main(int argc, char** argv) {
  const char* outDir = argc > 1 ? argv[1] : ".";
  textTests();
  quotaTests();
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
    pages::drawFrame(screen, state, static_cast<deck::Page>(i), 0, state.serverTime + 90, 0);
    snprintf(path, sizeof(path), "%s/page_%s.ppm", outDir, names[i]);
    expect(screen.writePpm(path), path);
  }

  // A stalled feed keeps the frame and says so.
  pages::drawFrame(screen, state, deck::Page::Tasks, 0, state.serverTime + 90, 14);
  snprintf(path, sizeof(path), "%s/state_stale.ppm", outDir);
  expect(screen.writePpm(path), path);

  // Quiet moments. Without a forecast the clock's summary moves up into the
  // weather band, which empty_5 shows next to the weather on page_clock.
  deck::DeckState quiet = sampleState();
  quiet.weather.valid = false;
  quiet.weather.city[0] = '\0';
  quiet.agentCount = 0;
  quiet.quotaCount = 0;
  quiet.approvalCount = 0;
  quiet.approval = 0;
  quiet.working = quiet.waiting = quiet.errorCount = quiet.paused = 0;
  quiet.progress = 0;
  const deck::Page empties[] = {deck::Page::Progress, deck::Page::Tasks, deck::Page::Balance,
                                deck::Page::Approvals, deck::Page::Overview, deck::Page::Clock};
  for (int i = 0; i < 6; ++i) {
    pages::drawFrame(screen, quiet, empties[i], 0, state.serverTime + 90, 0);
    snprintf(path, sizeof(path), "%s/empty_%d.ppm", outDir, i);
    expect(screen.writePpm(path), path);
  }

  // One page only: no position dots, and the footer stays clear.
  deck::DeckState pinned = sampleState();
  pinned.pageCount = 1;
  pinned.pages[0] = deck::Page::Balance;
  pages::drawFrame(screen, pinned, deck::Page::Balance, 0, state.serverTime + 90, 0);
  snprintf(path, sizeof(path), "%s/state_pinned.ppm", outDir);
  expect(screen.writePpm(path), path);

  // A full house: every list runs past one screenful (3 + 4 + 2 chunks), so
  // this frame proves the chunk offset and the footer count on real data.
  deck::DeckState paged = sampleState();
  struct ExtraQuota {
    const char* label;
    const char* value;
    uint8_t level;
    uint8_t remaining;  // 0 for a money balance, which has no bar
  };
  const ExtraQuota extraQuotas[] = {
      {"Claude Code · 今日", "¥6.80", 0, 0},
      {"GLM · 账户余额", "¥42.00", 0, 0},
      {"Codex · 本周", "71%", 0, 71},
      {"Gemini · 5 小时", "88%", 0, 88},
      {"Gemini · 本周", "12%", 1, 12},
      {"Cursor · 账户余额", "$9.40", 0, 0},
      {"Kimi · 5 小时", "3%", 2, 3},
      {"Kimi · 本周", "55%", 0, 55},
      {"OpenAI · 账户余额", "$1.20", 0, 0},
  };
  uint8_t extraCount = 0;
  for (uint8_t i = paged.quotaCount; i < deck::kMaxQuota; ++i, ++extraCount) {
    deck::QuotaView& quota = paged.quota[i];
    memset(&quota, 0, sizeof(quota));
    const ExtraQuota& extra = extraQuotas[extraCount];
    setText(quota.label, sizeof(quota.label), extra.label);
    setText(quota.value, sizeof(quota.value), extra.value);
    quota.level = extra.level;
    quota.remaining = extra.remaining;
    quota.hasBar = extra.remaining > 0;
  }
  paged.quotaCount = deck::kMaxQuota;
  deck::ApprovalView& third = paged.approvals[paged.approvalCount];
  setText(third.tool, sizeof(third.tool), "Edit");
  setText(third.project, sizeof(third.project), "src/deck/rotation.cpp");
  setText(third.command, sizeof(third.command),
          "把轮播从按页改成按块，并给页脚加上当前块号");
  third.createdAt = paged.serverTime - 45;
  third.risk = 0;
  paged.approvalCount = deck::kMaxApprovals;
  paged.approval = deck::kMaxApprovals;
  expect(deck::chunkCount(paged, deck::Page::Progress) == 3 &&
             deck::chunkCount(paged, deck::Page::Balance) == 4 &&
             deck::chunkCount(paged, deck::Page::Approvals) == 2,
         "the paged frame has 3, 4 and 2 chunks");
  // The middle chunk of twelve quota items; the footer reads 2/4.
  pages::drawFrame(screen, paged, deck::Page::Balance, 1, state.serverTime + 90, 0);
  snprintf(path, sizeof(path), "%s/state_paged.ppm", outDir);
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
