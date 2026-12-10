namespace App;

public class Calculator
{
    public int Add(int a, int b) { return a + b; }
    public static int Twice(int x) { return x * 2; }
}

public static class Util
{
    public static string Fmt(int x) { return x.ToString(); }
}
