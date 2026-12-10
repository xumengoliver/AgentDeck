#include "deckjson.h"

#include <string.h>

namespace deck {

namespace {

// Nesting the parser follows before it calls a frame malformed.
constexpr int kMaxDepth = 8;

int hexDigit(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}

// Bytes in the character that starts with `lead`. A byte that cannot start
// one counts as a character of its own, so a broken string never stalls.
size_t characterLength(uint8_t lead) {
  if (lead < 0x80) return 1;
  if ((lead & 0xE0) == 0xC0) return 2;
  if ((lead & 0xF0) == 0xE0) return 3;
  if ((lead & 0xF8) == 0xF0) return 4;
  return 1;
}

// Collects the bytes of a decoded string into a fixed buffer, whole
// characters at a time, so a string that does not fit is cut between them.
class Writer {
 public:
  Writer(char* out, size_t size) : out_(out), size_(size) {}

  void add(uint8_t byte) {
    // Control characters would end the text early or draw as boxes.
    if (byte < 0x20 || byte == 0x7F) byte = ' ';
    if (out_ == nullptr) return;
    if (held_ > 0 && (held_ == expected_ || (byte & 0xC0) != 0x80)) flush();
    if (held_ == 0) expected_ = characterLength(byte);
    pending_[held_++] = byte;
  }

  void finish() {
    flush();
    if (out_ != nullptr && size_ > 0) out_[used_] = '\0';
  }

 private:
  void flush() {
    if (held_ == 0) return;
    // What no longer fits is dropped for good.
    if (used_ + held_ < size_) {
      memcpy(out_ + used_, pending_, held_);
      used_ += held_;
    }
    held_ = 0;
  }

  char* const out_;
  const size_t size_;
  uint8_t pending_[4] = {0};
  size_t used_ = 0;
  size_t held_ = 0;
  size_t expected_ = 0;
};

// A recursive-descent reader over the bytes of one document. Any syntax
// error poisons the parser for good, so callers only check for false.
class Parser {
 public:
  Parser(const char* json, size_t length) : cursor_(json), end_(json + length) {}

  // False once anything failed; every later call then fails too.
  bool finished() {
    if (!ok()) return false;
    space();
    return cursor_ == end_ ? true : fail();
  }

  // The next byte, or -1 at the end of the input.
  int peek() {
    if (!ok()) return -1;
    space();
    return cursor_ == end_ ? -1 : static_cast<unsigned char>(*cursor_);
  }

  // Consume c, or fail when it is not next.
  bool eat(char c) {
    if (!ok()) return false;
    space();
    if (cursor_ == end_ || *cursor_ != c) return fail();
    ++cursor_;
    return true;
  }

  // Consume c when it is next; says so either way.
  bool take(char c) {
    if (!ok()) return false;
    space();
    if (cursor_ == end_ || *cursor_ != c) return false;
    ++cursor_;
    return true;
  }

  bool word(const char* text) {
    if (!ok()) return false;
    space();
    const size_t length = strlen(text);
    if (static_cast<size_t>(end_ - cursor_) < length || memcmp(cursor_, text, length) != 0) {
      return fail();
    }
    cursor_ += length;
    return true;
  }

  // Decode a string into `out` as UTF-8, cut on a character boundary when it
  // is longer than `size`. A null `out` only checks the syntax.
  bool string(char* out, size_t size) {
    if (!eat('"')) return false;
    Writer writer(out, size);
    for (;;) {
      if (cursor_ == end_) return fail();
      const uint8_t c = static_cast<uint8_t>(*cursor_++);
      if (c == '"') break;
      if (c == '\\') {
        if (cursor_ == end_) return fail();
        const uint8_t escape = static_cast<uint8_t>(*cursor_++);
        switch (escape) {
          case '"':
          case '\\':
          case '/':
            writer.add(escape);
            break;
          case 'b':
          case 'f':
          case 'n':
          case 'r':
          case 't':
            // Whitespace the screen cannot show.
            writer.add(' ');
            break;
          case 'u':
            if (!unicodeEscape(&writer)) return false;
            break;
          default:
            return fail();
        }
      } else if (c < 0x20) {
        return fail();  // an unescaped control character
      } else {
        writer.add(c);
      }
    }
    writer.finish();
    return true;
  }

  // A string field that may also be null, which reads as empty.
  bool text(char* out, size_t size) {
    if (peek() == 'n') {
      if (!word("null")) return false;
      if (out != nullptr && size > 0) out[0] = '\0';
      return true;
    }
    return string(out, size);
  }

  bool boolean(bool* out) {
    if (peek() == 't') {
      *out = true;
      return word("true");
    }
    if (peek() == 'f') {
      *out = false;
      return word("false");
    }
    return fail();
  }

  bool real(double* out) {
    if (!ok()) return false;
    space();
    const bool negative = current() == '-';
    if (negative) ++cursor_;
    int digits = 0;
    double value = 0;
    while (current() >= '0' && current() <= '9') {
      value = value * 10 + (current() - '0');
      ++cursor_;
      ++digits;
    }
    // JSON has no leading zeros: a zero only stands alone or before a point.
    if (digits > 1 && cursor_[-digits] == '0') return fail();
    // Powers of ten still to divide out: the digits after the point, the
    // exponent with its sign flipped.
    int scale = 0;
    if (current() == '.') {
      ++cursor_;
      int fraction = 0;
      while (current() >= '0' && current() <= '9') {
        value = value * 10 + (current() - '0');
        ++cursor_;
        --scale;
        ++fraction;
      }
      if (fraction == 0) return fail();
    }
    if (digits == 0) return fail();
    if (current() == 'e' || current() == 'E') {
      ++cursor_;
      const bool negativeExponent = current() == '-';
      if (negativeExponent || current() == '+') ++cursor_;
      int exponent = 0;
      int exponentDigits = 0;
      while (current() >= '0' && current() <= '9') {
        if (exponent < 100000) exponent = exponent * 10 + (current() - '0');
        ++cursor_;
        ++exponentDigits;
      }
      if (exponentDigits == 0) return fail();
      scale += negativeExponent ? -exponent : exponent;
    }
    // Anything further from zero is out of range for every field anyway.
    if (scale > 400) scale = 400;
    if (scale < -400) scale = -400;
    while (scale > 0) {
      value *= 10;
      --scale;
    }
    while (scale < 0) {
      value /= 10;
      ++scale;
    }
    *out = negative ? -value : value;
    return true;
  }

  // A number in 0..4294967295. Anything outside stops at the nearer end, so
  // a strange value cannot wrap around into a plausible one.
  bool integer(uint32_t* out) {
    double value;
    if (!real(&value)) return false;
    if (!(value > 0.0)) value = 0.0;  // also catches NaN
    if (value > 4294967040.0) value = 4294967040.0;
    *out = static_cast<uint32_t>(value);
    return true;
  }

  // Read one value of any kind and drop it.
  bool skip(int depth) {
    if (depth > kMaxDepth) return fail();
    switch (peek()) {
      case '{':
        return object([this](const char*, int inner) { return skip(inner); }, depth);
      case '[':
        return array([this](int inner) { return skip(inner); }, depth);
      case '"':
        return string(nullptr, 0);
      case 't':
        return word("true");
      case 'f':
        return word("false");
      case 'n':
        return word("null");
      default: {
        double value;
        return real(&value);
      }
    }
  }

  // Walk an object, handing every member to `step(key, depth)`, which
  // returns false to fail the parse. Keys longer than 15 bytes are cut.
  template <typename Step>
  bool object(Step step, int depth) {
    if (!eat('{')) return false;
    if (take('}')) return true;
    for (;;) {
      if (depth > kMaxDepth) return fail();
      char key[16];
      if (!string(key, sizeof(key)) || !eat(':')) return false;
      if (!step(key, depth + 1)) return false;
      if (take(',')) continue;
      return eat('}');
    }
  }

  // Walk an array, handing every element to `step(depth)`.
  template <typename Step>
  bool array(Step step, int depth) {
    if (!eat('[')) return false;
    if (take(']')) return true;
    for (;;) {
      if (depth > kMaxDepth) return fail();
      if (!step(depth + 1)) return false;
      if (take(',')) continue;
      return eat(']');
    }
  }

 private:
  void space() {
    while (cursor_ != end_ &&
           (*cursor_ == ' ' || *cursor_ == '\t' || *cursor_ == '\n' || *cursor_ == '\r')) {
      ++cursor_;
    }
  }

  bool ok() const { return cursor_ != nullptr; }

  bool fail() {
    cursor_ = nullptr;
    return false;
  }

  char current() const { return cursor_ < end_ ? *cursor_ : '\0'; }

  // The four hex digits after a "\u", with a second escape when the first
  // one is half of a surrogate pair.
  bool unicodeEscape(Writer* writer) {
    uint32_t cp;
    if (!hex4(&cp)) return false;
    if (cp >= 0xD800 && cp <= 0xDBFF) {
      uint32_t low = 0;
      // Only a following low surrogate completes the character.
      if (end_ - cursor_ >= 6 && cursor_[0] == '\\' && cursor_[1] == 'u') {
        cursor_ += 2;
        if (!hex4(&low)) return false;
      }
      cp = low >= 0xDC00 && low <= 0xDFFF ? 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00)
                                          : 0xFFFD;
    } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
      cp = 0xFFFD;  // a low surrogate on its own
    }
    if (cp < 0x80) {
      writer->add(static_cast<uint8_t>(cp));
    } else if (cp < 0x800) {
      writer->add(static_cast<uint8_t>(0xC0 | (cp >> 6)));
      writer->add(static_cast<uint8_t>(0x80 | (cp & 0x3F)));
    } else if (cp < 0x10000) {
      writer->add(static_cast<uint8_t>(0xE0 | (cp >> 12)));
      writer->add(static_cast<uint8_t>(0x80 | ((cp >> 6) & 0x3F)));
      writer->add(static_cast<uint8_t>(0x80 | (cp & 0x3F)));
    } else {
      writer->add(static_cast<uint8_t>(0xF0 | (cp >> 18)));
      writer->add(static_cast<uint8_t>(0x80 | ((cp >> 12) & 0x3F)));
      writer->add(static_cast<uint8_t>(0x80 | ((cp >> 6) & 0x3F)));
      writer->add(static_cast<uint8_t>(0x80 | (cp & 0x3F)));
    }
    return true;
  }

  bool hex4(uint32_t* out) {
    if (end_ - cursor_ < 4) return fail();
    uint32_t value = 0;
    for (int i = 0; i < 4; ++i) {
      const int digit = hexDigit(cursor_[i]);
      if (digit < 0) return fail();
      value = value * 16 + static_cast<uint32_t>(digit);
    }
    cursor_ += 4;
    *out = value;
    return true;
  }

  const char* cursor_;
  const char* end_;
};

Page parsePage(const char* id) {
  if (strcmp(id, "progress") == 0) return Page::Progress;
  if (strcmp(id, "balance") == 0) return Page::Balance;
  if (strcmp(id, "tasks") == 0) return Page::Tasks;
  if (strcmp(id, "approvals") == 0) return Page::Approvals;
  if (strcmp(id, "clock") == 0) return Page::Clock;
  return Page::Overview;
}

Status parseStatus(const char* id) {
  if (strcmp(id, "working") == 0) return Status::Working;
  if (strcmp(id, "waiting") == 0) return Status::Waiting;
  if (strcmp(id, "approval") == 0) return Status::Approval;
  if (strcmp(id, "error") == 0) return Status::Error;
  return Status::Paused;
}

uint8_t parseRisk(const char* id) {
  if (strcmp(id, "high") == 0) return 2;
  if (strcmp(id, "medium") == 0) return 1;
  return 0;
}

// A share in per cent. Rounds the way the numbers are shown.
uint8_t toPercent(double value) {
  if (!(value > 0.0)) return 0;  // also catches NaN
  if (value >= 99.5) return 100;
  return static_cast<uint8_t>(value + 0.5);
}

// What has been read so far that is only settled once the frame is complete.
struct Context {
  bool sawConfig = false;
  bool sawSummary = false;
  bool hasPinned = false;
  Page pinned = Page::Overview;
};

DeckState* next;

bool parseConfig(Parser& p, Context* context, int depth) {
  context->sawConfig = true;
  return p.object([&p, context](const char* key, int inner) {
    if (strcmp(key, "pages") == 0) {
      return p.array([&p](int level) {
        if (next->pageCount >= kMaxPages) return p.skip(level);
        char id[12];
        if (!p.string(id, sizeof(id))) return false;
        next->pages[next->pageCount++] = parsePage(id);
        return true;
      }, inner);
    }
    if (strcmp(key, "interval") == 0) {
      uint32_t seconds;
      if (!p.integer(&seconds)) return false;
      next->intervalSecs = seconds > 3600 ? 3600 : seconds < 2 ? 2 : static_cast<uint16_t>(seconds);
      return true;
    }
    if (strcmp(key, "skipEmpty") == 0) {
      bool value;
      if (!p.boolean(&value)) return false;
      next->skipEmpty = value;
      return true;
    }
    if (strcmp(key, "pinned") == 0) {
      char id[12];
      if (!p.text(id, sizeof(id))) return false;
      // An explicit null is how the feed says that no page is pinned, which
      // is most frames: the client only sets the field when a page is pinned.
      if (id[0] == '\0') return true;
      context->pinned = parsePage(id);
      context->hasPinned = true;
      return true;
    }
    return p.skip(inner);
  }, depth);
}

bool parseSummary(Parser& p, Context* context, int depth) {
  context->sawSummary = true;
  return p.object([&p](const char* key, int inner) {
    uint32_t count = 0;
    if (strcmp(key, "working") == 0 || strcmp(key, "approval") == 0 ||
        strcmp(key, "waiting") == 0 || strcmp(key, "error") == 0 || strcmp(key, "paused") == 0) {
      if (!p.integer(&count)) return false;
      const uint16_t clamped = count > 65535 ? 65535 : static_cast<uint16_t>(count);
      if (strcmp(key, "working") == 0) next->working = clamped;
      if (strcmp(key, "approval") == 0) next->approval = clamped;
      if (strcmp(key, "waiting") == 0) next->waiting = clamped;
      if (strcmp(key, "error") == 0) next->errorCount = clamped;
      if (strcmp(key, "paused") == 0) next->paused = clamped;
      return true;
    }
    if (strcmp(key, "progress") == 0) {
      double value;
      if (!p.real(&value)) return false;
      next->progress = toPercent(value);
      return true;
    }
    if (strcmp(key, "tokensText") == 0) return p.text(next->tokens, sizeof(next->tokens));
    if (strcmp(key, "costText") == 0) return p.text(next->cost, sizeof(next->cost));
    return p.skip(inner);
  }, depth);
}

bool parseAgents(Parser& p, int depth) {
  return p.array([&p](int level) {
    if (next->agentCount >= kMaxAgents) return p.skip(level);
    AgentView& agent = next->agents[next->agentCount];
    memset(&agent, 0, sizeof(agent));
    const bool parsed = p.object([&p, &agent](const char* key, int inner) {
      char id[12];
      if (strcmp(key, "n") == 0) return p.text(agent.name, sizeof(agent.name));
      if (strcmp(key, "p") == 0) return p.text(agent.project, sizeof(agent.project));
      if (strcmp(key, "t") == 0) return p.text(agent.task, sizeof(agent.task));
      if (strcmp(key, "s") == 0) {
        if (!p.string(id, sizeof(id))) return false;
        agent.status = parseStatus(id);
        return true;
      }
      if (strcmp(key, "g") == 0) {
        double value;
        if (!p.real(&value)) return false;
        agent.progress = toPercent(value);
        return true;
      }
      if (strcmp(key, "sub") == 0) return p.boolean(&agent.subagent);
      return p.skip(inner);
    }, level);
    if (parsed) ++next->agentCount;
    return parsed;
  }, depth);
}

bool parseQuota(Parser& p, int depth) {
  return p.array([&p](int level) {
    if (next->quotaCount >= kMaxQuota) return p.skip(level);
    QuotaView& quota = next->quota[next->quotaCount];
    memset(&quota, 0, sizeof(quota));
    // The second window is optional: both fields have to arrive for the row to
    // be drawn merged, and a missing or mistyped one only leaves it single.
    bool hasValue2 = false;
    bool hasRemaining2 = false;
    const bool parsed = p.object([&p, &quota, &hasValue2, &hasRemaining2](const char* key, int inner) {
      if (strcmp(key, "l") == 0) return p.text(quota.label, sizeof(quota.label));
      if (strcmp(key, "v") == 0) return p.text(quota.value, sizeof(quota.value));
      if (strcmp(key, "u") == 0) {
        if (p.peek() == 'n') {
          if (!p.word("null")) return false;
          return true;
        }
        double value;
        if (!p.real(&value)) return false;
        quota.remaining = toPercent(value);
        quota.hasBar = true;
        return true;
      }
      if (strcmp(key, "r") == 0) {
        // Epoch milliseconds do not fit in 32 bits; the low half is enough to
        // count down from, as long as both ends of the sum wrap alike.
        if (p.peek() == 'n') return p.word("null");
        double value;
        if (!p.real(&value)) return false;
        quota.resetsAt = static_cast<uint32_t>(static_cast<uint64_t>(value > 0.0 ? value : 0.0));
        return true;
      }
      if (strcmp(key, "level") == 0) {
        uint32_t level;
        if (!p.integer(&level)) return false;
        quota.level = level > 2 ? 2 : static_cast<uint8_t>(level);
        return true;
      }
      // The weekly window of a merged row: same shapes, all optional. A value
      // of the wrong kind is skipped rather than failing the frame, so a feed
      // that only grows these fields can never blank the screen.
      if (strcmp(key, "v2") == 0) {
        const int kind = p.peek();
        if (kind < 0) return false;
        if (kind != '"' && kind != 'n') return p.skip(inner);
        if (!p.text(quota.value2, sizeof(quota.value2))) return false;
        hasValue2 = kind == '"';
        return true;
      }
      if (strcmp(key, "u2") == 0) {
        const int kind = p.peek();
        if (kind < 0) return false;
        if (kind == 'n') return p.word("null");
        if (kind != '-' && (kind < '0' || kind > '9')) return p.skip(inner);
        double value;
        if (!p.real(&value)) return false;
        quota.remaining2 = toPercent(value);
        hasRemaining2 = true;
        return true;
      }
      if (strcmp(key, "r2") == 0) {
        const int kind = p.peek();
        if (kind < 0) return false;
        if (kind == 'n') return p.word("null");
        if (kind != '-' && (kind < '0' || kind > '9')) return p.skip(inner);
        double value;
        if (!p.real(&value)) return false;
        quota.resetsAt2 = static_cast<uint32_t>(static_cast<uint64_t>(value > 0.0 ? value : 0.0));
        return true;
      }
      if (strcmp(key, "level2") == 0) {
        const int kind = p.peek();
        if (kind < 0) return false;
        if (kind == 'n') return p.word("null");
        if (kind != '-' && (kind < '0' || kind > '9')) return p.skip(inner);
        uint32_t level;
        if (!p.integer(&level)) return false;
        quota.level2 = level > 2 ? 2 : static_cast<uint8_t>(level);
        return true;
      }
      return p.skip(inner);
    }, level);
    if (parsed) {
      quota.paired = hasValue2 && hasRemaining2;
      quota.hasBar2 = hasRemaining2;
      ++next->quotaCount;
    }
    return parsed;
  }, depth);
}

bool parseApprovals(Parser& p, int depth) {
  return p.array([&p](int level) {
    if (next->approvalCount >= kMaxApprovals) return p.skip(level);
    ApprovalView& approval = next->approvals[next->approvalCount];
    memset(&approval, 0, sizeof(approval));
    const bool parsed = p.object([&p, &approval](const char* key, int inner) {
      char id[12];
      if (strcmp(key, "t") == 0) return p.text(approval.tool, sizeof(approval.tool));
      if (strcmp(key, "p") == 0) return p.text(approval.project, sizeof(approval.project));
      if (strcmp(key, "c") == 0) return p.text(approval.command, sizeof(approval.command));
      if (strcmp(key, "a") == 0) return p.integer(&approval.createdAt);
      if (strcmp(key, "r") == 0) {
        if (!p.string(id, sizeof(id))) return false;
        approval.risk = parseRisk(id);
        return true;
      }
      return p.skip(inner);
    }, level);
    if (parsed) ++next->approvalCount;
    return parsed;
  }, depth);
}

// The optional weather block: {"c": city, "t": °C, "w": WMO code}. Absent,
// null, or any value of the wrong kind leaves the frame without weather; a
// forecast can never make the rest of the status unreadable. City and
// temperature are required together, the condition code is not.
bool parseWeather(Parser& p, int depth) {
  if (p.peek() != '{') return p.skip(depth);

  WeatherView& weather = next->weather;
  bool hasCity = false;
  bool hasTemp = false;
  const bool parsed = p.object([&p, &weather, &hasCity, &hasTemp](const char* key, int inner) {
    if (strcmp(key, "c") == 0) {
      const int kind = p.peek();
      if (kind < 0) return false;
      if (kind != '"' && kind != 'n') return p.skip(inner);
      if (!p.text(weather.city, sizeof(weather.city))) return false;
      hasCity = weather.city[0] != '\0';
      return true;
    }
    if (strcmp(key, "t") == 0) {
      const int kind = p.peek();
      if (kind < 0) return false;
      if (kind != '-' && (kind < '0' || kind > '9')) return p.skip(inner);
      double value;
      if (!p.real(&value)) return false;
      // Clamp to what the clock line can show; NaN lands on the cold end.
      if (!(value > -99.0)) value = -99.0;
      if (value > 99.0) value = 99.0;
      weather.tempC = static_cast<int16_t>(value);
      hasTemp = true;
      return true;
    }
    if (strcmp(key, "w") == 0) {
      const int kind = p.peek();
      if (kind < 0) return false;
      if (kind != '-' && (kind < '0' || kind > '9')) return p.skip(inner);
      uint32_t code;
      if (!p.integer(&code)) return false;
      weather.code = code > 255 ? 255 : static_cast<uint8_t>(code);
      return true;
    }
    return p.skip(inner);
  }, depth);
  weather.valid = parsed && hasCity && hasTemp;
  if (!weather.valid) {
    weather.city[0] = '\0';
    weather.tempC = 0;
    weather.code = 0;
  }
  return parsed;
}

}  // namespace

const char* pageId(Page page) {
  switch (page) {
    case Page::Progress:
      return "progress";
    case Page::Balance:
      return "balance";
    case Page::Tasks:
      return "tasks";
    case Page::Approvals:
      return "approvals";
    case Page::Clock:
      return "clock";
    default:
      return "overview";
  }
}

bool parseFeed(const char* json, size_t length, DeckState* state) {
  // Built aside and moved over whole, so a half-read frame never reaches the
  // screen. Static because it is far too large for the ESP8266 task stack.
  static DeckState staged;
  memset(&staged, 0, sizeof(staged));
  staged.pinned = -1;
  staged.intervalSecs = 5;
  next = &staged;

  Parser parser(json, length);
  Context context;
  const bool parsed = parser.object([&parser, &context](const char* key, int inner) {
        if (strcmp(key, "cfg") == 0) return parseConfig(parser, &context, inner);
        if (strcmp(key, "summary") == 0) return parseSummary(parser, &context, inner);
        if (strcmp(key, "agents") == 0) return parseAgents(parser, inner);
        if (strcmp(key, "quota") == 0) return parseQuota(parser, inner);
        if (strcmp(key, "approvals") == 0) return parseApprovals(parser, inner);
        if (strcmp(key, "weather") == 0) return parseWeather(parser, inner);
        if (strcmp(key, "rev") == 0) return parser.integer(&staged.rev);
        if (strcmp(key, "now") == 0) return parser.integer(&staged.serverTime);
        if (strcmp(key, "tz") == 0) {
          double value;
          if (!parser.real(&value)) return false;
          // Minutes east of UTC, in the range a 16-bit field can hold.
          if (value > 1500) value = 1500;
          if (value < -1500) value = -1500;
          staged.tzMinutes = static_cast<int16_t>(value);
          return true;
        }
        return parser.skip(inner);
      }, 0) &&
                      parser.finished();
  if (!parsed || !context.sawConfig || !context.sawSummary) return false;

  if (context.hasPinned) {
    for (uint8_t i = 0; i < staged.pageCount; ++i) {
      if (staged.pages[i] == context.pinned) staged.pinned = static_cast<int8_t>(i);
    }
    // A pinned page that is not in the rotation is ignored: a page the user
    // turned off must not come back just because it was pinned before.
  }
  if (staged.tokens[0] == '\0') memcpy(staged.tokens, "0", 2);

  staged.valid = true;
  *state = staged;
  return true;
}

}  // namespace deck
