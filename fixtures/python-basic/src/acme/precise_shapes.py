"""Shapes for precise mode: a type with a constructor and a field, an enum, generics, a callback, a nested function."""

from enum import Enum
from typing import TypeVar

T = TypeVar("T")


class Widget:
    """A type with a constructor and a field."""

    def __init__(self, size: int) -> None:
        self.size = size


class Color(Enum):
    """An enum with a member."""

    RED = 1
    BLUE = 2


def tracked(fn):
    """A decorator."""
    return fn


def identity(v: T) -> T:
    return v


def apply(v: int, f) -> int:
    return f(v)


@tracked
def double(n: int) -> int:
    return n * 2


def widgets() -> list[Widget]:
    return []


def build() -> int:
    w = Widget(3)
    size = w.size
    c = Color.BLUE
    total = apply(size, double)
    total += c.value
    total += identity[int](total)
    return total


def outer() -> int:
    def inner() -> int:
        return double(1)

    return inner()
