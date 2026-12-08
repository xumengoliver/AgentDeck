// UTF-8 text on a Canvas, drawn from the bundled pixel font at integer
// scales. Pure C++ so the host preview harness can exercise it too.
#pragma once

#include <stddef.h>
#include <stdint.h>

#include "canvas.h"

namespace decktext {

// Decode one UTF-8 sequence at *text and move *text past it. Invalid bytes
// decode to U+FFFD one byte at a time, so a corrupt string cannot stall.
uint32_t nextChar(const char** text);

// Advance width in pixels at scale 1.
int measure(const char* text);

// Draw text with its baseline at y, in fg on bg. Returns the x just past the
// last glyph. Anything past the screen edge is clipped by the canvas.
int draw(deck::Canvas& canvas, int x, int y, const char* text, uint8_t scale, deck::Color fg,
         deck::Color bg);

// draw for the bytes from begin up to end.
int drawSpan(deck::Canvas& canvas, int x, int y, const char* begin, const char* end,
             uint8_t scale, deck::Color fg, deck::Color bg);

// Where the next wrapped line of `text` starts: as much as fits in
// `maxWidth` pixels, breaking after a space when one falls inside the line
// and otherwise at any character.
const char* wrapLine(const char* text, uint8_t scale, int maxWidth);

// Draw text cut to `maxWidth` pixels; an ellipsis replaces whatever does not
// fit, on a character boundary. Returns the x just past what was drawn.
int drawFitted(deck::Canvas& canvas, int x, int y, const char* text, uint8_t scale, int maxWidth,
               deck::Color fg, deck::Color bg);

// drawFitted with the text's right edge at x. Returns the x where it starts.
int drawFittedRight(deck::Canvas& canvas, int right, int y, const char* text, uint8_t scale,
                    int maxWidth, deck::Color fg, deck::Color bg);

// Draw text centered on `centerX`. Returns the x just past the text.
int drawCentered(deck::Canvas& canvas, int centerX, int y, const char* text, uint8_t scale,
                 deck::Color fg, deck::Color bg);

}  // namespace decktext
