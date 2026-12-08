#include "pages.h"

#include <stdio.h>

#include "text.h"

namespace pages {

namespace {

using deck::Canvas;
using deck::Color;
using deck::DeckState;
using deck::Page;

// The panel is 240x240. A header carries the page name and the clock, a
// footer carries the position in the rotation, and the body sits between.
constexpr int kWidth = 240;
constexpr int kHeight = 240;
constexpr int kMargin = 8;
constexpr int kRight = kWidth - kMargin;
constexpr int kHeaderHeight = 28;
constexpr int kBodyTop = 36;

// How many rows each list page shows; what does not fit is counted in the
// footer.
constexpr int kProgressRows = 7;
constexpr int kTaskRows = 6;
constexpr int kQuotaRows = 7;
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
    default:
      return palette::kPaused;
  }
}

const char* statusLabel(deck::Status status) {
  switch (status) {
    case deck::Status::Working:
      return "执行中";
    case deck::Status::Approval:
      return "等待审批";
    case deck::Status::Waiting:
      return "等待输入";
    case deck::Status::Error:
      return "出现异常";
    default:
      return "已暂停";
  }
}

Color levelColor(uint8_t level) {
  if (level >= 2) return palette::kError;
  if (level == 1) return palette::kApproval;
  return palette::kSoft;
}

void bar(Canvas& canvas, int x, int y, int w, int h, uint8_t percent, Color color) {
  canvas.fillRect(x, y, w, h, palette::kTrack);
  const int fill = w * percent / 100;
  if (fill > 0) canvas.fillRect(x, y, fill, h, color);
}

void drawEmpty(Canvas& canvas, const char* message) {
  decktext::drawCentered(canvas, kWidth / 2, 126, message, 1, palette::kSoft,
                         palette::kBackground);
}

void drawHeader(Canvas& canvas, Page page, const Clock& clock, bool stale) {
  const char* titles[6] = {"总览", "进度", "余额", "任务", "审批", "时钟"};
  decktext::draw(canvas, kMargin, 21, titles[static_cast<int>(page)], 2, palette::kText,
                 palette::kBackground);
  char time[6];
  snprintf(time, sizeof(time), "%02u:%02u", clock.hour, clock.minute);
  const int timeWidth = decktext::measure(time);
  decktext::draw(canvas, kRight - timeWidth, 19, time, 1,
                 stale ? palette::kFaint : palette::kText, palette::kBackground);
  // Lit green while the feed answers, red while it does not.
  canvas.fillRect(kRight - timeWidth - 15, 12, 5, 5,
                  stale ? palette::kError : palette::kWorking);
  canvas.fillRect(0, kHeaderHeight - 1, kWidth, 1, palette::kBorder);
}

void drawFooter(Canvas& canvas, const DeckState& state, int pageIndex, int hidden,
                uint32_t staleSeconds) {
  if (staleSeconds > 0) {
    char line[32];
    snprintf(line, sizeof(line), "连接中断 %us", static_cast<unsigned>(staleSeconds));
    decktext::draw(canvas, kMargin, 237, line, 1, palette::kError, palette::kBackground);
  }
  if (hidden > 0) {
    char line[16];
    snprintf(line, sizeof(line), "+%d", hidden);
    decktext::draw(canvas, kRight - decktext::measure(line), 237, line, 1, palette::kSoft,
                   palette::kBackground);
  }
  // One dot per page in the rotation; the page on screen is the wide one.
  if (state.pageCount > 1) {
    constexpr int kSlot = 9;
    const int start = (kWidth - state.pageCount * kSlot) / 2;
    for (int i = 0; i < state.pageCount; ++i) {
      const bool active = i == pageIndex;
      const int w = active ? 5 : 3;
      canvas.fillRect(start + i * kSlot + (kSlot - w) / 2, 233, w, 3,
                      active ? palette::kAccent : palette::kBorder);
    }
  }
}

void drawOverview(Canvas& canvas, const DeckState& state) {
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
  char number[8];
  for (int i = 0; i < 4; ++i) {
    const int x = kMargin + (i % 2) * 114;
    const int y = kBodyTop + (i / 2) * 66;
    const Tile& tile = tiles[i];
    canvas.fillRect(x, y, 110, 62, palette::kPanel);
    // A tile only lights up when something needs attention.
    if (tile.count > 0) deck::outline(canvas, x, y, 110, 62, tile.color);
    snprintf(number, sizeof(number), "%u", static_cast<unsigned>(tile.count));
    decktext::draw(canvas, x + 8, y + 36, number, 3, tile.count > 0 ? tile.color : palette::kFaint,
                   palette::kPanel);
    decktext::draw(canvas, x + 8, y + 54, tile.label, 1, palette::kSoft, palette::kPanel);
  }

  decktext::draw(canvas, kMargin, 180, "任务进度", 1, palette::kSoft, palette::kBackground);
  char percent[8];
  snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(state.progress));
  decktext::draw(canvas, kRight - decktext::measure(percent), 180, percent, 1, palette::kText,
                 palette::kBackground);
  bar(canvas, kMargin, 187, 224, 8, state.progress, palette::kAccent);

  char line[48];
  if (state.paused > 0) {
    snprintf(line, sizeof(line), "暂停 %u · %s tok", static_cast<unsigned>(state.paused),
             state.tokens);
  } else {
    snprintf(line, sizeof(line), "%s tok", state.tokens);
  }
  decktext::draw(canvas, kMargin, 214, line, 1, palette::kFaint, palette::kBackground);
  decktext::draw(canvas, kRight - decktext::measure(state.cost), 214, state.cost, 1,
                 palette::kFaint, palette::kBackground);
}

int drawProgress(Canvas& canvas, const DeckState& state) {
  if (state.agentCount == 0) {
    drawEmpty(canvas, "没有进行中的会话");
    return 0;
  }
  const int shown = state.agentCount < kProgressRows ? state.agentCount : kProgressRows;
  for (int i = 0; i < shown; ++i) {
    const deck::AgentView& agent = state.agents[i];
    const int y = kBodyTop + i * 28;
    const Color tone = statusColor(agent.status);
    canvas.fillRect(kMargin, y + 6, 5, 5, tone);
    decktext::drawFitted(canvas, 20, y + 11, agent.name, 1, 160, palette::kText,
                         palette::kBackground);
    char percent[6];
    snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(agent.progress));
    decktext::drawFittedRight(canvas, kRight, y + 11, percent, 1, 40, palette::kSoft,
                              palette::kBackground);
    bar(canvas, 20, y + 17, 212, 5, agent.progress, tone);
  }
  return state.agentCount - shown;
}

int drawTasks(Canvas& canvas, const DeckState& state) {
  if (state.agentCount == 0) {
    drawEmpty(canvas, "没有进行中的任务");
    return 0;
  }
  const int shown = state.agentCount < kTaskRows ? state.agentCount : kTaskRows;
  for (int i = 0; i < shown; ++i) {
    const deck::AgentView& agent = state.agents[i];
    const int y = kBodyTop + i * 32;
    canvas.fillRect(kMargin, y + 6, 5, 5, statusColor(agent.status));
    // Subagents are indented a step further than their parent session.
    const int textX = agent.subagent ? 32 : 20;
    const int width = kRight - textX;
    decktext::drawFitted(canvas, textX, y + 12, agent.name, 1, width, palette::kText,
                         palette::kBackground);
    // Fall back to the status when a session has no current task to show.
    const char* detail = agent.task[0] != '\0' ? agent.task : statusLabel(agent.status);
    decktext::drawFitted(canvas, textX, y + 27, detail, 1, width, palette::kSoft,
                         palette::kBackground);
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
    drawEmpty(canvas, "没有余额或额度数据");
    return 0;
  }
  const int shown = state.quotaCount < kQuotaRows ? state.quotaCount : kQuotaRows;
  for (int i = 0; i < shown; ++i) {
    const deck::QuotaView& quota = state.quota[i];
    const int y = kBodyTop + i * 28;
    // The value keeps its width and the label takes the rest of the row, but a
    // long value is cut so the label keeps a fair share.
    constexpr int kMaxValueWidth = 136;
    const int valueWidth = decktext::measure(quota.value);
    const int kept = valueWidth < kMaxValueWidth ? valueWidth : kMaxValueWidth;
    const int labelWidth = kRight - kMargin - kept - 8;
    decktext::drawFitted(canvas, kMargin, y + 11, quota.label, 1, labelWidth, palette::kSoft,
                         palette::kBackground);
    decktext::drawFittedRight(canvas, kRight, y + 11, quota.value, 1, kMaxValueWidth,
                              quota.level > 0 ? levelColor(quota.level) : palette::kText,
                              palette::kBackground);
    if (!quota.hasBar) continue;
    bar(canvas, kMargin, y + 17, 136, 5, quota.used, levelColor(quota.level));
    // Both are the low 32 bits of an epoch millisecond count, so the
    // difference is right across their wrap every 49.7 days.
    const int32_t remainingMs = static_cast<int32_t>(quota.resetsAt - nowMs);
    if (remainingMs > 0) {
      char countdown[12];
      formatCountdown(static_cast<uint32_t>(remainingMs), countdown, sizeof(countdown));
      decktext::draw(canvas, kRight - decktext::measure(countdown), y + 24, countdown, 1,
                     palette::kFaint, palette::kBackground);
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

int drawApprovals(Canvas& canvas, const DeckState& state, uint32_t nowSeconds) {
  char number[8];
  snprintf(number, sizeof(number), "%u", static_cast<unsigned>(state.approval));
  decktext::draw(canvas, kMargin, 64, number, 3, state.approval > 0 ? palette::kApproval : palette::kFaint,
                 palette::kBackground);
  decktext::draw(canvas, kMargin + decktext::measure(number) * 3 + 6, 62, "项等待审批", 1,
                 palette::kSoft, palette::kBackground);
  canvas.fillRect(0, 76, kWidth, 1, palette::kBorder);

  if (state.approvalCount == 0) {
    if (state.approval == 0) drawEmpty(canvas, "没有待审批的请求");
    return 0;
  }
  const int shown = state.approvalCount < kApprovalCards ? state.approvalCount : kApprovalCards;
  for (int i = 0; i < shown; ++i) {
    const deck::ApprovalView& approval = state.approvals[i];
    const int y = 82 + i * 73;
    const char* riskLabel = approval.risk >= 2 ? "高风险" : approval.risk == 1 ? "中风险" : "低风险";
    // Low-risk requests get the plain frame; the others are edged in their tone.
    deck::outline(canvas, kMargin, y, 224, 70,
                  approval.risk == 0 ? palette::kBorder : levelColor(approval.risk));
    decktext::drawFitted(canvas, 16, y + 14, approval.tool, 1, 120, palette::kText,
                         palette::kBackground);
    decktext::drawFittedRight(canvas, 224, y + 14, riskLabel, 1, 60,
                              approval.risk == 0 ? palette::kSoft : levelColor(approval.risk),
                              palette::kBackground);
    // Two lines of the command; the second ends in an ellipsis when more follows.
    const char* rest = approval.command;
    const char* end = decktext::wrapLine(rest, 1, 208);
    decktext::drawSpan(canvas, 16, y + 30, rest, end, 1, palette::kSoft, palette::kBackground);
    if (*end != '\0') {
      while (*end == ' ') ++end;
      decktext::drawFitted(canvas, 16, y + 44, end, 1, 208, palette::kSoft, palette::kBackground);
    }
    char age[20];
    formatAge(nowSeconds > approval.createdAt ? nowSeconds - approval.createdAt : 0, age,
              sizeof(age));
    char meta[100];
    snprintf(meta, sizeof(meta), "等待 %s · %s", age, approval.project);
    decktext::drawFitted(canvas, 16, y + 62, meta, 1, 208, palette::kFaint, palette::kBackground);
  }
  return state.approval - shown;
}

void drawClock(Canvas& canvas, const DeckState& state, const Clock& clock) {
  char time[6];
  char seconds[4];
  snprintf(time, sizeof(time), "%02u:%02u", clock.hour, clock.minute);
  snprintf(seconds, sizeof(seconds), ":%02u", clock.second);
  // The small seconds keep the page visibly alive between polls.
  const int timeWidth = decktext::measure(time) * 5;
  const int secondsWidth = decktext::measure(seconds);
  const int left = (kWidth - timeWidth - 8 - secondsWidth) / 2;
  decktext::draw(canvas, left, 98, time, 5, palette::kText, palette::kBackground);
  decktext::draw(canvas, left + timeWidth + 8, 98, seconds, 1, palette::kSoft,
                 palette::kBackground);

  static const char* kWeekdays[7] = {"周一", "周二", "周三", "周四", "周五", "周六", "周日"};
  char date[32];
  snprintf(date, sizeof(date), "%u月%u日 %s", clock.month, clock.day, kWeekdays[clock.weekday % 7]);
  decktext::drawCentered(canvas, kWidth / 2, 150, date, 2, palette::kAccent,
                         palette::kBackground);

  char line[96] = "";
  if (state.working + state.approval + state.waiting + state.errorCount == 0) {
    snprintf(line, sizeof(line), "全部空闲");
  } else {
    size_t used = 0;
    // Two-character labels keep the four counts on one line.
    const struct {
      const char* label;
      uint16_t count;
    } parts[4] = {
        {"执行", state.working},
        {"审批", state.approval},
        {"输入", state.waiting},
        {"异常", state.errorCount},
    };
    for (const auto& part : parts) {
      if (part.count == 0 || used >= sizeof(line)) continue;
      const int written = snprintf(line + used, sizeof(line) - used, "%s%s %u", used ? " · " : "",
                                   part.label, static_cast<unsigned>(part.count));
      if (written < 0) break;
      used += static_cast<size_t>(written);
    }
  }
  decktext::drawCentered(canvas, kWidth / 2, 204, line, 1, palette::kSoft, palette::kBackground);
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
  // The server clock is UTC; the offset it reported makes it wall time here.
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
    case Page::Tasks:
      hidden = drawTasks(canvas, state);
      break;
    case Page::Balance:
      hidden = drawBalance(canvas, state, utcSeconds * 1000);
      break;
    case Page::Approvals:
      hidden = drawApprovals(canvas, state, utcSeconds);
      break;
    case Page::Clock:
      drawClock(canvas, state, clock);
      break;
    default:
      drawOverview(canvas, state);
      break;
  }
  drawHeader(canvas, page, clock, staleSeconds > 0);
  drawFooter(canvas, state, pageIndex, hidden, staleSeconds);
}

void drawNotice(Canvas& canvas, const char* title, const char* const* lines, Color tone) {
  int count = 0;
  while (count < 5 && lines[count] != nullptr) ++count;
  // The title and the lines form one block, centred on the panel.
  constexpr int kBlockTop = 106;
  canvas.fillRect(0, 0, kWidth, kHeight, palette::kBackground);
  decktext::drawCentered(canvas, kWidth / 2, kBlockTop + 22 - 11 * count, title, 2,
                         palette::kText, palette::kBackground);
  for (int i = 0; i < count; ++i) {
    decktext::drawCentered(canvas, kWidth / 2, kBlockTop + 46 - 11 * count + 22 * i, lines[i], 1,
                           i == count - 1 ? tone : palette::kSoft, palette::kBackground);
  }
}

}  // namespace pages
