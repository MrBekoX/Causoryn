using System;
namespace Ext
{
    public static class StringExtensions
    {
        public static string Shout(this string s) { return s.ToUpperInvariant() + "!"; }
    }
    public static class Program { public static void Main() { Console.WriteLine("hi".Shout()); } }
}
