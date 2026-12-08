//! Shapes for precise mode, in a binary target of its own so that no existing file has to declare it as a module.

/// A type with a constructor and a field.
pub struct Widget {
    pub size: i32,
}

impl Widget {
    pub fn new(size: i32) -> Widget {
        Widget { size }
    }
}

/// An enum with a member.
pub enum Color {
    Red,
    Blue,
}

pub type Sizes = Vec<Widget>;

macro_rules! twice {
    ($e:expr) => {
        $e * 2
    };
}

pub fn identity<T>(v: T) -> T {
    v
}

pub fn apply(v: i32, f: fn(i32) -> i32) -> i32 {
    f(v)
}

pub fn double(n: i32) -> i32 {
    n * 2
}

pub fn widgets() -> Vec<Widget> {
    Vec::new()
}

pub fn build() -> i32 {
    let w = Widget::new(3);
    let size = w.size;
    let c = Color::Blue;
    let mut total = apply(size, double);
    if let Color::Blue = c {
        total += 1;
    }
    total += identity::<i32>(total);
    total + twice!(total)
}

pub fn outer() -> i32 {
    fn inner() -> i32 {
        double(1)
    }
    inner()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn builds() {
        assert!(build() > 0);
    }
}

fn main() {
    let _ = build() + outer();
    let _ = widgets();
}
