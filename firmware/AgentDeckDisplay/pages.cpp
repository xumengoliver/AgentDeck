#include "pages.h"

#include <stdio.h>
#include <string.h>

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

// At most three rows per page; the footer counts what does not fit.
constexpr int kFocusRows = 3;
constexpr int kApprovalCards = 2;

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

// A flat progress bar: a track and a bright fill, no gradient or highlight.
void bar(Canvas& canvas, int x, int y, int w, uint8_t percent) {
  canvas.fillRect(x, y, w, kBarHeight, palette::kTrack);
  const int capped = percent > kBarMaxPercent ? kBarMaxPercent : percent;
  const int fill = w * capped / kBarMaxPercent;
  if (fill > 0) canvas.fillRect(x, y, fill, kBarHeight, palette::kText);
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

// Rotation dots and the two hints: how long the feed has been quiet, and how
// many rows the page could not show. One rule above all of it.
void footer(Canvas& canvas, const DeckState& state, int pageIndex, int hidden,
            uint32_t staleSeconds) {
  canvas.fillRect(0, kFooterRule, kWidth, 1, palette::kBorder);

  const int slots = state.pageCount > 1 ? state.pageCount : 0;
  const int dotsStart = slots > 0 ? (kWidth - slots * kDotSlot) / 2 : kRight;
  if (staleSeconds > 0) {
    char line[28];
    snprintf(line, sizeof(line), "连接中断 %us", static_cast<unsigned>(staleSeconds));
    decktext::drawFitted(canvas, kMargin, kFooterBaseline, line, 1, dotsStart - kMargin - 6,
                         palette::kError, palette::kBackground);
  }
  if (hidden > 0) {
    char line[12];
    snprintf(line, sizeof(line), "+%d", hidden);
    decktext::drawFittedRight(canvas, kRight, kFooterBaseline, line, 1, 40, palette::kSoft,
                              palette::kBackground);
  }
  for (int i = 0; i < slots; ++i) {
    const int x = dotsStart + i * kDotSlot + (kDotSlot - kDotSize) / 2;
    canvas.fillRect(x, kDotY, kDotSize, kDotSize,
                    i == pageIndex ? palette::kText : palette::kFaint);
  }
}

int drawOverview(Canvas& canvas, const DeckState& state) {
  const int total = state.working + state.approval + state.waiting + state.errorCount +
                    state.paused;
  heroCount(canvas, total, "进行中", 88);

  // A 2x2 grid of the four statuses, each cell a flat surface tone with the
  // label low and the count high. The count is the only colour in the cell.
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
  constexpr int kCellHeight = 24;
  for (int i = 0; i < 4; ++i) {
    const int x = kMargin + (i % 2) * (kCellWidth + 12);
    const int y = 96 + (i / 2) * (kCellHeight + 4);
    const Tile& tile = tiles[i];
    canvas.fillRect(x, y, kCellWidth, kCellHeight, palette::kSurface);
    decktext::draw(canvas, x + 10, y + 16, tile.label, 1, palette::kSoft, palette::kSurface);
    char count[8];
    snprintf(count, sizeof(count), "%u", static_cast<unsigned>(tile.count));
    decktext::drawFittedRight(canvas, x + kCellWidth - 10, y + 19, count, 2, 44,
                              tile.count > 0 ? tile.color : palette::kFaint,
                              palette::kSurface);
  }

  // One progress row, then the totals that matter less than the counts above.
  decktext::draw(canvas, kMargin, 168, "任务进度", 1, palette::kSoft, palette::kBackground);
  char percent[8];
  snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(state.progress));
  decktext::drawFittedRight(canvas, kRight, 170, percent, 2, 64, palette::kText,
                            palette::kBackground);
  bar(canvas, kMargin, 178, kContent, state.progress);

  char line[48];
  if (state.paused > 0) {
    snprintf(line, sizeof(line), "%s tok · 暂停 %u", state.tokens,
             static_cast<unsigned>(state.paused));
  } else {
    snprintf(line, sizeof(line), "%s tok", state.tokens);
  }
  decktext::drawFitted(canvas, kMargin, 202, line, 1, 140, palette::kFaint,
                       palette::kBackground);
  decktext::drawFittedRight(canvas, kRight, 202, state.cost, 1, 60, palette::kFaint,
                            palette::kBackground);
  return 0;
}

int drawProgress(Canvas& canvas, const DeckState& state) {
  if (state.agentCount == 0) {
    emptyState(canvas, "没有进行中的会话", "等待下一次任务");
    return 0;
  }
  summary(canvas, state.agentCount, "个进行中");
  const int shown = state.agentCount < kFocusRows ? state.agentCount : kFocusRows;
  for (int i = 0; i < shown; ++i) {
    const deck::AgentView& agent = state.agents[i];
    const int y = 80 + i * 44;
    const Color tone = statusColor(agent.status);
    // Status is a 3px bar and the percent value; the name stays white and the
    // bar itself stays neutral. The bar covers the same rows as the name and
    // the progress track so the row reads as one block.
    canvas.fillRect(kMargin, y + 5, 3, 26, tone);
    const int textX = kMargin + 9;
    char percent[6];
    snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(agent.progress));
    decktext::drawFitted(canvas, textX, y + 17, agent.name, 1, kRight - textX - 62,
                         palette::kText, palette::kBackground);
    decktext::drawFittedRight(canvas, kRight, y + 20, percent, 2, 52, tone,
                              palette::kBackground);
    bar(canvas, textX, y + 25, kRight - textX, agent.progress);
  }
  return state.agentCount - shown;
}

int drawTasks(Canvas& canvas, const DeckState& state) {
  if (state.agentCount == 0) {
    emptyState(canvas, "没有进行中的任务", "等待会话开始");
    return 0;
  }
  summary(canvas, state.agentCount, "个进行中任务");
  const int shown = state.agentCount < kFocusRows ? state.agentCount : kFocusRows;
  for (int i = 0; i < shown; ++i) {
    const deck::AgentView& agent = state.agents[i];
    const int y = 80 + i * 42;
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
    if (i + 1 < shown) canvas.fillRect(kMargin, y + 41, kContent, 1, palette::kBorder);
  }
  return state.agentCount - shown;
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

int drawBalance(Canvas& canvas, const DeckState& state, uint32_t nowMs) {
  if (state.quotaCount == 0) {
    emptyState(canvas, "没有余额或额度数据", "在 AgentDeck 里添加账号");
    return 0;
  }
  summary(canvas, state.quotaCount, "项余额/额度");
  const int shown = state.quotaCount < kFocusRows ? state.quotaCount : kFocusRows;
  constexpr int kValueWidth = 132;
  for (int i = 0; i < shown; ++i) {
    const deck::QuotaView& quota = state.quota[i];
    const int y = 80 + i * 42;
    const bool warn = quota.level > 0;
    const Color tone = levelColor(quota.level);
    // A warning is the value colour plus a 3px bar, not a moving background.
    if (warn) canvas.fillRect(kMargin, y + 5, 3, 26, tone);
    const int textX = kMargin + 9;
    const int valueWidth = decktext::measure(quota.value) * 2;
    const int valueRoom = valueWidth < kValueWidth ? valueWidth : kValueWidth;
    decktext::drawFitted(canvas, textX, y + 20, quota.label, 1,
                         kRight - textX - valueRoom - 10, palette::kSoft, palette::kBackground);
    decktext::drawFittedRight(canvas, kRight, y + 21, quota.value, 2, kValueWidth,
                              warn ? tone : palette::kText, palette::kBackground);
    if (quota.hasBar) {
      bar(canvas, textX, y + 25, 146, quota.used);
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
  return state.quotaCount - shown;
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

int drawApprovals(Canvas& canvas, const DeckState& state, uint32_t nowSeconds) {
  const int count = state.approval;
  if (count == 0 && state.approvalCount == 0) {
    emptyState(canvas, "没有待审批的请求", "一切正常");
    return 0;
  }
  heroCount(canvas, count, "项等待审批", 80);
  const int shown = state.approvalCount < kApprovalCards ? state.approvalCount : kApprovalCards;
  for (int i = 0; i < shown; ++i) {
    const deck::ApprovalView& approval = state.approvals[i];
    const int y = 86 + i * 64;
    const Color risk = levelColor(approval.risk);
    constexpr int kCardHeight = 58;
    canvas.fillRect(kMargin, y, kContent, kCardHeight, palette::kSurface);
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
  return count - shown;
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
  centered(canvas, 182, line, 1, palette::kSoft);
}

}  // namespace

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

void drawFrame(Canvas& canvas, const DeckState& state, Page page, uint32_t utcSeconds,
               uint32_t staleSeconds) {
  canvas.fillRect(0, 0, kWidth, kHeight, palette::kBackground);
  const int64_t local = static_cast<int64_t>(utcSeconds) + state.tzMinutes * 60;
  const Clock clock = clockFromEpoch(static_cast<uint32_t>(local < 0 ? 0 : local));
  int pageIndex = 0;
  for (int i = 0; i < state.pageCount; ++i) {
    if (state.pages[i] == page) pageIndex = i;
  }
  int hidden = 0;
  switch (page) {
    case Page::Progress:
      hidden = drawProgress(canvas, state);
      break;
    case Page::Balance:
      hidden = drawBalance(canvas, state, utcSeconds * 1000);
      break;
    case Page::Tasks:
      hidden = drawTasks(canvas, state);
      break;
    case Page::Approvals:
      hidden = drawApprovals(canvas, state, utcSeconds);
      break;
    case Page::Clock:
      drawClock(canvas, state, clock);
      break;
    case Page::Overview:
      drawOverview(canvas, state);
      break;
  }
  header(canvas, page, clock, staleSeconds > 0);
  footer(canvas, state, pageIndex, hidden, staleSeconds);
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
