//! Shapes for precise mode: tuple structs built by a call and taken apart by patterns, traits and generics.

use precise_macros::{same, traced, Describe};
use std::fmt;

/// A tuple struct. Built by [`Meters::new`], or read with [`unwrap_meters`]; see also [`Area`].
pub struct Meters(pub f64);

/// A tuple struct with a type parameter, as an extractor is.
pub struct Wrap<T>(pub T);

/// A unit struct, with a derive from the fixture's own macros.
#[derive(Describe)]
pub struct Marker;

/// An enum with tuple, struct and unit variants.
pub enum Shape {
    Circle(f64),
    Square { side: f64 },
    Empty,
}

/// A trait with a provided method.
pub trait Area {
    fn area(&self) -> f64;

    fn describe(&self) -> String {
        format!("{}", self.area())
    }
}

impl Area for Shape {
    fn area(&self) -> f64 {
        match self {
            Shape::Circle(r) => r * r * 3.0,
            Shape::Square { side } => side * side,
            Shape::Empty => 0.0,
        }
    }
}

impl Default for Shape {
    fn default() -> Self {
        Shape::Empty
    }
}

impl Meters {
    pub fn new(v: f64) -> Self {
        Self(v)
    }

    pub fn double(&self) -> Meters {
        Meters(self.0 * 2.0)
    }
}

impl fmt::Display for Meters {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}m", self.0)
    }
}

pub fn unwrap_meters(Wrap(m): Wrap<Meters>) -> f64 {
    let Meters(v) = m;
    v
}

pub fn first(items: &[Meters]) -> f64 {
    if let Some(Meters(v)) = items.first() {
        return *v;
    }
    0.0
}

/// A trait implemented by a macro for several types.
pub trait Unit {
    fn unit() -> &'static str;
}

macro_rules! impl_unit {
    ($($t:ty => $name:expr),*) => {
        $(
            impl Unit for $t {
                fn unit() -> &'static str {
                    $name
                }
            }
        )*
    };
}

impl_unit!(Meters => "m", Marker => "-");

/// A trait with an associated type, as an extractor has.
pub trait Extract: Sized {
    type Error;
    fn extract(value: f64) -> Result<Self, Self::Error>;
}

/// An error defined by a macro call, as `pin_project!` or a `define_*!` macro defines a type.
macro_rules! define_error {
    ($(#[$m:meta])* pub struct $name:ident($inner:ty);) => {
        $(#[$m])*
        pub struct $name(pub $inner);

        impl $name {
            pub fn inner(&self) -> &$inner {
                &self.0
            }
        }
    };
}

define_error! {
    /// A length that is too long.
    pub struct TooLong(Meters);
}

impl Extract for Meters {
    type Error = TooLong;

    fn extract(value: f64) -> Result<Self, Self::Error> {
        if value > 10.0 {
            return Err(TooLong(Meters(value)));
        }
        Ok(Meters(value))
    }
}

pub fn checked(value: f64) -> f64 {
    match Meters::extract(value) {
        Ok(m) => m.0,
        Err(e) => e.inner().0,
    }
}

/// A function per name, made by a macro whose arguments name it (as an HTTP router makes `get`, `post`).
macro_rules! unit_fn {
    ($name:ident, $text:literal) => {
        pub fn $name() -> &'static str {
            $text
        }
    };
}

unit_fn!(metre, "m");
unit_fn!(marker, "-");

pub fn units() -> String {
    format!("{}{}", metre(), marker())
}

/// Sums the areas: calls [`Area::area`] on each item.
pub fn total<A: Area>(items: &[A]) -> f64 {
    items.iter().map(Area::area).sum()
}

pub fn fresh<A: Area + Default>() -> f64 {
    A::default().area()
}

#[traced]
pub fn build() -> f64 {
    let m = Meters(2.0);
    let w = Wrap(Meters::new(1.0));
    let s = Shape::Circle(1.0);
    let _marker = Marker;
    let shapes = vec![Shape::Square { side: 2.0 }, Shape::Empty];
    let d = m.double();
    unwrap_meters(w) + s.area() + total(&shapes) + d.0 + fresh::<Shape>() + first(&[Meters(3.0)])
}

fn main() {
    let _ = same!(build());
    println!("{}", Meters(1.0));
    println!("{}", Shape::default().describe());
    println!("{}{}", Meters::unit(), <Marker as Unit>::unit());
    println!("{}", checked(12.0));
    println!("{}", units());
}
