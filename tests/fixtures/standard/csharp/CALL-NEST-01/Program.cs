using System;
namespace Nest
{
    public class Outer
    {
        public class Inner
        {
            public static string Name() { return "inner"; }
            public string Greet() { return Name() + Suffix(); }
            private string Suffix() { return "!"; }
        }
        public string Run() { return Inner.Name() + new Inner().Greet(); }
    }
}
