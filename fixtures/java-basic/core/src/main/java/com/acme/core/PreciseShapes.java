package com.acme.core;

import java.util.ArrayList;
import java.util.List;
import java.util.function.IntUnaryOperator;

/** An annotation with an element. */
@interface Tag {
    String value();
}

/** An enum with a member. */
enum Color {
    RED,
    BLUE
}

/** A type with an explicit constructor and a field. */
class Widget {
    int size;

    Widget(int size) {
        this.size = size;
    }
}

/** A type with an implicit constructor. */
class Plain {}

/** Every shape in one place. */
public final class PreciseShapes {
    private PreciseShapes() {}

    /** A type used as a generic argument. */
    static List<Widget> widgets() {
        return new ArrayList<>();
    }

    static <T> T identity(T v) {
        return v;
    }

    static int apply(int v, IntUnaryOperator f) {
        return f.applyAsInt(v);
    }

    static int twice(int n) {
        return n * 2;
    }

    /** Constructs types, reads a field, uses an enum member, passes a method reference, calls a generic method. */
    @Tag("build")
    static int build() {
        Widget w = new Widget(3);
        Plain p = new Plain();
        int size = w.size;
        Color c = Color.BLUE;
        int total = apply(size, PreciseShapes::twice);
        total += c.ordinal();
        total += PreciseShapes.<Integer>identity(total);
        return total + (p == null ? 0 : 1);
    }

    /** A local class inside a method. */
    static int outer() {
        class Local {
            int run() {
                return twice(1);
            }
        }
        return new Local().run();
    }
}
