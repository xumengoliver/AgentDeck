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

// The panel is 240x240. The header carries the page name, a live clock and a
// signal pulse; the footer carries the rotation and staleness hints. The body
// between them is laid out like a small HUD: an activity ring, status tiles,
// gradient gauges and a moving scanline.
constexpr int kWidth = 240;
constexpr int kHeight = 240;
constexpr int kMargin = 10;
constexpr int kRight = kWidth - kMargin;
constexpr int kHeader = 44;
constexpr int kFooter = 226;

constexpr int kApprovalCards = 2;

// A 60-step unit circle, starting at the top and running clockwise. Scaled to
// a radius with /100, so rings and ticks avoid floating point on the board.
struct Point {
  int8_t x;
  int8_t y;
};
constexpr Point kRing[60] = {
    {0, -100},  {10, -99},  {21, -98},  {31, -95},  {41, -91},  {50, -87},
    {59, -81},  {67, -74},  {74, -67},  {81, -59},  {87, -50},  {91, -41},
    {95, -31},  {98, -21},  {99, -10},  {100, 0},   {99, 10},   {98, 21},
    {95, 31},   {91, 41},   {87, 50},   {81, 59},   {74, 67},   {67, 74},
    {59, 81},   {50, 87},   {41, 91},   {31, 95},   {21, 98},   {10, 99},
    {0, 100},   {-10, 99},  {-21, 98},  {-31, 95},  {-41, 91},  {-50, 87},
    {-59, 81},  {-67, 74},  {-74, 67},  {-81, 59},  {-87, 50},  {-91, 41},
    {-95, 31},  {-98, 21},  {-99, 10},  {-100, 0},  {-99, -10}, {-98, -21},
    {-95, -31}, {-91, -41}, {-87, -50}, {-81, -59}, {-74, -67}, {-67, -74},
    {-59, -81}, {-50, -87}, {-41, -91}, {-31, -95}, {-21, -98}, {-10, -99},
};

int clamp(int value, int low, int high) {
  return value < low ? low : value > high ? high : value;
}

uint8_t expand5(uint8_t value) { return static_cast<uint8_t>((value << 3) | (value >> 2)); }
uint8_t expand6(uint8_t value) { return static_cast<uint8_t>((value << 2) | (value >> 4)); }

// Blend two RGB565 colors; 0 is `a`, 255 is `b`.
Color mix(Color a, Color b, uint8_t amount) {
  const int ar = (a >> 11) & 0x1F;
  const int ag = (a >> 5) & 0x3F;
  const int ab = a & 0x1F;
  const int br = (b >> 11) & 0x1F;
  const int bg = (b >> 5) & 0x3F;
  const int bb = b & 0x1F;
  const int r = ar + (br - ar) * amount / 255;
  const int g = ag + (bg - ag) * amount / 255;
  const int bl = ab + (bb - ab) * amount / 255;
  return deck::rgb(expand5(static_cast<uint8_t>(r)), expand6(static_cast<uint8_t>(g)),
                   expand5(static_cast<uint8_t>(bl)));
}

// A triangular pulse over `period` ms, between 0 and 255.
uint8_t pulse(uint32_t animMs, uint16_t period) {
  const uint32_t phase = animMs % period;
  const uint32_t half = period / 2;
  const uint32_t value = phase < half ? phase * 255 / half : (period - phase) * 255 / half;
  return static_cast<uint8_t>(clamp(static_cast<int>(value), 0, 255));
}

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

// Two-character labels for the task rows, where the status column is narrow.
const char* statusShort(deck::Status status) {
  switch (status) {
    case deck::Status::Working:
      return "执行";
    case deck::Status::Approval:
      return "审批";
    case deck::Status::Waiting:
      return "等待";
    case deck::Status::Error:
      return "异常";
    default:
      return "暂停";
  }
}

Color levelColor(uint8_t level) {
  if (level >= 2) return palette::kError;
  if (level == 1) return palette::kApproval;
  return palette::kSoft;
}

void panel(Canvas& canvas, int x, int y, int w, int h, Color fill, Color border) {
  canvas.fillRect(x, y, w, h, fill);
  if (border != 0) deck::outline(canvas, x, y, w, h, border);
}

// Corner brackets, the HUD touch that frames a panel without a full border.
void corners(Canvas& canvas, int x, int y, int w, int h, Color color) {
  constexpr int kArm = 7;
  canvas.fillRect(x, y, kArm, 1, color);
  canvas.fillRect(x, y, 1, kArm, color);
  canvas.fillRect(x + w - kArm, y, kArm, 1, color);
  canvas.fillRect(x + w - 1, y, 1, kArm, color);
  canvas.fillRect(x, y + h - 1, kArm, 1, color);
  canvas.fillRect(x, y + h - kArm, 1, kArm, color);
  canvas.fillRect(x + w - kArm, y + h - 1, kArm, 1, color);
  canvas.fillRect(x + w - 1, y + h - kArm, 1, kArm, color);
}

void ringDots(Canvas& canvas, int cx, int cy, int radius, int lit, Color litColor, Color dimColor,
              int head, Color headColor) {
  for (int i = 0; i < 60; ++i) {
    const int x = cx + kRing[i].x * radius / 100;
    const int y = cy + kRing[i].y * radius / 100;
    const bool on = i < lit;
    canvas.fillRect(x - 1, y - 1, 2, 2, on ? litColor : dimColor);
  }
  if (head >= 0) {
    const Point& point = kRing[head % 60];
    const int x = cx + point.x * radius / 100;
    const int y = cy + point.y * radius / 100;
    canvas.fillRect(x - 3, y - 3, 7, 7, mix(headColor, palette::kBackground, 180));
    canvas.fillRect(x - 1, y - 1, 3, 3, headColor);
  }
}

void spinner(Canvas& canvas, int cx, int cy, Color tone, uint32_t animMs) {
  const int head = static_cast<int>((animMs / 60) % 8);
  for (int i = 0; i < 8; ++i) {
    const int index = i * 60 / 8;
    const int x = cx + kRing[index].x * 6 / 100;
    const int y = cy + kRing[index].y * 6 / 100;
    const Color color = i == head ? tone : mix(tone, palette::kBackground, 190);
    canvas.fillRect(x - 1, y - 1, 2, 2, color);
  }
}

void pulseDot(Canvas& canvas, int cx, int cy, Color tone, uint32_t animMs) {
  const uint8_t amount = pulse(animMs, 1400);
  const int radius = 4 + amount / 80;
  canvas.fillRect(cx - radius, cy - radius, radius * 2 + 1, radius * 2 + 1,
                  mix(tone, palette::kBackground, 225));
  canvas.fillRect(cx - 2, cy - 2, 5, 5, tone);
}

// A horizontal gradient gauge with a sliding highlight. `percent` is capped.
void gauge(Canvas& canvas, int x, int y, int w, int h, uint8_t percent, Color from, Color to,
           uint32_t animMs) {
  canvas.fillRect(x, y, w, h, palette::kTrack);
  const int fill = w * clamp(percent, 0, 100) / 100;
  if (fill <= 0) return;
  constexpr int kSegments = 10;
  for (int i = 0; i < kSegments; ++i) {
    const int left = x + fill * i / kSegments;
    const int right = x + fill * (i + 1) / kSegments;
    if (right <= left) continue;
    const Color color = mix(from, to, static_cast<uint8_t>(i * 255 / (kSegments - 1)));
    canvas.fillRect(left, y, right - left, h, color);
  }
  // A soft highlight running along the filled part, and a bright leading edge.
  const int travel = w + 40;
  const int head = x - 20 + static_cast<int>((animMs / 7) % travel);
  const int shimmerLeft = clamp(head, x, x + fill - 1);
  const int shimmerRight = clamp(head + 7, x, x + fill);
  if (shimmerRight > shimmerLeft) {
    canvas.fillRect(shimmerLeft, y, shimmerRight - shimmerLeft, h,
                    mix(to, palette::kText, 70));
  }
  canvas.fillRect(x + fill - 1, y, 1, h, mix(to, palette::kText, 40));
}

void equalizer(Canvas& canvas, int x, int y, int w, int h, uint32_t animMs, Color from, Color to) {
  const int bars = w / 7;
  for (int i = 0; i < bars; ++i) {
    const int phase = static_cast<int>((i * 37 + animMs / 70) % 100);
    const int height = 2 + phase * (h - 2) / 100;
    const Color color = mix(from, to, static_cast<uint8_t>(i * 255 / (bars > 1 ? bars - 1 : 1)));
    canvas.fillRect(x + i * 7, y + h - height, 4, height, color);
  }
}

void backdrop(Canvas& canvas, uint32_t animMs) {
  canvas.fillRect(0, 0, kWidth, kHeight, palette::kBackground);
  // A faint glow under the header, then the grid.
  for (int i = 0; i < 8; ++i) {
    canvas.fillRect(0, kHeader + i * 8, kWidth, 8,
                    mix(palette::kPanelHi, palette::kBackground, static_cast<uint8_t>(70 + i * 24)));
  }
  for (int x = 12; x < kWidth; x += 24) {
    canvas.fillRect(x, kHeader, 1, kFooter - kHeader, palette::kGrid);
  }
  for (int y = kHeader; y < kFooter; y += 24) {
    canvas.fillRect(0, y, kWidth, 1, palette::kGrid);
  }
  // Slow drifting particles, deterministic so a band render is repeatable.
  for (int i = 0; i < 12; ++i) {
    const int x = (i * 67 + static_cast<int>(animMs / 110) + i * 7) % kWidth;
    const int y = kHeader + 8 + (i * 53) % (kFooter - kHeader - 16);
    const Color color = i % 3 == 0 ? palette::kCyan : i % 3 == 1 ? palette::kAccent : palette::kFaint;
    canvas.fillRect(x, y, i % 4 == 0 ? 2 : 1, 1, mix(color, palette::kBackground, 170));
  }
  // The scanline that gives the HUD its pulse.
  const int scan = kHeader + static_cast<int>((animMs / 26) % (kFooter - kHeader));
  canvas.fillRect(0, scan, kWidth, 1, mix(palette::kCyan, palette::kBackground, 205));
  canvas.fillRect(0, scan + 1, kWidth, 1, mix(palette::kCyan, palette::kBackground, 235));
}

void header(Canvas& canvas, Page page, const Clock& clock, bool stale, uint32_t animMs) {
  const char* titles[6] = {"总览", "进度", "余额", "任务", "审批", "时钟"};
  const char* subtitles[6] = {"OVERVIEW", "FLOW", "BALANCE", "TASKS", "APPROVALS", "CLOCK"};
  const int index = static_cast<int>(page);

  // A thin accent gradient across the very top.
  for (int x = 0; x < kWidth; x += 10) {
    canvas.fillRect(x, 0, 10, 1,
                    mix(palette::kAccent, palette::kCyan, static_cast<uint8_t>(x * 255 / kWidth)));
  }
  decktext::draw(canvas, kMargin, 12, "AGENTDECK", 1, palette::kFaint, palette::kBackground);
  decktext::draw(canvas, kMargin, 34, titles[index], 2, palette::kText, palette::kBackground);
  const int titleWidth = decktext::measure(titles[index]) * 2;
  decktext::draw(canvas, kMargin + titleWidth + 9, 31, subtitles[index], 1, palette::kCyan,
                 palette::kBackground);

  // Signal bars that breathe with the animation, then the clock.
  const int signalX = kRight - 54;
  for (int i = 0; i < 4; ++i) {
    const int height = 3 + static_cast<int>((animMs / 150 + i * 3) % 8);
    const Color color = stale ? palette::kError : palette::kWorking;
    canvas.fillRect(signalX + i * 5, 20 - height, 3, height, mix(color, palette::kBackground, 40));
  }
  char time[6];
  snprintf(time, sizeof(time), "%02u:%02u", clock.hour, clock.minute);
  const int timeWidth = decktext::measure(time);
  const int timeX = kRight - timeWidth;
  decktext::draw(canvas, timeX, 31, time, 1, stale ? palette::kFaint : palette::kText,
                 palette::kBackground);
  const uint8_t beat = pulse(animMs, 1200);
  canvas.fillRect(timeX - 13, 21, 7, 7, mix(stale ? palette::kError : palette::kWorking,
                                            palette::kBackground, 190));
  canvas.fillRect(timeX - 10, 24, 4, 4, stale ? palette::kError : palette::kWorking);
  canvas.fillRect(timeX - 16, 18, 1, 1 + beat / 90,
                  mix(palette::kAccent, palette::kBackground, 120));

  // A gradient rule under the header.
  for (int x = 0; x < kWidth; x += 12) {
    canvas.fillRect(x, kHeader - 1, 12, 1,
                    mix(palette::kAccent, palette::kBorder, static_cast<uint8_t>(x * 255 / kWidth)));
  }
}

void footer(Canvas& canvas, const DeckState& state, int pageIndex, int hidden,
            uint32_t staleSeconds, uint32_t animMs) {
  for (int x = 0; x < kWidth; x += 12) {
    canvas.fillRect(x, kFooter - 1, 12, 1,
                    mix(palette::kBorder, palette::kCyan, static_cast<uint8_t>(x * 255 / kWidth)));
  }
  if (staleSeconds > 0) {
    char line[28];
    snprintf(line, sizeof(line), "连接中断 %us", static_cast<unsigned>(staleSeconds));
    const int width = decktext::measure(line) + 8;
    canvas.fillRect(kMargin, 229, width, 9, mix(palette::kError, palette::kBackground, 220));
    decktext::draw(canvas, kMargin + 4, 237, line, 1, palette::kError, palette::kBackground);
  }
  if (hidden > 0) {
    char line[12];
    snprintf(line, sizeof(line), "+%d", hidden);
    decktext::draw(canvas, kRight - decktext::measure(line), 237, line, 1, palette::kSoft,
                   palette::kBackground);
  }
  if (state.pageCount > 1) {
    constexpr int kSlot = 11;
    const int start = (kWidth - state.pageCount * kSlot) / 2;
    for (int i = 0; i < state.pageCount; ++i) {
      const bool active = i == pageIndex;
      const int w = active ? 9 : 3;
      const int x = start + i * kSlot + (kSlot - w) / 2;
      if (active) {
        canvas.fillRect(x - 2, 233, w + 4, 5, mix(palette::kAccent, palette::kBackground, 210));
        const uint8_t beat = pulse(animMs, 1300);
        canvas.fillRect(x - 1, 232, w + 2, 1,
                        mix(palette::kAccent, palette::kText, beat / 3));
      }
      canvas.fillRect(x, 234, w, 3, active ? palette::kAccent : palette::kBorder);
    }
  }
}

void emptyState(Canvas& canvas, const char* title, const char* detail, Color tone) {
  ringDots(canvas, kWidth / 2, 112, 36, 0, tone, palette::kBorder, -1, tone);
  decktext::drawCentered(canvas, kWidth / 2, 120, "IDLE", 2, palette::kSoft, palette::kBackground);
  decktext::drawCentered(canvas, kWidth / 2, 150, title, 1, palette::kText, palette::kBackground);
  if (detail != nullptr) {
    decktext::drawCentered(canvas, kWidth / 2, 166, detail, 1, palette::kFaint,
                           palette::kBackground);
  }
}

void drawOverview(Canvas& canvas, const DeckState& state, uint32_t animMs) {
  const int total = state.working + state.approval + state.waiting + state.errorCount + state.paused;
  const int cx = 62;
  const int cy = 108;
  const int radius = 43;

  // The activity ring is split by status, so its colours tell the story before
  // the numbers do.
  struct Segment {
    uint16_t count;
    Color color;
  };
  const Segment segments[5] = {
      {state.working, palette::kWorking},
      {state.approval, palette::kApproval},
      {state.waiting, palette::kWaiting},
      {state.errorCount, palette::kError},
      {state.paused, palette::kPaused},
  };
  int cursor = 0;
  for (const Segment& segment : segments) {
    const int span = total > 0 ? (segment.count * 60 + total - 1) / total : 0;
    for (int i = 0; i < span && cursor < 60; ++i, ++cursor) {
      const Point& point = kRing[cursor];
      const int x = cx + point.x * radius / 100;
      const int y = cy + point.y * radius / 100;
      canvas.fillRect(x - 1, y - 1, 3, 3, segment.color);
      canvas.fillRect(x - 2, y - 2, 1, 1, mix(segment.color, palette::kBackground, 120));
    }
  }
  while (cursor < 60) {
    const Point& point = kRing[cursor++];
    canvas.fillRect(cx + point.x * radius / 100 - 1, cy + point.y * radius / 100 - 1, 2, 2,
                    palette::kBorder);
  }
  // Inner HUD ring and the rotating head.
  ringDots(canvas, cx, cy, 34, 0, palette::kAccent, mix(palette::kBorder, palette::kBackground, 90),
           static_cast<int>((animMs / 90) % 60), palette::kAccent);
  const uint8_t beat = pulse(animMs, 1600);
  canvas.fillRect(cx - 30, cy - 30, 60, 60, mix(palette::kPanelHi, palette::kBackground, 225));
  char number[8];
  snprintf(number, sizeof(number), "%d", total);
  decktext::drawCentered(canvas, cx, cy + 12, number, 4,
                         total > 0 ? palette::kText : palette::kFaint, palette::kBackground);
  decktext::drawCentered(canvas, cx, cy + 28, "ACTIVE", 1, palette::kCyan, palette::kBackground);
  canvas.fillRect(cx - 12, cy + 34, 24, 1,
                  mix(palette::kAccent, palette::kBackground, 160 + beat / 4));

  // Four compact status tiles.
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
  for (int i = 0; i < 4; ++i) {
    const int x = 116 + (i % 2) * 60;
    const int y = 52 + (i / 2) * 42;
    const Tile& tile = tiles[i];
    const bool live = tile.count > 0;
    const Color edge = live ? tile.color : palette::kBorder;
    panel(canvas, x, y, 56, 38, palette::kPanel, mix(edge, palette::kBackground, 60));
    canvas.fillRect(x, y, 56, 2, live ? tile.color : palette::kBorder);
    canvas.fillRect(x + 4, y + 6, 2, 26, mix(tile.color, palette::kBackground, live ? 60 : 220));
    char count[8];
    snprintf(count, sizeof(count), "%u", static_cast<unsigned>(tile.count));
    decktext::draw(canvas, x + 10, y + 22, count, 2, live ? tile.color : palette::kFaint,
                   palette::kPanel);
    decktext::draw(canvas, x + 10, y + 34, tile.label, 1, palette::kSoft, palette::kPanel);
    if (live) {
      canvas.fillRect(x + 46, y + 9, 3 + tile.count % 3, 3, tile.color);
    }
  }

  // A small equalizer gives the right column life between polls.
  equalizer(canvas, 116, 138, 116, 14, animMs, palette::kCyan, palette::kAccent);

  // Task progress panel.
  panel(canvas, kMargin, 160, 220, 56, palette::kPanel, palette::kBorder);
  corners(canvas, kMargin, 160, 220, 56, mix(palette::kAccent, palette::kBackground, 90));
  decktext::draw(canvas, 18, 174, "TASK PROGRESS", 1, palette::kFaint, palette::kPanel);
  char percent[8];
  snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(state.progress));
  decktext::drawFittedRight(canvas, kRight - 8, 180, percent, 2, 62, palette::kAccent,
                            palette::kPanel);
  gauge(canvas, 18, 188, 204, 7, state.progress, palette::kAccent, palette::kCyan, animMs);

  char line[56];
  if (state.paused > 0) {
    snprintf(line, sizeof(line), "暂停 %u · %s tok", static_cast<unsigned>(state.paused),
             state.tokens);
  } else {
    snprintf(line, sizeof(line), "%s tok", state.tokens);
  }
  decktext::draw(canvas, 18, 209, line, 1, palette::kFaint, palette::kPanel);
  decktext::drawFittedRight(canvas, kRight - 8, 209, state.cost, 1, 60, palette::kFaint,
                            palette::kPanel);
}

constexpr int kFocusRows = 3;

// The count and the "only the top few" cue at the top of a focused list.
void pageSummary(Canvas& canvas, int total, const char* label, Color tone, uint32_t animMs) {
  char number[8];
  snprintf(number, sizeof(number), "%d", total);
  decktext::draw(canvas, kMargin, 70, number, 2, tone, palette::kBackground);
  const int numberWidth = decktext::measure(number) * 2;
  decktext::draw(canvas, kMargin + numberWidth + 7, 69, label, 1, palette::kSoft,
                 palette::kBackground);
  if (total > kFocusRows) {
    decktext::drawFittedRight(canvas, kRight, 70, "TOP 3", 1, 40, palette::kCyan,
                              palette::kBackground);
  }
  // A segmented strip: the first slots are the ones shown below.
  const int focus = total < kFocusRows ? total : kFocusRows;
  const int slots = total < 12 ? total : 12;
  if (slots > 0) {
    const int width = 220 / slots;
    const uint8_t beat = pulse(animMs, 1400);
    for (int i = 0; i < slots; ++i) {
      const Color color = i < focus ? tone : palette::kBorder;
      canvas.fillRect(kMargin + i * width, 76, width - 2, 3, color);
    }
    canvas.fillRect(kMargin + focus * width, 76, 2, 3, mix(tone, palette::kText, beat / 4));
  }
  canvas.fillRect(kMargin, 82, 220, 1, palette::kBorder);
}

int drawProgress(Canvas& canvas, const DeckState& state, uint32_t animMs) {
  if (state.agentCount == 0) {
    emptyState(canvas, "没有进行中的会话", "等待下一次任务", palette::kWaiting);
    return 0;
  }
  pageSummary(canvas, state.agentCount, "个进行中会话", palette::kWorking, animMs);
  const int shown = state.agentCount < kFocusRows ? state.agentCount : kFocusRows;
  for (int i = 0; i < shown; ++i) {
    const deck::AgentView& agent = state.agents[i];
    const int y = 86 + i * 46;
    const Color tone = statusColor(agent.status);
    panel(canvas, kMargin, y, 220, 42, palette::kPanel, mix(tone, palette::kBackground, 90));
    canvas.fillRect(kMargin, y, 3, 42, tone);
    corners(canvas, kMargin, y, 220, 42, mix(tone, palette::kBackground, 120));

    const int cx = 24;
    const int cy = y + 21;
    if (agent.status == deck::Status::Working) {
      spinner(canvas, cx, cy, tone, animMs + i * 40);
    } else if (agent.status == deck::Status::Approval ||
               agent.status == deck::Status::Error) {
      pulseDot(canvas, cx, cy, tone, animMs + i * 90);
    } else {
      canvas.fillRect(cx - 2, cy - 2, 5, 5, tone);
    }

    const int textX = 38;
    decktext::drawFitted(canvas, textX, y + 14, agent.name, 1, kRight - textX - 52,
                         palette::kText, palette::kPanel);
    char percent[6];
    snprintf(percent, sizeof(percent), "%u%%", static_cast<unsigned>(agent.progress));
    decktext::drawFittedRight(canvas, kRight - 6, y + 23, percent, 2, 48, tone, palette::kPanel);
    char status[64];
    snprintf(status, sizeof(status), "%s · %s", statusLabel(agent.status), agent.project);
    decktext::drawFitted(canvas, textX, y + 30, status, 1, 160, palette::kFaint, palette::kPanel);
    gauge(canvas, textX, y + 35, 174, 4, agent.progress, tone,
          mix(tone, palette::kCyan, 100), animMs + i * 20);
  }
  return state.agentCount - shown;
}

int drawTasks(Canvas& canvas, const DeckState& state, uint32_t animMs) {
  if (state.agentCount == 0) {
    emptyState(canvas, "没有进行中的任务", "等待会话开始", palette::kAccent);
    return 0;
  }
  pageSummary(canvas, state.agentCount, "个进行中任务", palette::kAccent, animMs);
  const int shown = state.agentCount < kFocusRows ? state.agentCount : kFocusRows;
  for (int i = 0; i < shown; ++i) {
    const deck::AgentView& agent = state.agents[i];
    const int y = 86 + i * 46;
    const Color tone = statusColor(agent.status);
    panel(canvas, kMargin, y, 220, 42, palette::kPanel, mix(tone, palette::kBackground, 90));
    canvas.fillRect(kMargin, y, 3, 42, tone);
    corners(canvas, kMargin, y, 220, 42, mix(tone, palette::kBackground, 120));

    const int cx = 24;
    const int cy = y + 21;
    if (agent.status == deck::Status::Working) {
      spinner(canvas, cx, cy, tone, animMs + i * 55);
    } else if (agent.status == deck::Status::Approval ||
               agent.status == deck::Status::Error) {
      pulseDot(canvas, cx, cy, tone, animMs + i * 80);
    } else {
      canvas.fillRect(cx - 3, cy - 3, 7, 7, mix(tone, palette::kBackground, 40));
      canvas.fillRect(cx - 1, cy - 1, 3, 3, tone);
    }

    const int textX = 38;
    decktext::drawFitted(canvas, textX, y + 14, agent.name, 1, kRight - textX - 48,
                         palette::kText, palette::kPanel);
    decktext::drawFittedRight(canvas, kRight - 6, y + 14, statusShort(agent.status), 1, 40,
                              mix(tone, palette::kText, 60), palette::kPanel);
    const char* detail = agent.task[0] != '\0' ? agent.task : statusLabel(agent.status);
    decktext::drawFitted(canvas, textX, y + 28, detail, 1, 180, palette::kSoft, palette::kPanel);
    canvas.fillRect(textX, y + 34, 180, 1, mix(palette::kBorder, palette::kBackground, 120));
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

int drawBalance(Canvas& canvas, const DeckState& state, uint32_t nowMs, uint32_t animMs) {
  if (state.quotaCount == 0) {
    emptyState(canvas, "没有余额或额度数据", "在 AgentDeck 里添加账号", palette::kAccent);
    return 0;
  }
  pageSummary(canvas, state.quotaCount, "项余额/额度", palette::kCyan, animMs);
  const int shown = state.quotaCount < kFocusRows ? state.quotaCount : kFocusRows;
  for (int i = 0; i < shown; ++i) {
    const deck::QuotaView& quota = state.quota[i];
    const int y = 86 + i * 46;
    const Color tone = quota.level > 0 ? levelColor(quota.level) : palette::kCyan;
    const bool warn = quota.level >= 2;
    const uint8_t beat = pulse(animMs + i * 250, 1000);
    const Color cardFill =
        warn ? mix(palette::kPanel, palette::kError, static_cast<uint8_t>(24 + beat / 12))
             : palette::kPanel;
    panel(canvas, kMargin, y, 220, 42, cardFill,
          warn ? mix(palette::kError, palette::kText, beat / 6) : palette::kBorder);
    canvas.fillRect(kMargin, y, 3, 42, tone);
    corners(canvas, kMargin, y, 220, 42, mix(tone, palette::kBackground, 110));

    constexpr int kMaxValueWidth = 86;
    decktext::drawFitted(canvas, 16, y + 14, quota.label, 1, kRight - 16 - kMaxValueWidth - 8,
                         palette::kSoft, cardFill);
    decktext::drawFittedRight(canvas, kRight - 6, y + 23, quota.value, 2, kMaxValueWidth,
                              quota.level > 0 ? tone : palette::kText, cardFill);
    if (quota.hasBar) {
      gauge(canvas, 16, y + 28, 136, 4, quota.used, mix(tone, palette::kBackground, 30), tone,
            animMs + i * 25);
      const int32_t remainingMs = static_cast<int32_t>(quota.resetsAt - nowMs);
      if (remainingMs > 0) {
        char countdown[12];
        formatCountdown(static_cast<uint32_t>(remainingMs), countdown, sizeof(countdown));
        decktext::drawFittedRight(canvas, kRight - 6, y + 39, countdown, 1, 70, palette::kFaint,
                                  cardFill);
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

int drawApprovals(Canvas& canvas, const DeckState& state, uint32_t nowSeconds, uint32_t animMs) {
  const int count = state.approval;
  const bool active = count > 0;
  const Color tone = active ? palette::kApproval : palette::kBorder;
  ringDots(canvas, 38, 70, 25, active ? clamp(count * 12, 8, 60) : 0, tone,
           mix(palette::kBorder, palette::kBackground, 80),
           active ? static_cast<int>((animMs / 100) % 60) : -1, palette::kApproval);
  char number[8];
  snprintf(number, sizeof(number), "%d", count);
  decktext::drawCentered(canvas, 38, 80, number, 3, active ? tone : palette::kFaint,
                         palette::kBackground);
  decktext::draw(canvas, 74, 60, "APPROVAL QUEUE", 1, palette::kFaint, palette::kBackground);
  decktext::draw(canvas, 74, 78, "项等待审批", 1, palette::kSoft, palette::kBackground);
  if (active) {
    const uint8_t beat = pulse(animMs, 1100);
    canvas.fillRect(74, 86, 60 + beat / 8, 2, mix(palette::kApproval, palette::kAccent, 60));
  }
  canvas.fillRect(kMargin, 96, 220, 1,
                  mix(palette::kApproval, palette::kBorder, active ? 80 : 220));

  if (state.approvalCount == 0) {
    if (count == 0) emptyState(canvas, "没有待审批的请求", "一切正常", palette::kWorking);
    return 0;
  }
  const int shown = state.approvalCount < kApprovalCards ? state.approvalCount : kApprovalCards;
  for (int i = 0; i < shown; ++i) {
    const deck::ApprovalView& approval = state.approvals[i];
    const int y = 100 + i * 62;
    const Color risk = levelColor(approval.risk);
    const bool high = approval.risk >= 2;
    const uint8_t beat = pulse(animMs + i * 300, 900);
    panel(canvas, kMargin, y, 220, 60, palette::kPanel,
          high ? mix(risk, palette::kText, beat / 5) : palette::kBorder);
    canvas.fillRect(kMargin, y, 3, 60, risk);
    corners(canvas, kMargin, y, 220, 60, mix(risk, palette::kBackground, 90));

    char badge[12];
    snprintf(badge, sizeof(badge), "%s风险", approval.risk >= 2 ? "高" : approval.risk == 1 ? "中" : "低");
    const int badgeWidth = decktext::measure(badge) + 8;
    canvas.fillRect(kRight - 8 - badgeWidth, y + 7, badgeWidth, 12,
                    mix(risk, palette::kBackground, high ? 30 : 210));
    decktext::draw(canvas, kRight - 4 - badgeWidth, y + 17, badge, 1,
                   approval.risk == 0 ? palette::kSoft : palette::kBackground,
                   mix(risk, palette::kBackground, high ? 30 : 210));
    decktext::drawFitted(canvas, 18, y + 18, approval.tool, 1, 130, palette::kText,
                         palette::kPanel);
    // Two lines of the command; the second ends in an ellipsis when more
    // follows. The age and project stay on the last line.
    const char* rest = approval.command;
    const char* end = decktext::wrapLine(rest, 1, 204);
    decktext::drawSpan(canvas, 18, y + 32, rest, end, 1, palette::kSoft, palette::kPanel);
    if (*end != '\0') {
      while (*end == ' ') ++end;
      decktext::drawFitted(canvas, 18, y + 44, end, 1, 204, palette::kSoft, palette::kPanel);
    }
    char age[20];
    formatAge(nowSeconds > approval.createdAt ? nowSeconds - approval.createdAt : 0, age,
              sizeof(age));
    char meta[100];
    snprintf(meta, sizeof(meta), "等待 %s · %s", age, approval.project);
    decktext::drawFitted(canvas, 18, y + 57, meta, 1, 204, palette::kFaint, palette::kPanel);
  }
  return state.approval - shown;
}

void drawClock(Canvas& canvas, const DeckState& state, const Clock& clock, uint32_t animMs) {
  const int cx = kWidth / 2;
  const int cy = 112;
  // The seconds ring: past seconds dim, the current one bright with a short
  // trail, all behind the big time.
  const int second = clock.second % 60;
  for (int i = 0; i < 60; ++i) {
    const int x = cx + kRing[i].x * 96 / 100;
    const int y = cy + kRing[i].y * 96 / 100;
    int distance = second - i;
    if (distance < 0) distance += 60;
    Color color = mix(palette::kBorder, palette::kBackground, 35);
    int size = 2;
    if (i == second) {
      color = palette::kAccent;
      size = 4;
    } else if (distance <= 6) {
      color = mix(palette::kAccent, palette::kBackground, static_cast<uint8_t>(30 + distance * 24));
      size = 3;
    }
    canvas.fillRect(x - size / 2, y - size / 2, size, size, color);
  }
  const uint8_t beat = pulse(animMs, 1000);
  canvas.fillRect(cx - 2, cy - 2, 5, 5, mix(palette::kAccent, palette::kBackground, 200));
  canvas.fillRect(cx - 1, cy - 1, 3, 3, palette::kAccent);

  char time[6];
  char seconds[4];
  snprintf(time, sizeof(time), "%02u:%02u", clock.hour, clock.minute);
  snprintf(seconds, sizeof(seconds), ":%02u", clock.second);
  const int timeWidth = decktext::measure(time) * 5;
  const int secondsWidth = decktext::measure(seconds);
  const int left = (kWidth - timeWidth - 6 - secondsWidth) / 2;
  decktext::draw(canvas, left, 128, time, 5, palette::kText, palette::kBackground);
  decktext::draw(canvas, left + timeWidth + 6, 128, seconds, 1, palette::kCyan,
                 palette::kBackground);

  static const char* kWeekdays[7] = {"周一", "周二", "周三", "周四", "周五", "周六", "周日"};
  char date[40];
  snprintf(date, sizeof(date), "%u月%u日 %s", clock.month, clock.day, kWeekdays[clock.weekday % 7]);
  decktext::drawCentered(canvas, kWidth / 2, 158, date, 2, palette::kAccent, palette::kBackground);

  char line[96] = "";
  if (state.working + state.approval + state.waiting + state.errorCount == 0) {
    snprintf(line, sizeof(line), "全部空闲");
  } else {
    size_t used = 0;
    const struct {
      const char* label;
      uint16_t count;
      Color color;
    } parts[4] = {
        {"执行", state.working, palette::kWorking},
        {"审批", state.approval, palette::kApproval},
        {"输入", state.waiting, palette::kWaiting},
        {"异常", state.errorCount, palette::kError},
    };
    for (const auto& part : parts) {
      if (part.count == 0 || used >= sizeof(line)) continue;
      const int written = snprintf(line + used, sizeof(line) - used, "%s%s %u", used ? " · " : "",
                                   part.label, static_cast<unsigned>(part.count));
      if (written < 0) break;
      used += static_cast<size_t>(written);
    }
  }
  decktext::drawCentered(canvas, kWidth / 2, 190, line, 1, palette::kSoft, palette::kBackground);
  equalizer(canvas, 58, 206, 124, 14, animMs, palette::kCyan, palette::kAccent);
  canvas.fillRect(104, 222, 32, 1, mix(palette::kAccent, palette::kBackground, 120));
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
               uint32_t staleSeconds, uint32_t animMs) {
  backdrop(canvas, animMs);
  const int64_t local = static_cast<int64_t>(utcSeconds) + state.tzMinutes * 60;
  const Clock clock = clockFromEpoch(static_cast<uint32_t>(local < 0 ? 0 : local));
  int pageIndex = 0;
  for (int i = 0; i < state.pageCount; ++i) {
    if (state.pages[i] == page) pageIndex = i;
  }
  int hidden = 0;
  switch (page) {
    case Page::Progress:
      hidden = drawProgress(canvas, state, animMs);
      break;
    case Page::Tasks:
      hidden = drawTasks(canvas, state, animMs);
      break;
    case Page::Balance:
      hidden = drawBalance(canvas, state, utcSeconds * 1000, animMs);
      break;
    case Page::Approvals:
      hidden = drawApprovals(canvas, state, utcSeconds, animMs);
      break;
    case Page::Clock:
      drawClock(canvas, state, clock, animMs);
      break;
    default:
      drawOverview(canvas, state, animMs);
      break;
  }
  header(canvas, page, clock, staleSeconds > 0, animMs);
  footer(canvas, state, pageIndex, hidden, staleSeconds, animMs);
}

void drawNotice(Canvas& canvas, const char* title, const char* const* lines, Color tone) {
  int count = 0;
  while (count < 5 && lines[count] != nullptr) ++count;
  backdrop(canvas, 0);
  ringDots(canvas, kWidth / 2, 66, 24, 0, tone,
           mix(palette::kBorder, palette::kBackground, 80), -1, tone);
  // A central dot for the icon ring; toned down so the text stays the focus.
  canvas.fillRect(kWidth / 2 - 3, 63, 7, 7, mix(tone, palette::kBackground, 60));
  canvas.fillRect(kWidth / 2 - 1, 65, 3, 3, tone);
  decktext::drawCentered(canvas, kWidth / 2, 120, title, 2, palette::kText, palette::kBackground);
  for (int i = 0; i < count; ++i) {
    decktext::drawCentered(canvas, kWidth / 2, 142 + i * 18, lines[i], 1,
                           i == count - 1 ? tone : palette::kSoft, palette::kBackground);
  }
  corners(canvas, 6, 6, kWidth - 12, kHeight - 12, mix(tone, palette::kBackground, 120));
}

}  // namespace pages
