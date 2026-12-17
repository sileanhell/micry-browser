"""micrybrowser-human — Human-like keyboard input: key timing shared by the
humanize engine's typist."""

from __future__ import annotations

import math
import random
from typing import Optional

from .config import HumanConfig, rand_log, rand_lognormal, rand_range

SHIFT_SYMBOLS = frozenset('@#!$%^&*()_+{}|:"<>?~')

NEARBY_KEYS = {
    'a': 'sqwz', 'b': 'vghn', 'c': 'xdfv', 'd': 'sfecx', 'e': 'wrsdf',
    'f': 'dgrtcv', 'g': 'fhtyb', 'h': 'gjybn', 'i': 'ujko', 'j': 'hkunm',
    'k': 'jloi', 'l': 'kop', 'm': 'njk', 'n': 'bhjm', 'o': 'iklp',
    'p': 'ol', 'q': 'wa', 'r': 'edft', 's': 'awedxz', 't': 'rfgy',
    'u': 'yhji', 'v': 'cfgb', 'w': 'qase', 'x': 'zsdc', 'y': 'tghu',
    'z': 'asx',
    # Digits stay digits: a letter typo is rejected by <input type=number>,
    # so the correcting Backspace would delete the previous real digit (#573).
    '1': '2', '2': '13', '3': '24', '4': '35', '5': '46',
    '6': '57', '7': '68', '8': '79', '9': '80', '0': '9',
}

# CDP key code for each shift symbol's physical key.
_SHIFT_SYMBOL_CODES: dict[str, str] = {
    '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4',
    '%': 'Digit5', '^': 'Digit6', '&': 'Digit7', '*': 'Digit8',
    '(': 'Digit9', ')': 'Digit0', '_': 'Minus', '+': 'Equal',
    '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash',
    ':': 'Semicolon', '"': 'Quote', '<': 'Comma', '>': 'Period',
    '?': 'Slash', '~': 'Backquote',
}

# Physical key of each unshifted digit / punctuation character, so a shift
# symbol and its base character ("1" and "!") count as the same key.
_BASE_KEY_CODES: dict[str, str] = {
    '1': 'Digit1', '2': 'Digit2', '3': 'Digit3', '4': 'Digit4', '5': 'Digit5',
    '6': 'Digit6', '7': 'Digit7', '8': 'Digit8', '9': 'Digit9', '0': 'Digit0',
    '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
    '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma',
    '.': 'Period', '/': 'Slash', '`': 'Backquote',
}


def physical_key(ch: str) -> str:
    """The physical key that types ``ch``: "x" and "X" are one key, so are
    "1" and "!". Used so a key never goes down while it is still held."""
    return _SHIFT_SYMBOL_CODES.get(ch) or _BASE_KEY_CODES.get(ch) or ch.lower()


# Windows virtual key codes for Input.dispatchKeyEvent.
_SHIFT_SYMBOL_KEYCODES: dict[str, int] = {
    '!': 49, '@': 50, '#': 51, '$': 52, '%': 53,
    '^': 54, '&': 55, '*': 56, '(': 57, ')': 48,
    '_': 189, '+': 187, '{': 219, '}': 221, '|': 220,
    ':': 186, '"': 222, '<': 188, '>': 190, '?': 191,
    '~': 192,
}


# ---------------------------------------------------------------------------
# Key timing (shared by the humanize engine)
# ---------------------------------------------------------------------------
#
# Numbers come from the 136M Keystrokes data (Dhakal et al., CHI 2018):
# letters typed with the other hand follow ~20% faster than letters of the
# same hand, a repeated letter (same finger) is slower, and the first letter
# of a word (after a space) is the slowest. People commonly press the next
# key before letting go of the previous one (rollover).

_LEFT_HAND = frozenset("qwertasdfgzxcvb`12345~!@#$%")


def _hand(ch: str) -> Optional[str]:
    c = ch.lower()
    if not c or not c.isascii() or c.isspace():
        return None
    return "L" if c in _LEFT_HAND else "R"


def gap_factor(prev: str, ch: str) -> float:
    """How much slower / faster than average the press of ``ch`` follows
    ``prev`` (the previous typed character)."""
    if not prev:
        return 1.0
    if prev == " ":
        return 1.3
    if ch == " ":
        return 0.9
    if prev.lower() == ch.lower():
        return 1.05
    hp, hc = _hand(prev), _hand(ch)
    if hp and hc:
        return 0.85 if hp != hc else 1.1
    return 1.0


def key_gap(cfg: HumanConfig, prev: str, ch: str) -> float:
    """Milliseconds from the press of ``prev`` to the press of ``ch``
    (log-normal around ``typing_delay``, plus occasional thinking pauses
    before words)."""
    median = max(1.0, cfg.typing_delay * gap_factor(prev, ch))
    spread = max(0.0, cfg.typing_delay_spread)
    sigma = math.log1p(spread / cfg.typing_delay) if cfg.typing_delay > 0 else 0.0
    gap = rand_lognormal(median, sigma)
    word_start = prev == " " or prev == ""
    chance = cfg.typing_pause_chance * (1.0 if word_start else 0.1)
    if chance > 0 and random.random() < chance:
        gap += rand_range(cfg.typing_pause_range)
    return max(15.0, gap)


def key_hold(cfg: HumanConfig) -> float:
    """How long one key stays down (ms)."""
    return max(1.0, rand_log(cfg.key_hold))
