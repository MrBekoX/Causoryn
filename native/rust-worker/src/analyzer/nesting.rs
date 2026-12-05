//! Linear pre-parse guard. `syn` and every pass behind it recurse once per nesting level, so a
//! hostile file (`{{{{...`, `((((...`, `&&&&...`, `return return ...`) could overflow the stack
//! and kill the worker. The scan rejects a file that exceeds one of three bounds; the caller
//! reports a per-file diagnostic and analyzes the other files normally.
//!
//! - Bracket depth, plus open angle brackets (`Vec<Vec<...>>`), at most `MAX_NESTING`. Angle
//!   brackets are counted per bracket level and forgotten at `;`, at `=>` and when their level
//!   closes. A `<` with whitespace on both sides (`a < b`, `a << 1`) is almost always a
//!   comparison or shift and is counted against the much looser `MAX_LOOSE_ANGLES` instead.
//! - A chain of prefix operators (`&mut &mut ...`, `!!!!x`, `||||`), at most `MAX_NESTING`.
//! - Tokens between two of `;` `,` `{` `}`, at most `MAX_TOKEN_RUN`: every other recursive
//!   shape (`return return ...`, `|a| |a| ...`, `fn() -> fn() -> ...`, `&'a &'a ...`) needs at
//!   least one token per level and no separator.
//!
//! Strings, raw strings, char literals, lifetimes and (nested) comments are skipped with the
//! Rust lexing rules so their contents never count. Residual: constructs this scan does not
//! model as nesting (long `a.b().c()` method chains, which are iterative in syn but quadratic
//! in `span_lines`) are bounded only by the token run and the 2 MiB file limit.

/// Deepest bracket nesting, or longest prefix-operator chain, a file may contain.
pub(super) const MAX_NESTING: usize = 2000;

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

/// Open brackets plus open angle brackets, per bracket level (see the module docs).
struct Depth {
    depth: usize,
    angle_at: Vec<usize>,
    loose_at: Vec<usize>,
    angles: usize,
    loose: usize,
}

impl Depth {
    fn new() -> Self {
        Depth {
            depth: 0,
            angle_at: vec![0],
            loose_at: vec![0],
            angles: 0,
            loose: 0,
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
            self.depth -= 1;
        }
    }

    /// A `<` that opens generic arguments (or cannot be told from them).
    fn less(&mut self) {
        self.angle_at[self.depth] += 1;
        self.angles += 1;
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
fn angle_open(b: &[u8], i: usize, level: &mut Depth) -> usize {
    let run = b[i..].iter().take_while(|&&x| x == b'<').count();
    let before_space = i == 0 || b[i - 1].is_ascii_whitespace();
    let after = b.get(i + run);
    if after == Some(&b'=') {
        // `<=` / `<<=` compare or assign; they open nothing.
        return i + run;
    }
    if run <= 2 && before_space && after.is_none_or(|x| x.is_ascii_whitespace()) {
        level.less_spaced();
        return i + run;
    }
    level.less();
    i + 1
}

/// Whether `src` nests deeper than the bounds in the module docs.
pub(super) fn exceeds_nesting(src: &str) -> bool {
    let b = src.as_bytes();
    let (mut i, mut chain, mut tokens) = (0, 0usize, 0usize);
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
        tokens += 1;
        if tokens > MAX_TOKEN_RUN {
            return true;
        }
        if matches!(c, b'r' | b'b' | b'c') {
            if let Some(end) = raw_string_end(b, i) {
                (chain, i) = (0, end);
                continue;
            }
        }
        if is_ident(c) {
            // Identifiers, keywords and numbers. The keywords that sit inside a prefix-operator
            // chain (`&mut &mut`, `*const *const`) do not break it.
            let end = i + b[i..].iter().take_while(|&&x| is_ident(x)).count();
            if !matches!(
                &b[i..end],
                b"mut" | b"const" | b"dyn" | b"ref" | b"box" | b"move"
            ) {
                chain = 0;
            }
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
                i = skip_string(b, i + 1);
                continue;
            }
            b'\'' => {
                i = skip_quote(b, i);
                continue;
            }
            b'(' | b'[' => level.open(),
            b')' | b']' => level.close(),
            b'{' => {
                level.open();
                tokens = 0;
            }
            b'}' => {
                level.close();
                tokens = 0;
            }
            b';' | b',' => {
                if c == b';' {
                    level.forget_angles();
                }
                tokens = 0;
            }
            b'<' => {
                let next = angle_open(b, i, &mut level);
                chain += next.saturating_sub(i + 1);
                if level.too_deep() || chain > MAX_NESTING {
                    return true;
                }
                i = next;
                continue;
            }
            // `->` is not a closing angle bracket; `=>` ends whatever angle brackets were open.
            b'>' => match b.get(i.wrapping_sub(1)) {
                Some(b'-') => {}
                Some(b'=') => level.forget_angles(),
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
