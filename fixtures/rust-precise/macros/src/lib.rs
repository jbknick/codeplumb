//! Procedural macros of the fixture, written with `proc_macro` alone.

use proc_macro::TokenStream;

/// An attribute macro that leaves the item as it is.
#[proc_macro_attribute]
pub fn traced(_attr: TokenStream, item: TokenStream) -> TokenStream {
    item
}

/// A derive macro that adds nothing.
#[proc_macro_derive(Describe)]
pub fn derive_describe(_input: TokenStream) -> TokenStream {
    TokenStream::new()
}

/// A function-like macro that expands to its input.
#[proc_macro]
pub fn same(input: TokenStream) -> TokenStream {
    input
}
