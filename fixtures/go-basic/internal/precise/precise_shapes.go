package precise

// Widget is a type with a constructor and a field.
type Widget struct {
	Size int
}

// NewWidget builds a Widget.
func NewWidget(size int) *Widget {
	return &Widget{Size: size}
}

// Color is an enum with a member.
type Color int

const (
	Red Color = iota
	Blue
)

// Identity returns v unchanged.
func Identity[T any](v T) T {
	return v
}

// Apply calls f on v.
func Apply(v int, f func(int) int) int {
	return f(v)
}

// double doubles n.
func double(n int) int {
	return n * 2
}

// Widgets holds a type used as a generic argument.
var Widgets []Widget

// Build uses every shape: it constructs a Widget, reads its field, uses an enum member, passes a function as a
// value and calls a generic function with explicit type arguments.
func Build() int {
	w := NewWidget(3)
	size := w.Size
	c := Blue
	total := Apply(size, double)
	total += int(c)
	total += Identity[int](total)
	return total
}

// Outer holds a function nested in a function.
func Outer() int {
	inner := func() int {
		return double(1)
	}
	return inner()
}
