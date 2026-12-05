//! Linear pre-parse guard. `syn` and every pass behind it recurse once per nesting level, so a
//! hostile file (`{{{{...`, `((((...`, `&&&&...`, `return return ...`) could overflow the stack
//! and kill the worker. The scan rejects a file that exceeds one of three bounds; the caller
//! reports a per-file diagnostic and analyzes the other files normally.
//!
//! - Bracket depth, plus open angle brackets (`Vec<Vec<...>>`), at most `MAX_NESTING`. Angle
//!   brackets are counted per bracket level and forgotten at `;`, at `=>` and when their level
//!   closes. A `<` with whitespace on both sides (`a < b`, `a << 1`) is almost always a
//!   comparison or shift and is counted against the much looser `MAX_LOOSE_ANGLES` instead,
//!   unless it follows the `for` keyword or is followed by a lifetime (`for < 'a, 'b > fn()`),
//!   which a comparison never is. A run of `<` bytes is handled in one step.
//! - A chain of prefix operators (`&mut &mut ...`, `!!!!x`, `||||`), at most `MAX_NESTING`.
//! - Tokens of the runs that are open at one moment, at most `MAX_TOKEN_RUN`: every other
//!   recursive shape (`return return ...`, `|a| |a| ...`, `fn() -> fn() -> ...`, `&'a &'a ...`)
//!   needs at least one token per level and no separator at its own level. A token belongs to
//!   the run of the bracket level it sits in; `;` ends the run of its level, `{` and `}` end
//!   the run of the level around them, and `,` ends it unless the comma sits inside an open
//!   angle bracket (`for<'a, 'b> fn() -> ...`) or inside a closure parameter list
//!   (`|a, b| |a, b|`). So a separator inside a pair of brackets (`fn(u8,) -> ...`) restarts
//!   only the run of that pair, which has closed again by the time the chain continues.
//! - Whether a lone `|` opens a closure parameter list is decided from the token before it, not
//!   from pipe parity (a stray bit-or would invert parity): after an operand (an identifier
//!   that is not an expression-starting keyword, a literal, `)`, `]`, `}`, `?`) it is a binary
//!   `|` and opens nothing (`[A | B, 1, 1, ...]`); anywhere else (after an operator, `(`, `[`,
//!   `,`, `=`, `=>`, `{`, `;`, `move`, `return`, at the start) it opens a parameter list, which
//!   the next lone `|` of the same bracket level closes. `;`, `=>` and the end of the level
//!   also end it.
//!
//!   Tradeoff: a chain whose only separators sit inside brackets (`fn(u8,) -> fn(u8,) -> ...`)
//!   is bounded by the token run of its own level alone, so such a chain of about 4 tokens per
//!   link is limited to roughly 5,000 links. There is no comma-blind token limit: a flat table
//!   of any number of `1, ` elements is accepted.
//! - Closures started on one bracket level since its last `,`, `;` or `=>` (a `,` inside a
//!   parameter list or angle bracket does not count as a separator), at most `MAX_CLOSURES`.
//!   A block body restarts the token run at its `{` and `}`, so `|| {} | || {} | ...` is bounded
//!   by neither the run nor a separator; the closure count bounds it. A closure is a `|`
//!   that opens a parameter list, or a `||` that does not follow an operand (`a || b` is a
//!   logical or). Closures in arrays and calls are separated by `,`, match arms by `=>`, `let`
//!   statements by `;`, and iterator closures sit in their own parentheses.
//!
//! Strings, raw strings, char literals, lifetimes and (nested) comments are skipped with the
//! Rust lexing rules so their contents never count. Residual: constructs this scan does not
//! model as nesting (long `a.b().c()` method chains, which are iterative in syn but quadratic
//! in `span_lines`) are bounded only by the token run and the 2 MiB file limit.

/// Deepest bracket nesting, or longest prefix-operator chain, a file may contain.
pub(super) const MAX_NESTING: usize = 2000;

/// Most closures that may start on one bracket level without a `,` / `;` / `=>` between them
/// (`|| {} | || {} | ...`). Measured on the release worker: such chains overflow the stack at
/// 38 800 to 41 600 links, so 2 000 keeps a 19x margin; real code writes a `,`, `;` or a `=>`
/// between closures, or puts each one in its own pair of brackets (`.map(|x| x)`).
const MAX_CLOSURES: usize = 2_000;

/// Most tokens between two statement / item / element separators (see `MAX_LOOSE_ANGLES` for
/// the measurements behind it).
pub(super) const MAX_TOKEN_RUN: usize = 20_000;

/// Bound for brackets plus every `<` that merely looks like a comparison. Measured on the
/// release worker: `Vec < Vec < ...` survives 30 000 levels and overflows the stack at 40 000;
/// `return return ...` survives 80 000 tokens, closure and `fn() ->` chains 40 000 levels
/// (120 000 tokens). Both limits keep a 3x-4x margin.
const MAX_LOOSE_ANGLES: usize = 10_000;

fn is_ident(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Index just past the raw string starting at `i` (`r"`, `r#"`, `br#"`, `cr"`), if one starts there.
fn raw_string_end(b: &[u8], i: usize) -> Option<usize> {
    if i > 0 && is_ident(b[i - 1]) {
        return None;
    }
    let j = if matches!(b[i], b'b' | b'c') {
        i + 1
    } else {
        i
    };
    if b.get(j) != Some(&b'r') {
        return None;
    }
    let hashes = b[j + 1..].iter().take_while(|&&x| x == b'#').count();
    let quote = j + 1 + hashes;
    if b.get(quote) != Some(&b'"') {
        return None;
    }
    let mut k = quote + 1;
    while k < b.len() {
        // The hashes are only compared behind a `"`, and the comparison stops at the first
        // mismatch, so an unterminated raw string costs one pass (not one pass per byte).
        if b[k] == b'"' && closes_raw_string(b, k + 1, hashes) {
            return Some(k + 1 + hashes);
        }
        k += 1;
    }
    Some(b.len())
}

/// Whether exactly `hashes` `#` bytes start at `from` (the tail of a raw string's delimiter).
fn closes_raw_string(b: &[u8], from: usize, hashes: usize) -> bool {
    b.get(from..from + hashes)
        .is_some_and(|tail| tail.iter().all(|&x| x == b'#'))
}

fn skip_string(b: &[u8], mut i: usize) -> usize {
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'"' => return i + 1,
            _ => i += 1,
        }
    }
    b.len()
}

/// Index after the char literal at `i` (`'x'`, `'\n'`); a lifetime or label advances one byte.
fn skip_quote(b: &[u8], i: usize) -> usize {
    match b.get(i + 1) {
        Some(&b'\\') => {
            let mut j = i + 3;
            while j < b.len() && b[j] != b'\'' && b[j] != b'\n' {
                j += 1;
            }
            (j + 1).min(b.len())
        }
        Some(&first) => {
            let width = match first {
                0..=0x7f => 1,
                0xc0..=0xdf => 2,
                0xe0..=0xef => 3,
                _ => 4,
            };
            if b.get(i + 1 + width) == Some(&b'\'') {
                i + 2 + width
            } else {
                i + 1
            }
        }
        None => i + 1,
    }
}

fn skip_block_comment(b: &[u8], mut i: usize) -> usize {
    let mut level = 1;
    i += 2;
    while i < b.len() && level > 0 {
        if b[i] == b'/' && b.get(i + 1) == Some(&b'*') {
            level += 1;
            i += 2;
        } else if b[i] == b'*' && b.get(i + 1) == Some(&b'/') {
            level -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

/// Open brackets plus open angle brackets, per bracket level, and the token runs of the open
/// levels (see the module docs).
struct Depth {
    depth: usize,
    angle_at: Vec<usize>,
    loose_at: Vec<usize>,
    angles: usize,
    loose: usize,
    /// Tokens since the last separator of each bracket level.
    run_at: Vec<usize>,
    /// Whether a closure parameter list (`|a, b|`) is open on the level.
    pipe_at: Vec<bool>,
    /// Closures opened on each level since its last `,` / `;` / `=>`.
    closures_at: Vec<usize>,
    /// The sum of `run_at` over the open levels: the recursion a chain can build up.
    run: usize,
}

impl Depth {
    fn new() -> Self {
        Depth {
            depth: 0,
            angle_at: vec![0],
            loose_at: vec![0],
            angles: 0,
            loose: 0,
            run_at: vec![0],
            pipe_at: vec![false],
            closures_at: vec![0],
            run: 0,
        }
    }

    fn too_deep(&self) -> bool {
        let strict = self.depth + self.angles;
        strict > MAX_NESTING || strict + self.loose > MAX_LOOSE_ANGLES
    }

    fn open(&mut self) {
        self.depth += 1;
        if self.angle_at.len() <= self.depth {
            self.angle_at.push(0);
            self.loose_at.push(0);
            self.run_at.push(0);
            self.pipe_at.push(false);
            self.closures_at.push(0);
        }
    }

    fn forget_angles(&mut self) {
        self.angles -= self.angle_at[self.depth];
        self.loose -= self.loose_at[self.depth];
        self.angle_at[self.depth] = 0;
        self.loose_at[self.depth] = 0;
    }

    fn close(&mut self) {
        if self.depth > 0 {
            self.forget_angles();
            self.end_run();
            self.pipe_at[self.depth] = false;
            self.closures_at[self.depth] = 0;
            self.depth -= 1;
        }
    }

    /// Counts one token against the run of the current level; whether the open runs are too long.
    fn token(&mut self) -> bool {
        self.tokens(1)
    }

    /// Counts `count` tokens at once (a run of `<` bytes).
    fn tokens(&mut self, count: usize) -> bool {
        self.run_at[self.depth] += count;
        self.run += count;
        self.run > MAX_TOKEN_RUN
    }

    /// Ends the run of the current level (not those of the levels around it).
    fn end_run(&mut self) {
        self.run -= self.run_at[self.depth];
        self.run_at[self.depth] = 0;
    }

    /// A `,`: ends the run unless it separates generic arguments or closure parameters, which
    /// are part of a chain such as `for<'a, 'b> fn() -> ...` or `|a, b| |a, b| ...`.
    fn comma(&mut self) {
        if self.angle_at[self.depth] == 0 && !self.pipe_at[self.depth] {
            self.end_run();
            self.closures_at[self.depth] = 0;
        }
    }

    /// A `;`: ends the statement, and with it the run, the open angle brackets and any pipe.
    fn semicolon(&mut self) {
        self.forget_angles();
        self.end_run();
        self.pipe_at[self.depth] = false;
        self.closures_at[self.depth] = 0;
    }

    /// A `=>`: the pattern (and with it any bit-or) of a match arm is over.
    fn fat_arrow(&mut self) {
        self.forget_angles();
        self.pipe_at[self.depth] = false;
        self.closures_at[self.depth] = 0;
    }

    /// A single `|` (not `||`, `|=`). It closes an open closure parameter list; otherwise it is
    /// a binary `|` when the token before it was an operand, and opens a parameter list (a
    /// closure) when it was not. Whether there are too many closures on the level.
    fn pipe(&mut self, after_operand: bool) -> bool {
        if self.pipe_at[self.depth] {
            self.pipe_at[self.depth] = false;
            false
        } else if after_operand {
            false
        } else {
            self.pipe_at[self.depth] = true;
            self.closure()
        }
    }

    /// A closure starts on this level (`||` has no parameter list). Closures are bounded per
    /// level because a block body (`|| {} | || {} | ...`) restarts the token run, so neither
    /// the run nor a separator limits such a chain. Whether there are too many.
    fn closure(&mut self) -> bool {
        self.closures_at[self.depth] += 1;
        self.closures_at[self.depth] > MAX_CLOSURES
    }

    /// `count` consecutive `<` that open generic arguments (or cannot be told from them).
    fn less(&mut self, count: usize) {
        self.angle_at[self.depth] += count;
        self.angles += count;
    }

    /// A `<` with whitespace on both sides: a comparison or shift in all but hostile input.
    fn less_spaced(&mut self) {
        self.loose_at[self.depth] += 1;
        self.loose += 1;
    }

    fn greater(&mut self) {
        if self.angle_at[self.depth] > 0 {
            self.angle_at[self.depth] -= 1;
            self.angles -= 1;
        } else if self.loose_at[self.depth] > 0 {
            self.loose_at[self.depth] -= 1;
            self.loose -= 1;
        }
    }
}

/// Handles the `<` at `i`; returns the index to continue from and the chain increment.
fn angle_open(b: &[u8], i: usize, level: &mut Depth, after_for: bool) -> usize {
    let run = b[i..].iter().take_while(|&&x| x == b'<').count();
    let before_space = i == 0 || b[i - 1].is_ascii_whitespace();
    let after = b.get(i + run);
    if after == Some(&b'=') {
        // `<=` / `<<=` compare or assign; they open nothing.
        return i + run;
    }
    let spaced = run <= 2 && before_space && after.is_none_or(|x| x.is_ascii_whitespace());
    if spaced && !after_for && !lifetime_follows(b, i + run) {
        level.less_spaced();
        return i + run;
    }
    // The whole run at once: rescanning it from every byte would be quadratic.
    level.less(run);
    i + run
}

/// Whether the next token after the whitespace at `from` is a lifetime (`'a`), which only
/// generic arguments and binders (`for < 'a >`) contain, never a comparison.
fn lifetime_follows(b: &[u8], from: usize) -> bool {
    let start = from
        + b[from.min(b.len())..]
            .iter()
            .take_while(|x| x.is_ascii_whitespace())
            .count();
    b.get(start) == Some(&b'\'') && skip_quote(b, start) == start + 1
}

/// Expression-starting keywords: a `|` after one of them cannot be a binary `|`.
fn starts_expression(word: &[u8]) -> bool {
    matches!(
        word,
        b"move"
            | b"return"
            | b"break"
            | b"yield"
            | b"async"
            | b"static"
            | b"in"
            | b"if"
            | b"else"
            | b"while"
            | b"match"
            | b"let"
            | b"loop"
            | b"unsafe"
            | b"const"
            | b"box"
            | b"mut"
            | b"ref"
            | b"dyn"
            | b"impl"
            | b"where"
            | b"for"
    )
}

/// Whether `src` nests deeper than the bounds in the module docs.
pub(super) fn exceeds_nesting(src: &str) -> bool {
    let b = src.as_bytes();
    let (mut i, mut chain) = (0, 0usize);
    let (mut after_operand, mut after_for) = (false, false);
    let mut level = Depth::new();
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if c == b'/' && b.get(i + 1) == Some(&b'/') {
            i += b[i..]
                .iter()
                .position(|&x| x == b'\n')
                .unwrap_or(b.len() - i);
            continue;
        }
        if c == b'/' && b.get(i + 1) == Some(&b'*') {
            i = skip_block_comment(b, i);
            continue;
        }
        if level.token() {
            return true;
        }
        // What the previous token was (see the module docs for `|`, and `for <` for angles).
        let (was_operand, was_for) = (after_operand, after_for);
        (after_operand, after_for) = (false, false);
        if matches!(c, b'r' | b'b' | b'c') {
            if let Some(end) = raw_string_end(b, i) {
                (chain, i, after_operand) = (0, end, true);
                continue;
            }
        }
        if is_ident(c) {
            // Identifiers, keywords and numbers. The keywords that sit inside a prefix-operator
            // chain (`&mut &mut`, `*const *const`) do not break it.
            let end = i + b[i..].iter().take_while(|&&x| is_ident(x)).count();
            let word = &b[i..end];
            if !matches!(word, b"mut" | b"const" | b"dyn" | b"ref" | b"box" | b"move") {
                chain = 0;
            }
            after_operand = !starts_expression(word);
            after_for = word == b"for";
            i = end;
            continue;
        }
        // A chain of prefix operators recurses once per link.
        chain = if matches!(c, b'&' | b'|' | b'!' | b'-' | b'*' | b'<') {
            chain + 1
        } else {
            0
        };
        if chain > MAX_NESTING {
            return true;
        }
        match c {
            b'"' => {
                (i, after_operand) = (skip_string(b, i + 1), true);
                continue;
            }
            b'\'' => {
                let next = skip_quote(b, i);
                // A char literal is an operand; a lifetime or label (one byte) is not.
                (i, after_operand) = (next, next > i + 1);
                continue;
            }
            b'(' | b'[' => level.open(),
            b')' | b']' => {
                level.close();
                after_operand = true;
            }
            b'{' => {
                level.end_run();
                level.open();
            }
            b'}' => {
                level.close();
                level.end_run();
                after_operand = true;
            }
            b';' => level.semicolon(),
            b',' => level.comma(),
            b'?' => after_operand = true,
            b'|' => {
                let (before, after) = (b.get(i.wrapping_sub(1)), b.get(i + 1));
                let lone = before != Some(&b'|') && !matches!(after, Some(b'|' | b'='));
                // `||` after an operand is a logical or; elsewhere it is a closure without
                // parameters.
                let empty_closure = before != Some(&b'|')
                    && after == Some(&b'|')
                    && !matches!(b.get(i + 2), Some(b'|' | b'='))
                    && !was_operand;
                if (lone && level.pipe(was_operand)) || (empty_closure && level.closure()) {
                    return true;
                }
            }
            b'<' => {
                let next = angle_open(b, i, &mut level, was_for);
                chain += next.saturating_sub(i + 1);
                if level.tokens(next.saturating_sub(i + 1))
                    || level.too_deep()
                    || chain > MAX_NESTING
                {
                    return true;
                }
                i = next;
                continue;
            }
            // `->` is not a closing angle bracket; `=>` ends whatever angle brackets were open.
            b'>' => match b.get(i.wrapping_sub(1)) {
                Some(b'-') => {}
                Some(b'=') => level.fat_arrow(),
                _ => level.greater(),
            },
            _ => {}
        }
        if level.too_deep() {
            return true;
        }
        i += 1;
    }
    false
}
