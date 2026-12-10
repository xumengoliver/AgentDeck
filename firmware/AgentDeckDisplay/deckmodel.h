// What the firmware keeps from one poll of AgentDeck's status feed.
#pragma once

#include <stddef.h>
#include <stdint.h>

namespace deck {

enum class Page : uint8_t { Overview, Progress, Balance, Tasks, Approvals, Clock };

enum class Status : uint8_t { Working, Waiting, Approval, Paused, Error };

constexpr uint8_t kMaxPages = 6;
constexpr uint8_t kMaxAgents = 8;
constexpr uint8_t kMaxQuota = 12;
constexpr uint8_t kMaxApprovals = 3;

struct AgentView {
  char name[76];
  char project[76];
  char task[148];
  Status status;
  uint8_t progress;  // 0..100
  bool subagent;
};

struct QuotaView {
  char label[80];
  char value[24];
  uint8_t level;     // 0 normal, 1 running low, 2 about to run out
  uint8_t remaining;  // 0..100 left in the window when hasBar
  bool hasBar;
  uint32_t resetsAt;  // epoch milliseconds, 0 when unknown
  // The optional second window of a quota. When the feed sends both the
  // five-hour and the weekly window they read as one merged row: value,
  // remaining, level and resetsAt above are the five-hour window, and these
  // are the weekly one. `paired` is only set when both value2 and remaining2
  // arrived; otherwise the row keeps the single-window layout.
  bool paired;        // both windows arrived: draw one merged row
  char value2[24];    // weekly remaining text, e.g. "40%"
  uint8_t remaining2;  // 0..100 left in the weekly window
  bool hasBar2;
  uint32_t resetsAt2;  // epoch milliseconds, 0 when unknown
  uint8_t level2;      // 0 normal, 1 running low, 2 about to run out
};

struct ApprovalView {
  char tool[52];
  char project[76];
  char command[244];
  uint32_t createdAt;  // epoch seconds
  uint8_t risk;        // 0 low, 1 medium, 2 high
};

// The optional weather block of a frame: the city the user set in AgentDeck,
// the current temperature and the WMO condition code. The clock page shows it
// when it is there and leaves the line out when it is not.
struct WeatherView {
  bool valid = false;
  char city[28] = {0};  // UTF-8, cut between characters when too long
  int16_t tempC = 0;     // clamped to -99..99
  uint8_t code = 0;      // WMO 4677 weather code
};

struct DeckState {
  // False until the first frame has been parsed.
  bool valid = false;
  uint32_t rev = 0;
  // Server clock at the moment of the poll; `fetchedAtMs` is when it was read.
  uint32_t serverTime = 0;
  int16_t tzMinutes = 0;
  Page pages[kMaxPages];
  uint8_t pageCount = 0;
  // Index into pages of the one page to show; -1 rotates through all of them.
  int8_t pinned = -1;
  // Leave pages with no data out of the rotation.
  bool skipEmpty = false;
  uint16_t intervalSecs = 5;
  uint16_t working = 0;
  uint16_t approval = 0;
  uint16_t waiting = 0;
  uint16_t errorCount = 0;
  uint16_t paused = 0;
  uint8_t progress = 0;
  char tokens[16] = {0};
  char cost[16] = {0};
  AgentView agents[kMaxAgents];
  uint8_t agentCount = 0;
  QuotaView quota[kMaxQuota];
  uint8_t quotaCount = 0;
  ApprovalView approvals[kMaxApprovals];
  uint8_t approvalCount = 0;
  WeatherView weather;
  uint32_t fetchedAtMs = 0;
};

// Name of a page as the feed spells it, e.g. "overview".
const char* pageId(Page page);

}  // namespace deck
