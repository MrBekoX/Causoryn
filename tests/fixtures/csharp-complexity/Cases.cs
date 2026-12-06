// Golden fixture of the cyclomatic complexity metric (WP9c): one member per
// decision-point row of the spec; tests/roslyn-worker-complexity.test.ts pins the
// expected integer of each node.
using System;

namespace Acme.Cases;

public class Cases
{
    private const int DefaultSeed = 3;

    public Cases(int a)
    {
        if (a > 0)
        {
            Count = a;
        }
    }

    public int Count { get; set; }

    public int Seeded { get; set; } = DefaultSeed > 0 ? 1 : 2;

    public int Computed => Count > 0 ? 1 : 0;

    public int Guarded
    {
        get
        {
            if (Count > 0)
            {
                return 1;
            }

            return 0;
        }

        set
        {
            if (value > 0 && Count > 0)
            {
                Count = value;
            }
        }
    }

    public int Plain() => 1;

    public int Branches(int a, int b)
    {
        if (a > 0)
        {
            return 1;
        }
        else if (b > 0)
        {
            return 2;
        }
        else
        {
            return 3;
        }
    }

    public int Ternary(bool a) => a ? 1 : 2;

    public int Loops(int[] items, (int, int)[] pairs)
    {
        for (var i = 0; i < 3; i++)
        {
        }

        foreach (var item in items)
        {
        }

        foreach (var (x, y) in pairs)
        {
        }

        while (items.Length > 9)
        {
            break;
        }

        do
        {
        }
        while (items.Length > 99);

        return 0;
    }

    public int SwitchStatement(int n)
    {
        switch (n)
        {
            case 1:
            case 2:
                return 1;
            case 3:
                return 2;
            default:
                return 0;
        }
    }

    public int PatternSwitch(object value)
    {
        switch (value)
        {
            case int k when k > 5:
                return 1;
            case string s:
                return 2;
            case _ when value is null:
                return 3;
            default:
                return 0;
        }
    }

    public int DiscardLabel(object value)
    {
        switch (value)
        {
            case int k:
                return 1;
            case _:
                return 0;
        }
    }

    public string SwitchExpression(int n) => n switch
    {
        1 => "one",
        2 or 3 => "few",
        int k when k > 100 => "big",
        _ when n < 0 => "negative",
        _ => "other",
    };

    public int Handlers()
    {
        try
        {
            return 1;
        }
        catch (InvalidOperationException)
        {
            return 2;
        }
        catch (ArgumentException e) when (e.Message.Length > 0)
        {
            return 3;
        }
        catch
        {
            return 4;
        }
        finally
        {
        }
    }

    public bool Booleans(bool a, bool b, bool c) => a && b && c || !a;

    public string NotCounted(string text, string fallback)
    {
        var length = text?.Length ?? 0;
        fallback ??= "x";
        var ok = text is "a" or "b";
        try
        {
        }
        finally
        {
        }

        using (var reader = new System.IO.StringReader(fallback))
        {
        }

        lock (this)
        {
        }

        return fallback;
    }

    public int Host(bool flag, int[] items)
    {
        int Helper(int x)
        {
            if (x > 0 && flag)
            {
                return 1;
            }

            return 0;
        }

        int Unused(int x) => x > 0 ? 1 : 0;

        Func<int, int> pick = v => v > 0 ? v : 0;
        foreach (var item in items)
        {
            if (Helper(item) > 0)
            {
                return 1;
            }
        }

        return pick(0) + (flag ? 1 : 0);
    }
}

public class Overloads
{
    public int Pick(int a)
    {
        if (a > 0)
        {
            return 1;
        }

        return 0;
    }

    public int Pick(string a) => a != null && a.Length > 0 ? 1 : 0;
}

public partial class Parted
{
    partial void Hook(int a);

    partial void Hook(int a)
    {
        if (a > 0)
        {
        }
    }
}
