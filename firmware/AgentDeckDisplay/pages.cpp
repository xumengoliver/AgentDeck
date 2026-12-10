#include "pages.h"

#include <stdio.h>
#include <string.h>

#include "rotation.h"
#include "text.h"

namespace pages {

namespace {

using deck::Canvas;
using deck::Color;
using deck::DeckState;
using deck::Page;

// The panel is 240x240. The chrome is a 24px page name with the time beside
// it, and two hairline rules top and bottom. Everything between is content on
// a plain near-black background. Margins are 12px, so no line sits against the
// bezel, and there is one typeface at 12/24/48/60px only.
constexpr int kWidth = 240;
constexpr int kHeight = 240;
constexpr int kMargin = 12;
constexpr int kRight = kWidth - kMargin;
constexpr int kContent = kRight - kMargin;

// Scanlines of the fixed chrome, measured from the top of the panel.
constexpr int kClockBaseline = 26;  // 12px HH:MM, centered on the page name
constexpr int kTitleBaseline = 32;  // 24px page name
constexpr int kHeaderRule = 40;
constexpr int kFooterRule = 212;
constexpr int kFooterBaseline = 232;
constexpr int kDotY = 226;
constexpr int kDotSize = 3;
constexpr int kDotSlot = 8;

// Every progress bar is the same height, so filled segments read as one kind of
// object wherever they appear.
constexpr int kBarHeight = 6;
constexpr int kBarMaxPercent = 100;

// List pages put their 24px total at the top of the body; empty states and
// notices center a 24px message with one 12px hint under it.
constexpr int kSummaryBaseline = 68;
constexpr int kEmptyTitleBaseline = 124;
constexpr int kEmptyHintBaseline = 152;

// A list page shows the same number of rows in every chunk, so the rotation
// can work out how many turns a page needs without knowing its layout. The
// drawing offsets a chunk by that many items.
constexpr int kFocusRows = deck::kListRows;
constexpr int kApprovalRows = deck::kApprovalCards;

Color statusColor(deck::Status status) {
  switch (status) {
    case deck::Status::Working:
      return palette::kWorking;
    case deck::Status::Approval:
      return palette::kApproval;
    case deck::Status::Waiting:
      return palette::kWaiting;
    case deck::Status::Error:
      return palette::kError;
    case deck::Status::Paused:
      return palette::kPaused;
  }
  return palette::kSoft;
}

// Two-character status words for the task list, where the status column has to
// share a line with an agent name.
const char* statusWord(deck::Status status) {
  switch (status) {
    case deck::Status::Working:
      return "执行";
    case deck::Status::Approval:
      return "审批";
    case deck::Status::Waiting:
      return "等待";
    case deck::Status::Error:
      return "异常";
    case deck::Status::Paused:
      return "暂停";
  }
  return "";
}

// Risk and quota levels share one three-step colour scale.
Color levelColor(uint8_t level) {
  if (level >= 2) return palette::kError;
  if (level == 1) return palette::kApproval;
  return palette::kSoft;
}

const char* riskWord(uint8_t risk) {
  if (risk >= 2) return "高风险";
  if (risk == 1) return "中风险";
  return "低风险";
}

const char* pageTitle(Page page) {
  switch (page) {
    case Page::Overview:
      return "总览";
    case Page::Progress:
      return "进度";
    case Page::Balance:
      return "余额";
    case Page::Tasks:
      return "任务";
    case Page::Approvals:
      return "审批";
    case Page::Clock:
      return "时钟";
  }
  return "";
}

// A progress bar that stays readable on a panel with a colour cast: a black
// track with a thin neutral outline, a fill that is white unless the caller
// gives the bar a meaning, and quarter ticks so the eye can judge the filled
// share without relying on hue. The fill edge is the only bright vertical edge,
// so the percentage has one unambiguous place. `height` is the usual 6px for a
// full-width bar and 4px for the shorter columns of a merged quota row.
void bar(Canvas& canvas, int x, int y, int w, uint8_t percent, Color fillColor = palette::kText,
         int height = kBarHeight) {
  const int innerHeight = height - 2;
  canvas.fillRect(x, y, w, height, palette::kBackground);
  for (int quarter = 25; quarter < 100; quarter += 25) {
    canvas.fillRect(x + w * quarter / 100, y + 1, 1, innerHeight, palette::kBorder);
  }
  const int capped = percent > kBarMaxPercent ? kBarMaxPercent : percent;
  const int fill = (w - 2) * capped / kBarMaxPercent;
  if (fill > 0 && innerHeight > 0) {
    canvas.fillRect(x + 1, y + 1, fill, innerHeight, fillColor);
  }
  deck::outline(canvas, x, y, w, height, palette::kBorder);
}

// The identity of a list page, above its three rows: a 24px total and a quiet
// label sharing one baseline.
void summary(Canvas& canvas, int total, const char* label) {
  char number[8];
  snprintf(number, sizeof(number), "%d", total);
  decktext::draw(canvas, kMargin, kSummaryBaseline, number, 2, palette::kText,
                 palette::kBackground);
  const int labelX = kMargin + decktext::measure(number) * 2 + 8;
  decktext::drawFitted(canvas, labelX, kSummaryBaseline, label, 1, kRight - labelX,
                       palette::kSoft, palette::kBackground);
}

// The page's biggest number, with its unit word set beside it. A count of zero
// stays faint instead of shouting a zero in white.
void heroCount(Canvas& canvas, int count, const char* label, int baseline) {
  char number[8];
  snprintf(number, sizeof(number), "%d", count);
  const Color tone = count > 0 ? palette::kText : palette::kFaint;
  decktext::draw(canvas, kMargin, baseline, number, 4, tone, palette::kBackground);
  const int labelX = kMargin + decktext::measure(number) * 4 + 10;
  // The label's last row lands on the number's last row: 12px glyphs sit ten
  // rows above the baseline, 48px digits bottom out one row above it.
  decktext::drawFitted(canvas, labelX, baseline - 1, label, 1, kRight - labelX,
                       palette::kSoft, palette::kBackground);
}

// Center a line, or fit it to a slightly wider box when it is too long. The
// notices use the full title width ("正在连接 AgentDeck" is 220px at 24px), so
// this box keeps an 8px margin rather than the 12px used for body text.
constexpr int kCenterWidth = kWidth - 16;
constexpr int kCenterLeft = (kWidth - kCenterWidth) / 2;

void centered(Canvas& canvas, int baseline, const char* text, uint8_t scale, Color color) {
  if (decktext::measure(text) * scale <= kCenterWidth) {
    decktext::drawCentered(canvas, kWidth / 2, baseline, text, scale, color,
                           palette::kBackground);
  } else {
    decktext::drawFitted(canvas, kCenterLeft, baseline, text, scale, kCenterWidth, color,
                         palette::kBackground);
  }
}

void emptyState(Canvas& canvas, const char* title, const char* hint) {
  centered(canvas, kEmptyTitleBaseline, title, 2, palette::kText);
  centered(canvas, kEmptyHintBaseline, hint, 1, palette::kSoft);
}

// Page name on the left, the minute on the right, one rule under both.
void header(Canvas& canvas, Page page, const Clock& clock, bool stale) {
  decktext::draw(canvas, kMargin, kTitleBaseline, pageTitle(page), 2, palette::kText,
                 palette::kBackground);
  char time[8];
  snprintf(time, sizeof(time), "%02u:%02u", static_cast<unsigned>(clock.hour),
           static_cast<unsigned>(clock.minute));
  decktext::drawFittedRight(canvas, kRight, kClockBaseline, time, 1, 80,
                            stale ? palette::kFaint : palette::kSoft, palette::kBackground);
  canvas.fillRect(0, kHeaderRule, kWidth, 1, palette::kBorder);
}

// Rotation dots and the two hints: how long the feed has been quiet, and which
// screenful of a paged list is on screen. One rule above all of it. `pageCount`
// is the number of visible pages, so skipped empty pages have no dot.
void footer(Canvas& canvas, int pageCount, int pageIndex, uint8_t chunk, uint8_t chunks,
            uint32_t staleSeconds) {
  canvas.fillRect(0, kFooterRule, kWidth, 1, palette::kBorder);

  const int slots = pageCount > 1 ? pageCount : 0;
  const int dotsStart = slots > 0 ? (kWidth - slots * kDotSlot) / 2 : kRight;
  if (staleSeconds > 0) {
    char line[28];
    snprintf(line, sizeof(line), "连接中断 %us", static_cast<unsigned>(staleSeconds));
    decktext::drawFitted(canvas, kMargin, kFooterBaseline, line, 1, dotsStart - kMargin - 6,
                         palette::kError, palette::kBackground);
  }
  // A list longer than one chunk says which screenful is showing; the dots
  // stay centered on the panel.
  if (chunks > 1) {
    char line[12];
    snprintf(line, sizeof(line), "%u/%u", static_cast<unsigned>(chunk) + 1,
             static_cast<unsigned>(chunks));
    decktext::drawFittedRight(canvas, kRight, kFooterBaseline, line, 1, 48, palette::kFaint,
                              palette::kBackground);
  }
  for (int i = 0; i < slots; ++i) {
    const int x = dotsStart + i * kDotSlot + (kDotSlot - kDotSize) / 2;
    canvas.fillRect(x, kDotY, kDotSize, kDotSize,
                    i == pageIndex ? palette::kText : palette::kFaint);
  }
}

void drawOverview(Canvas& canvas, const DeckState& state) {
  const int total = state.working + state.approval + state.waiting + state.errorCount +
                    state.paused;
  heroCount(canvas, total, "进行中", 88);

  // Four status cells, each a black cell with a bright 1px outline, a bright
  // label and a large coloured count. White labels keep the 12px text readable
  // on the dim panel; colour is reserved for the counts.
  struct Tile {
    const char* label;
    uint16_t count;
    Color color;
  };
  const Tile tiles[4] = {
      {"执行中", state.working, palette::kWorking},
      {"待审批", state.approval, palette::kApproval},
      {"待输入", state.waiting, palette::kWaiting},
      {"异常", state.errorCount, palette::kError},
  };
  constexpr int kCellWidth = (kContent - 12) / 2;
  constexpr int kCellHeight = 30;

  // The progress row sits between the hero count and the status grid: the 24px
  // percentage needs its own band so it cannot overlap the cells below.
  decktext::draw(canvas, kMargin, 106, "任务进度", 1, palette::kSoft, palette::kBackground);
  char percent[8];
  snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(state.progress));
  decktext::drawFittedRight(canvas, kRight, 108, percent, 2, 64, palette::kText,
                            palette::kBackground);
  bar(canvas, kMargin, 112, kContent, state.progress, palette::kText);

  constexpr int kGridTop = 124;
  for (int i = 0; i < 4; ++i) {
    const int x = kMargin + (i % 2) * (kCellWidth + 12);
    const int y = kGridTop + (i / 2) * (kCellHeight + 4);
    const Tile& tile = tiles[i];
    canvas.fillRect(x, y, kCellWidth, kCellHeight, palette::kSurface);
    deck::outline(canvas, x, y, kCellWidth, kCellHeight, palette::kBorder);
    decktext::draw(canvas, x + 8, y + 18, tile.label, 1, palette::kText, palette::kSurface);
    char count[8];
    snprintf(count, sizeof(count), "%u", static_cast<unsigned>(tile.count));
    decktext::drawFittedRight(canvas, x + kCellWidth - 8, y + 26, count, 2, 50,
                              tile.count > 0 ? tile.color : palette::kFaint,
                              palette::kSurface);
  }

  // Totals that matter less than the counts above.
  char line[48];
  if (state.paused > 0) {
    snprintf(line, sizeof(line), "%s tok · 暂停 %u", state.tokens,
             static_cast<unsigned>(state.paused));
  } else {
    snprintf(line, sizeof(line), "%s tok", state.tokens);
  }
  decktext::drawFitted(canvas, kMargin, 206, line, 1, 140, palette::kFaint,
                       palette::kBackground);
  decktext::drawFittedRight(canvas, kRight, 206, state.cost, 1, 60, palette::kFaint,
                            palette::kBackground);
}

void drawProgress(Canvas& canvas, const DeckState& state, uint8_t chunk) {
  if (state.agentCount == 0) {
    emptyState(canvas, "没有进行中的会话", "等待下一次任务");
    return;
  }
  summary(canvas, state.agentCount, "个进行中");
  const int start = chunk * kFocusRows;
  const int remaining = state.agentCount - start;
  if (remaining <= 0) return;
  const int shown = remaining < kFocusRows ? remaining : kFocusRows;
  for (int row = 0; row < shown; ++row) {
    const deck::AgentView& agent = state.agents[start + row];
    const int y = 80 + row * 44;
    const Color tone = statusColor(agent.status);
    // Status lives in the percentage colour; the row itself has no coloured
    // strip, so nothing next to a progress bar can be mistaken for its fill.
    const int textX = kMargin;
    char percent[6];
    snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(agent.progress));
    decktext::drawFitted(canvas, textX, y + 17, agent.name, 1, kRight - textX - 62,
                         palette::kText, palette::kBackground);
    decktext::drawFittedRight(canvas, kRight, y + 20, percent, 2, 52, tone,
                              palette::kBackground);
    bar(canvas, textX, y + 25, kRight - textX, agent.progress, palette::kText);
  }
}

void drawTasks(Canvas& canvas, const DeckState& state, uint8_t chunk) {
  if (state.agentCount == 0) {
    emptyState(canvas, "没有进行中的任务", "等待会话开始");
    return;
  }
  summary(canvas, state.agentCount, "个进行中任务");
  const int start = chunk * kFocusRows;
  const int remaining = state.agentCount - start;
  if (remaining <= 0) return;
  const int shown = remaining < kFocusRows ? remaining : kFocusRows;
  for (int row = 0; row < shown; ++row) {
    const deck::AgentView& agent = state.agents[start + row];
    const int y = 80 + row * 42;
    const char* word = statusWord(agent.status);
    decktext::drawFitted(canvas, kMargin, y + 16, agent.name, 1,
                         kContent - decktext::measure(word) - 8, palette::kText,
                         palette::kBackground);
    decktext::drawFittedRight(canvas, kRight, y + 16, word, 1, 40,
                              statusColor(agent.status), palette::kBackground);
    const char* detail = agent.task[0] != '\0' ? agent.task : agent.project;
    decktext::drawFitted(canvas, kMargin, y + 33, detail, 1, kContent, palette::kSoft,
                         palette::kBackground);
    // Hairlines between rows only; the page has no other borders.
    if (row + 1 < shown) canvas.fillRect(kMargin, y + 41, kContent, 1, palette::kBorder);
  }
}

void formatCountdown(uint32_t remainingMs, char* out, size_t size) {
  const uint32_t seconds = remainingMs / 1000;
  if (seconds >= 86400) {
    snprintf(out, size, "%u天%u时", static_cast<unsigned>(seconds / 86400),
             static_cast<unsigned>((seconds % 86400) / 3600));
    return;
  }
  snprintf(out, size, "%02u:%02u:%02u", static_cast<unsigned>(seconds / 3600),
           static_cast<unsigned>((seconds / 60) % 60), static_cast<unsigned>(seconds % 60));
}

// A short reset time for a merged row, where two of them share one 12px line:
// minutes under an hour, H:MM under a day, days/hours above. False when the
// window has already reset or the feed gave no reset time.
bool formatShortReset(int32_t remainingMs, char* out, size_t size) {
  if (remainingMs <= 0) return false;
  const uint32_t seconds = static_cast<uint32_t>(remainingMs) / 1000;
  if (seconds >= 86400) {
    // Days are enough for the weekly window; dropping the hours keeps the
    // account name readable on the same line as both reset times.
    snprintf(out, size, "%u天", static_cast<unsigned>(seconds / 86400));
    return true;
  }
  if (seconds >= 3600) {
    snprintf(out, size, "%u:%02u", static_cast<unsigned>(seconds / 3600),
             static_cast<unsigned>((seconds / 60) % 60));
    return true;
  }
  snprintf(out, size, "%u分", static_cast<unsigned>((seconds + 59) / 60));
  return true;
}

// A merged quota row: the five-hour window on the left and the weekly one on
// the right, each a small window label and a 24px share, with a 4px bar under
// it. The account label and both reset times share the 12px line above them.
void drawMergedQuota(Canvas& canvas, const deck::QuotaView& quota, int y, uint32_t nowMs) {
  char reset[44] = "";
  char fiveReset[16] = "";
  char weekReset[16] = "";
  const bool hasFiveReset =
      quota.resetsAt != 0 &&
      formatShortReset(static_cast<int32_t>(quota.resetsAt - nowMs), fiveReset, sizeof(fiveReset));
  const bool hasWeekReset =
      quota.resetsAt2 != 0 &&
      formatShortReset(static_cast<int32_t>(quota.resetsAt2 - nowMs), weekReset, sizeof(weekReset));
  if (hasFiveReset && hasWeekReset) {
    snprintf(reset, sizeof(reset), "5h %s · 周 %s", fiveReset, weekReset);
  } else if (hasFiveReset) {
    snprintf(reset, sizeof(reset), "5h %s", fiveReset);
  } else if (hasWeekReset) {
    snprintf(reset, sizeof(reset), "周 %s", weekReset);
  }
  const int resetWidth = reset[0] != '\0' ? decktext::measure(reset) : 0;
  const int labelRoom = resetWidth > 0 ? kRight - kMargin - resetWidth - 10 : kContent;
  decktext::drawFitted(canvas, kMargin, y + 10, quota.label, 1, labelRoom, palette::kSoft,
                       palette::kBackground);
  if (resetWidth > 0) {
    decktext::drawFittedRight(canvas, kRight, y + 10, reset, 1, 130, palette::kFaint,
                              palette::kBackground);
  }
  struct Column {
    const char* window;
    const char* value;
    uint8_t remaining;
    bool hasBar;
    int x;
    int w;
  };
  // Two equal columns on the page margins with a 12px gutter between the bars:
  // 12..114 for the five-hour window and 126..228 for the weekly one, so the
  // right column's value lines up with the other rows' values.
  const Column columns[2] = {
      {"5h", quota.value, quota.remaining, quota.hasBar, kMargin, 102},
      {"周", quota.value2, quota.remaining2, quota.hasBar2, 126, 102},
  };
  for (const Column& column : columns) {
    decktext::draw(canvas, column.x, y + 31, column.window, 1, palette::kSoft,
                   palette::kBackground);
    const Color tone = quotaColor(column.remaining);
    decktext::drawFittedRight(canvas, column.x + column.w, y + 34, column.value, 2, column.w,
                              tone, palette::kBackground);
    if (column.hasBar) {
      bar(canvas, column.x, y + 36, column.w, column.remaining, tone, 4);
    }
  }
}

void drawBalance(Canvas& canvas, const DeckState& state, uint8_t chunk, uint32_t nowMs) {
  if (state.quotaCount == 0) {
    emptyState(canvas, "没有余额或额度数据", "在 AgentDeck 里添加账号");
    return;
  }
  summary(canvas, state.quotaCount, "项余额/额度");
  const int start = chunk * kFocusRows;
  const int remaining = state.quotaCount - start;
  if (remaining <= 0) return;
  const int shown = remaining < kFocusRows ? remaining : kFocusRows;
  constexpr int kValueWidth = 132;
  for (int row = 0; row < shown; ++row) {
    const deck::QuotaView& quota = state.quota[start + row];
    const int y = 80 + row * 42;
    // A row that carries both windows is drawn merged; the single rows below
    // keep the layout a money balance or a lone percentage has always had.
    if (quota.paired) {
      drawMergedQuota(canvas, quota, y, nowMs);
      continue;
    }
    // A percentage quota turns from green to red as its window empties. Money
    // balances are not percentages, so they keep the level colour and white.
    const Color tone = quota.hasBar ? quotaColor(quota.remaining)
                                    : (quota.level > 0 ? levelColor(quota.level) : palette::kText);
    // A warning is the value colour, not a strip beside the bar; a coloured
    // strip next to a progress bar reads as part of the bar on this panel.
    const int textX = kMargin;
    const int valueWidth = decktext::measure(quota.value) * 2;
    const int valueRoom = valueWidth < kValueWidth ? valueWidth : kValueWidth;
    decktext::drawFitted(canvas, textX, y + 20, quota.label, 1,
                         kRight - textX - valueRoom - 10, palette::kSoft, palette::kBackground);
    decktext::drawFittedRight(canvas, kRight, y + 21, quota.value, 2, kValueWidth, tone,
                              palette::kBackground);
    if (quota.hasBar) {
      bar(canvas, textX, y + 25, 146, quota.remaining, tone);
      // A reset time of zero means the feed did not send one; the subtraction
      // would wrap and print a countdown that is not real.
      if (quota.resetsAt != 0) {
        const int32_t remainingMs = static_cast<int32_t>(quota.resetsAt - nowMs);
        if (remainingMs > 0) {
          char countdown[12];
          formatCountdown(static_cast<uint32_t>(remainingMs), countdown, sizeof(countdown));
          decktext::drawFittedRight(canvas, kRight, y + 32, countdown, 1, 60, palette::kFaint,
                                    palette::kBackground);
        }
      }
    }
  }
}

void formatAge(uint32_t seconds, char* out, size_t size) {
  if (seconds < 60) {
    snprintf(out, size, "%us", static_cast<unsigned>(seconds));
  } else if (seconds < 3600) {
    snprintf(out, size, "%u 分钟", static_cast<unsigned>(seconds / 60));
  } else {
    snprintf(out, size, "%u 小时", static_cast<unsigned>(seconds / 3600));
  }
}

// Where the first line of an approval command ends. The text can mix Latin
// words with long CJK runs: a space is only worth breaking at when it sits at
// the end of the line, otherwise the line would be half empty and the rest
// squeezed into the ellipsized second line.
const char* commandLineEnd(const char* text, int maxWidth) {
  const char* cursor = text;
  const char* filled = text;
  const char* spaced = nullptr;
  int width = 0;
  int spacedWidth = 0;
  char glyph[5];
  while (*cursor != '\0') {
    const char* next = cursor;
    const uint32_t cp = decktext::nextChar(&next);
    const size_t bytes = static_cast<size_t>(next - cursor);
    if (bytes >= sizeof(glyph)) break;
    memcpy(glyph, cursor, bytes);
    glyph[bytes] = '\0';
    const int advance = decktext::measure(glyph);
    if (width + advance > maxWidth) break;
    width += advance;
    cursor = next;
    filled = cursor;
    if (cp == ' ' && cursor != text) {
      spaced = cursor;
      spacedWidth = width;
    }
  }
  if (spaced != nullptr && width - spacedWidth <= 24) return spaced;
  return filled;
}

void drawApprovals(Canvas& canvas, const DeckState& state, uint8_t chunk, uint32_t nowSeconds) {
  const int count = state.approval;
  if (count == 0 && state.approvalCount == 0) {
    emptyState(canvas, "没有待审批的请求", "一切正常");
    return;
  }
  heroCount(canvas, count, "项等待审批", 80);
  const int start = chunk * kApprovalRows;
  const int remaining = state.approvalCount - start;
  if (remaining <= 0) return;
  const int shown = remaining < kApprovalRows ? remaining : kApprovalRows;
  for (int row = 0; row < shown; ++row) {
    const deck::ApprovalView& approval = state.approvals[start + row];
    const int y = 86 + row * 64;
    const Color risk = levelColor(approval.risk);
    constexpr int kCardHeight = 58;
    // A black card with a thin outline, so it stays a card on a black page
    // without lifting the background the way a filled surface would.
    canvas.fillRect(kMargin, y, kContent, kCardHeight, palette::kSurface);
    deck::outline(canvas, kMargin, y, kContent, kCardHeight, palette::kBorder);
    canvas.fillRect(kMargin, y, 3, kCardHeight, risk);
    const int innerLeft = kMargin + 12;
    const int innerRight = kRight - 10;
    // Tool and risk share the first line.
    const char* badge = riskWord(approval.risk);
    decktext::drawFitted(canvas, innerLeft, y + 12, approval.tool, 1,
                         innerRight - innerLeft - decktext::measure(badge) - 10,
                         palette::kText, palette::kSurface);
    decktext::drawFittedRight(canvas, innerRight, y + 12, badge, 1, 60, risk,
                              palette::kSurface);
    // The command gets two 12px lines; the second ends in an ellipsis when
    // more follows.
    const int commandWidth = innerRight - innerLeft;
    const char* rest = approval.command;
    if (rest[0] != '\0') {
      const char* end = commandLineEnd(rest, commandWidth);
      decktext::drawSpan(canvas, innerLeft, y + 25, rest, end, 1, palette::kSoft,
                         palette::kSurface);
      while (*end == ' ') ++end;
      if (*end != '\0') {
        decktext::drawFitted(canvas, innerLeft, y + 38, end, 1, commandWidth, palette::kSoft,
                             palette::kSurface);
      }
    }
    char age[20];
    formatAge(nowSeconds > approval.createdAt ? nowSeconds - approval.createdAt : 0, age,
              sizeof(age));
    char meta[100];
    snprintf(meta, sizeof(meta), "等待 %s · %s", age, approval.project);
    decktext::drawFitted(canvas, innerLeft, y + 51, meta, 1, commandWidth, palette::kFaint,
                         palette::kSurface);
  }
}

// The WMO 4677 condition code as the one or two characters the clock shows.
const char* weatherWord(uint8_t code) {
  switch (code) {
    case 0:
      return "晴";
    case 1:
    case 2:
      return "多云";
    case 3:
      return "阴";
    case 45:
    case 48:
      return "雾";
    case 51:
    case 53:
    case 55:
      return "毛毛雨";
    case 56:
    case 57:
    case 66:
    case 67:
      return "冻雨";
    case 61:
      return "小雨";
    case 63:
      return "中雨";
    case 65:
      return "大雨";
    case 71:
    case 73:
    case 75:
      return "雪";
    case 77:
      return "米雪";
    case 80:
    case 81:
    case 82:
      return "阵雨";
    case 85:
    case 86:
      return "阵雪";
    case 95:
      return "雷雨";
    case 96:
    case 99:
      return "雷暴";
    default:
      return "未知";
  }
}

// City, condition and temperature on one 24px line. A city too long for the
// panel is ellipsized so the condition and the temperature still show.
void weatherLine(Canvas& canvas, int baseline, const deck::WeatherView& weather) {
  char detail[40];
  snprintf(detail, sizeof(detail), "%s %d°", weatherWord(weather.code),
           static_cast<int>(weather.tempC));
  constexpr uint8_t kScale = 2;
  const int gap = decktext::measure(" ") * kScale;
  const int detailWidth = decktext::measure(detail) * kScale;
  const int cityWidth = decktext::measure(weather.city) * kScale;
  const int centeredRoom = kCenterWidth - detailWidth - gap;
  if (cityWidth <= centeredRoom) {
    const int x = (kWidth - (cityWidth + gap + detailWidth)) / 2;
    decktext::draw(canvas, x, baseline, weather.city, kScale, palette::kSoft,
                   palette::kBackground);
    decktext::draw(canvas, x + cityWidth + gap, baseline, detail, kScale, palette::kText,
                   palette::kBackground);
    return;
  }
  const int room = kContent - detailWidth - gap;
  const int pen = decktext::drawFitted(canvas, kMargin, baseline, weather.city, kScale, room,
                                       palette::kSoft, palette::kBackground);
  decktext::draw(canvas, pen + gap, baseline, detail, kScale, palette::kText,
                 palette::kBackground);
}

void drawClock(Canvas& canvas, const DeckState& state, const Clock& clock) {
  char time[8];
  snprintf(time, sizeof(time), "%02u:%02u", static_cast<unsigned>(clock.hour),
           static_cast<unsigned>(clock.minute));
  const int timeWidth = decktext::measure(time) * 5;
  decktext::draw(canvas, (kWidth - timeWidth) / 2, 110, time, 5, palette::kText,
                 palette::kBackground);

  static const char* const kWeekdays[7] = {"周一", "周二", "周三", "周四",
                                           "周五", "周六", "周日"};
  char date[40];
  snprintf(date, sizeof(date), "%u月%u日 %s", static_cast<unsigned>(clock.month),
           static_cast<unsigned>(clock.day), kWeekdays[clock.weekday % 7]);
  centered(canvas, 150, date, 2, palette::kSoft);

  // Weather has its own quiet 24px line under the date. Without it the summary
  // moves up into that band, so the page stays balanced either way.
  int summaryBaseline = 182;
  if (state.weather.valid && state.weather.city[0] != '\0') {
    weatherLine(canvas, 176, state.weather);
    summaryBaseline = 200;
  }

  // One quiet line summarizes the deck; no seconds, no ring, no motion.
  char line[96] = "";
  const int active = state.working + state.approval + state.waiting + state.errorCount;
  if (active == 0) {
    snprintf(line, sizeof(line), "全部空闲");
  } else {
    const struct {
      const char* label;
      uint16_t count;
    } parts[4] = {
        {"执行", state.working},
        {"审批", state.approval},
        {"输入", state.waiting},
        {"异常", state.errorCount},
    };
    size_t used = 0;
    for (const auto& part : parts) {
      if (part.count == 0 || used >= sizeof(line)) continue;
      const int written = snprintf(line + used, sizeof(line) - used, "%s%s %u",
                                   used ? " · " : "", part.label,
                                   static_cast<unsigned>(part.count));
      if (written < 0) break;
      used += static_cast<size_t>(written);
    }
  }
  centered(canvas, summaryBaseline, line, 1, palette::kSoft);
}

}  // namespace

deck::Color quotaColor(uint8_t remaining) {
  if (remaining >= 50) return palette::kWorking;
  if (remaining >= 20) return palette::kWaiting;
  if (remaining >= 5) return palette::kApproval;
  return palette::kError;
}

Clock clockFromEpoch(uint32_t localSeconds) {
  const uint32_t days = localSeconds / 86400;
  const uint32_t seconds = localSeconds % 86400;
  // Days since 1970-01-01 to a calendar date, after Howard Hinnant's
  // civil_from_days.
  const int32_t z = static_cast<int32_t>(days) + 719468;
  const int32_t era = (z >= 0 ? z : z - 146096) / 146097;
  const uint32_t dayOfEra = static_cast<uint32_t>(z - era * 146097);
  const uint32_t yearOfEra =
      (dayOfEra - dayOfEra / 1460 + dayOfEra / 36524 - dayOfEra / 146096) / 365;
  const int32_t year = static_cast<int32_t>(yearOfEra) + era * 400;
  const uint32_t dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100);
  const uint32_t monthPattern = (5 * dayOfYear + 2) / 153;
  const uint32_t day = dayOfYear - (153 * monthPattern + 2) / 5 + 1;
  const uint32_t month = monthPattern < 10 ? monthPattern + 3 : monthPattern - 9;
  Clock clock;
  clock.year = static_cast<uint16_t>(year + (month <= 2 ? 1 : 0));
  clock.month = static_cast<uint8_t>(month);
  clock.day = static_cast<uint8_t>(day);
  // 1970-01-01 was a Thursday, three days after the Monday this counts from.
  clock.weekday = static_cast<uint8_t>((days + 3) % 7);
  clock.hour = static_cast<uint8_t>(seconds / 3600);
  clock.minute = static_cast<uint8_t>((seconds / 60) % 60);
  clock.second = static_cast<uint8_t>(seconds % 60);
  return clock;
}

void drawFrame(Canvas& canvas, const DeckState& state, Page page, uint8_t chunk,
               uint32_t utcSeconds, uint32_t staleSeconds) {
  canvas.fillRect(0, 0, kWidth, kHeight, palette::kBackground);
  const int64_t local = static_cast<int64_t>(utcSeconds) + state.tzMinutes * 60;
  const Clock clock = clockFromEpoch(static_cast<uint32_t>(local < 0 ? 0 : local));
  uint8_t visible[deck::kMaxPages];
  const uint8_t visibleCount = deck::visiblePages(state, visible, deck::kMaxPages);
  int pageIndex = 0;
  for (uint8_t i = 0; i < visibleCount; ++i) {
    if (state.pages[visible[i]] == page) pageIndex = i;
  }
  // The rotation works the chunk out from the same counts, but data can shrink
  // between polls; the first chunk is a safe place to land if it did.
  const uint8_t chunks = deck::chunkCount(state, page);
  if (chunk >= chunks) chunk = chunks - 1;
  switch (page) {
    case Page::Progress:
      drawProgress(canvas, state, chunk);
      break;
    case Page::Balance:
      drawBalance(canvas, state, chunk, utcSeconds * 1000);
      break;
    case Page::Tasks:
      drawTasks(canvas, state, chunk);
      break;
    case Page::Approvals:
      drawApprovals(canvas, state, chunk, utcSeconds);
      break;
    case Page::Clock:
      drawClock(canvas, state, clock);
      break;
    case Page::Overview:
      drawOverview(canvas, state);
      break;
  }
  header(canvas, page, clock, staleSeconds > 0);
  footer(canvas, visibleCount, pageIndex, chunk, chunks, staleSeconds);
}

void drawNotice(Canvas& canvas, const char* title, const char* const* lines, Color tone) {
  canvas.fillRect(0, 0, kWidth, kHeight, palette::kBackground);
  int count = 0;
  while (count < 4 && lines[count] != nullptr) ++count;
  // The one line that carries the tone is the address the user has to open, or
  // else the last line: the next step. A row of hints all in colour would read
  // as noise, which is what this rewrite is undoing.
  int hint = count - 1;
  for (int i = 0; i < count; ++i) {
    if (strstr(lines[i], "http://") != nullptr || strstr(lines[i], "192.168.") != nullptr) {
      hint = i;
    }
  }
  // Rows the type occupies above each baseline: 20 for the 24px title, 10 for
  // a 12px line. Center the whole block so one-line and four-line notices sit
  // on the same optical axis.
  constexpr int kTitleRows = 20;
  constexpr int kLineRows = 10;
  constexpr int kLineLead = 20;
  constexpr int kTitleGap = 16;
  int blockRows = kTitleRows;
  if (count > 0) blockRows += kTitleGap + kLineRows + (count - 1) * kLineLead;
  const int top = (kHeight - blockRows) / 2;
  const int titleBaseline = top + kTitleRows;
  centered(canvas, titleBaseline, title, 2, palette::kText);
  int baseline = titleBaseline + kTitleGap + kLineRows;
  for (int i = 0; i < count; ++i) {
    centered(canvas, baseline, lines[i], 1, i == hint ? tone : palette::kSoft);
    baseline += kLineLead;
  }
}

}  // namespace pages
