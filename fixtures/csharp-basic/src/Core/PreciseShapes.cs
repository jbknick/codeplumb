namespace Acme.Core;

/// <summary>An enum with a member.</summary>
public enum Color
{
    Red,
    Blue,
}

/// <summary>A type with a primary constructor and a property.</summary>
public class Widget(int size)
{
    public int Size { get; } = size;
}

/// <summary>A type with an explicit constructor.</summary>
public class Gadget
{
    public int Weight;

    public Gadget(int weight)
    {
        Weight = weight;
    }
}

/// <summary>Every shape in one place.</summary>
public static class PreciseShapes
{
    /// <summary>A type used as a generic argument.</summary>
    public static List<Widget> Widgets() => new();

    public static T Identity<T>(T v) => v;

    public static int Apply(int v, Func<int, int> f) => f(v);

    public static int Twice(int n) => n * 2;

    /// <summary>Constructs types, reads a property, uses an enum member, passes a method group, calls a generic method.</summary>
    public static int Build()
    {
        var w = new Widget(3);
        var g = new Gadget(2);
        var size = w.Size;
        var c = Color.Blue;
        var total = Apply(size, Twice);
        total += (int)c;
        total += Identity<int>(total);
        return total + g.Weight;
    }

    /// <summary>A function nested in a function.</summary>
    public static int Outer()
    {
        int Inner()
        {
            return Twice(1);
        }
        return Inner();
    }
}
